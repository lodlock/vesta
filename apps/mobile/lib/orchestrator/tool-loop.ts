// Per-turn tool accounting: what has already been called, how many hops, and
// when to stop.
//
// PURE and backend-neutral by construction. The inputs are a tool name, its
// arguments and a raw-output fingerprint; there is no backend id, no lane, no
// engine and nowhere to pass one. That matters because the loop this guards
// against was observed on one lane (`docs/BUGS.md` #3, Qwen3 1.7B on QAIRT)
// and a rule written against that lane would not have protected the others.
//
// ## What this does and does not bound
//
// There are TWO different loops and only one of them is reachable from here.
//
//   **Between generations, inside one turn** — the model emits a tool call, or
//   the same malformed payload twice, or re-emits a call after seeing its own
//   result. That is a sequence of passes and this module bounds it
//   deterministically.
//
//   **Inside a single generation** — degenerate decoding that re-processes the
//   same material until the token limit or a failure ends it. Per-turn
//   accounting cannot see inside one `generate` call, so it cannot bound that
//   one. The control for it is the sampler's repetition penalty, which now
//   reaches all three lanes — `GenerateOptions.penaltyRepeat` →
//   `BackendGenerateOptions` → `NpuGenerateOptions.repetitionPenalty` →
//   GenieX's `SamplerConfig.repetitionPenalty` (`docs/BUGS.md` #53). It is
//   still NOT this module's bound: a penalty makes repetition unlikely, where
//   this ledger makes a repeated CALL impossible. The penalty's companion
//   window stays llama.rn-only because no GenieX argument exists for one; see
//   lib/llm/sampling.ts.
//
// ## Why the bound is structural rather than generous
//
// Today the orchestrator dispatches at most one tool per turn, so the hop
// bound is not load-bearing yet — it is asserted so that it cannot stop being
// true silently. A future multi-hop pipeline inherits a refusal with a named
// reason instead of an unbounded loop with a token limit for a backstop.
//
// ## What it must never do
//
// Refuse a legitimate repeat. Two calls to the same tool with DIFFERENT
// arguments are a normal compound request (a timer and its earlier warning are
// exactly that), and the same tool on a LATER user turn is the most ordinary
// thing in the product. The ledger is per turn and keyed on the normalized
// arguments, so neither is touched.

import { sha256Utf8 } from "../crypto/sha256";
import type { Language } from "./types";

/**
 * Dispatches admitted in one logical user turn.
 *
 * Two, not one: a turn legitimately dispatches a compound scheduling request
 * as separate calls, and the malformed-JSON retry can produce a first real
 * call after a first pass that dispatched nothing. Two is the smallest bound
 * that leaves both alone.
 */
export const MAX_TOOL_HOPS_PER_TURN = 2;

/** Which rule refused, when one did. Each is a different failure. */
export type ToolLoopRule =
  /** The same tool with the same normalized arguments, already run this turn. */
  | "repeat-in-turn"
  /** `MAX_TOOL_HOPS_PER_TURN` dispatches have already been admitted. */
  | "hop-limit"
  /** A pass produced raw output byte-identical to an earlier pass this turn. */
  | "identical-payload";

/** A refusal, which always names the rule and the reason. */
export interface ToolLoopRefusal {
  allowed: false;
  /** The hop this WOULD have been. */
  hop: number;
  fingerprint: string;
  rule: ToolLoopRule;
  /** For diagnostics: precise, and never shown to the user. */
  reason: string;
}

export type ToolLoopDecision =
  | { allowed: true; hop: number; fingerprint: string }
  | {
      allowed: false;
      /** The hop this WOULD have been. */
      hop: number;
      fingerprint: string;
      rule: ToolLoopRule;
      /** For diagnostics: precise, and never shown to the user. */
      reason: string;
    };

/**
 * A stable digest of a call: the tool, plus its arguments with object keys
 * sorted at every depth.
 *
 * Sorted because key order is a property of how a model happened to emit JSON
 * and not of what the call does — `{"time":"07:00","label":"gym"}` and
 * `{"label":"gym","time":"07:00"}` are one call, and a fingerprint that said
 * otherwise would miss exactly the repeat it exists to find. `undefined` is
 * dropped the way `JSON.stringify` drops it, so an explicitly-absent argument
 * and an omitted one agree.
 */
export function toolCallFingerprint(
  tool: string,
  parameters: Record<string, unknown>,
): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        const inner = (value as Record<string, unknown>)[key];
        if (inner !== undefined) out[key] = canonical(inner);
      }
      return out;
    }
    return value;
  };
  const text = JSON.stringify({ tool, parameters: canonical(parameters) });
  try {
    return sha256Utf8(text).slice(0, 12);
  } catch {
    // A digest that cannot be computed must not compare equal to another one
    // that cannot be computed either — that would manufacture the repeat this
    // function detects. The raw text is long but unique.
    return `raw:${text}`;
  }
}

/** The per-turn ledger. One instance per logical user turn, never shared. */
export interface ToolLoopLedger {
  /** May this call be dispatched? Records it when the answer is yes. */
  admit(tool: string, parameters: Record<string, unknown>): ToolLoopDecision;
  /**
   * Record a pass's raw-output fingerprint, and say whether this turn has
   * already produced those exact bytes.
   *
   * The malformed-JSON retry is the live case: the correction pass can come
   * back with the identical payload, and on both GenieX lanes the retry's
   * `raw.slice(0, 800)` cap is a no-op (`docs/BUGS.md` #47 — the incremental
   * template never sends the truncated copy, so the model is still attending
   * to the full bad output resident in its KV). Noticing the repeat is the one
   * mitigation that works on every lane.
   */
  notePass(rawFingerprint: string): ToolLoopRefusal | null;
  /** Dispatches admitted so far. */
  hops(): number;
  /** Every refusal this turn, in order, for the trace. */
  refusals(): { rule: ToolLoopRule; reason: string }[];
}

export function createToolLoopLedger(): ToolLoopLedger {
  const dispatched = new Set<string>();
  const rawSeen = new Set<string>();
  const refusals: { rule: ToolLoopRule; reason: string }[] = [];
  let hops = 0;

  const refuse = (
    rule: ToolLoopRule,
    fingerprint: string,
    reason: string,
  ): ToolLoopRefusal => {
    refusals.push({ rule, reason });
    return { allowed: false, hop: hops + 1, fingerprint, rule, reason };
  };

  return {
    admit(tool, parameters) {
      const fingerprint = toolCallFingerprint(tool, parameters);
      if (hops >= MAX_TOOL_HOPS_PER_TURN) {
        return refuse(
          "hop-limit",
          fingerprint,
          `${hops} tool call(s) have already run on this turn, which is the limit ` +
            `(MAX_TOOL_HOPS_PER_TURN = ${MAX_TOOL_HOPS_PER_TURN}). ${tool} was refused.`,
        );
      }
      if (dispatched.has(fingerprint)) {
        return refuse(
          "repeat-in-turn",
          fingerprint,
          `${tool} has already run on this turn with these exact arguments ` +
            `(fingerprint ${fingerprint}). A second identical call is a loop, not a request.`,
        );
      }
      dispatched.add(fingerprint);
      hops++;
      return { allowed: true, hop: hops, fingerprint };
    },
    notePass(rawFingerprint) {
      if (rawSeen.has(rawFingerprint)) {
        return refuse(
          "identical-payload",
          rawFingerprint,
          `A pass on this turn produced raw output byte-identical to an earlier ` +
            `pass (fingerprint ${rawFingerprint}). The correction did not change ` +
            `what the model emitted.`,
        );
      }
      rawSeen.add(rawFingerprint);
      return null;
    },
    hops: () => hops,
    refusals: () => refusals.map((r) => ({ ...r })),
  };
}

/**
 * What the user is told when loop protection fires.
 *
 * Honest about the shape of the failure and silent about the mechanism: it
 * says the request could not be completed and invites a rephrase, because
 * "fingerprint 9f2a… repeated" is a diagnostics fact and not an answer. The
 * precise reason is in the turn trace, where a reader can act on it.
 */
export function toolLoopMessage(rule: ToolLoopRule, lang: Language): string {
  if (lang === "it") {
    return rule === "hop-limit"
      ? "Ho provato troppe azioni per questa richiesta e mi sono fermata. Riprova con una richiesta più semplice."
      : "Ho ricevuto la stessa risposta due volte e mi sono fermata invece di ripetere l'azione. Riprova, magari riformulando.";
  }
  return rule === "hop-limit"
    ? "I tried too many actions for one request and stopped. Please try again with a simpler request."
    : "I got the same reply twice and stopped rather than repeating the action. Please try again, perhaps rephrasing.";
}
