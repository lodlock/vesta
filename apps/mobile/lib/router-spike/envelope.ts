// Parsing the two nested payloads a completion comes back in.
//
//   1. The ROUTER envelope — built by LodnarbRouterService, carries the code,
//      the timings and (on success) Needle's raw output as a string.
//   2. Needle's OWN response — the JSON the engine produced, inside `raw`.
//
// They are parsed separately because they fail separately, and conflating them
// would lose the distinction the spike most needs: "the IPC worked and the
// model produced nonsense" is a completely different result from "the IPC
// broke". Needle's documentation says the grammar makes output well-formed by
// construction; that is a claim worth being able to contradict with evidence,
// so unparseable output is captured and kept rather than thrown away.

import { ROUTER_ERRORS } from "./errors";

/** Timings and status common to every router reply. */
export interface RouterEnvelope {
  code: string;
  error?: string;
  operation?: string;
  /** Time the request waited before a thread picked it up. Non-zero proves serialization. */
  queuedMs?: number;
  /** Time inside the native call. */
  nativeMs?: number;
  /** True when another native call was already running at submit time. */
  serialized?: boolean;
  /** Measured in the main process, so it is the only figure that includes IPC. */
  roundTripMs?: number;
  routerPid?: number;
  requestIndex?: number;
  /**
   * The engine that ran, echoed back by the host. Protocol v2 and later.
   *
   * Echoed rather than assumed so a caller can compare it with the engine it
   * asked for. A host that answered with a different engine than the one named is
   * the failure the parameter exists to make visible, and it can only be seen if
   * the answer says which engine produced it.
   */
  engine?: string;
  /**
   * The host's NORMALIZED routing decision, for engines it normalizes.
   *
   * Read by `lib/router/envelope.ts`, which is backend-neutral. Needle is the one
   * engine that does not use this field: its output arrives as `raw` and is parsed
   * on this side, which is deliberate and is explained in
   * `docs/router-backends.md`.
   */
  decision?: unknown;
  /** Everything else the operation chose to report. */
  [key: string]: unknown;
}

/**
 * Needle's response, as documented for `complete()`.
 *
 * `functionCalls` empty with type "call" is the documented refusal for
 * off-topic input, NOT an error — the spike's negative prompts are expected to
 * land here. `suppressedCalls` is a call the engine withheld behind its own
 * confidence or grounding gate; it matters because a suppressed call is
 * evidence the model WANTED to act, which an empty list alone would hide.
 */
export interface NeedleResponse {
  type?: string;
  functionCalls: NeedleCall[];
  suppressedCalls: NeedleCall[];
  confidence: number | null;
  /** The text as the engine produced it, always kept. */
  raw: string;
  /** Set when `raw` did not parse; `functionCalls` is then empty. */
  parseError?: string;
}

export interface NeedleCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** Parses the router's own reply. A non-JSON reply is itself a reportable result. */
export function parseEnvelope(json: string): RouterEnvelope {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== "object") {
      return { code: ROUTER_ERRORS.MALFORMED_ENVELOPE, error: "not an object", raw: json };
    }
    return { code: ROUTER_ERRORS.OK, ...parsed } as RouterEnvelope;
  } catch (e) {
    return {
      code: ROUTER_ERRORS.MALFORMED_ENVELOPE,
      error: e instanceof Error ? e.message : String(e),
      raw: json,
    };
  }
}

/**
 * Parses Needle's output.
 *
 * Never throws. A parse failure becomes a NeedleResponse carrying `parseError`
 * and the original text, because the alternative — an exception — would make
 * "the model emitted something odd" indistinguishable from a crash, and the
 * odd output is the finding.
 */
export function parseNeedleResponse(raw: string): NeedleResponse {
  const empty: NeedleResponse = {
    functionCalls: [],
    suppressedCalls: [],
    confidence: null,
    raw,
  };

  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ...empty, parseError: "empty output" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ...empty, parseError: e instanceof Error ? e.message : String(e) };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...empty, parseError: "output is not a JSON object" };
  }

  const record = parsed as Record<string, unknown>;
  return {
    type: typeof record.type === "string" ? record.type : undefined,
    functionCalls: normalizeCalls(record.function_calls),
    suppressedCalls: normalizeCalls(record.suppressed_calls),
    // null rather than 0 when the engine did not report it. LODNARB's rule that
    // absent is a value and 0 is a claim applies exactly as hard to a
    // confidence score as to a tokens/second figure — 0 means "certain it is
    // wrong", which is not what a missing field says.
    confidence: typeof record.confidence === "number" ? record.confidence : null,
    raw,
  };
}

function normalizeCalls(value: unknown): NeedleCall[] {
  if (!Array.isArray(value)) return [];
  const out: NeedleCall[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string") continue;
    out.push({
      name: record.name,
      arguments:
        record.arguments !== null && typeof record.arguments === "object"
          ? (record.arguments as Record<string, unknown>)
          : {},
    });
  }
  return out;
}

// `argumentsNotInInput` used to live here: a blunt substring check whose result
// the screen printed beside a call it then displayed as a call. On device it
// printed "not in the prompt: time" next to an invented set_alarm.time that
// nothing stopped, which is what a note beside a gate looks like when there is
// no gate. The authoritative, per-slot version is `screenCall` in
// lib/router-spike/grounding.ts, and it decides rather than annotates.
