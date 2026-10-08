// Whether an installed model has a distinct thinking/reasoning channel —
// answered from evidence, not from its name, and before it is run where that
// is possible.
//
// This module is PURE. It reads no files, touches no database and loads no
// model: everything here is a function of bytes somebody else already read.
// The readers live in `thinking-probe.ts` (GGUF metadata, a bundle's
// tokenizer_config.json) and `../storage/thinking-evidence-store.ts` (what has
// actually been observed on this device).
//
// ## Why four states and not a boolean
//
// "Does it think?" has four honest answers and a boolean has two. Collapsing
// them loses the two that matter most: a model whose chat template SWITCHES
// reasoning on and off is not the same as one that always reasons, and "we
// have not been able to read anything" is not the same as "it does not reason".
// Both collapses would be claims about a model nothing has examined, which is
// precisely what a diagnostics surface must never make.
//
// ## Why there is no fifth state for a weak signal
//
// A file called `Qwen3-4B-Thinking-2507-Q4_K_M.gguf` is a hint and nothing
// more: a name is chosen by whoever uploaded it and is routinely wrong about
// quantization already (see geniex-gguf-import's `pickSpikeGguf`). So a
// name-only signal does NOT get a state of its own and does NOT decide one.
// It is carried as an evidence item marked `weak: true`, visible in the detail
// text, and the state stays UNKNOWN. That keeps "we read the model's own
// template" and "we read its file name" from ever looking alike.
//
// ## Why HuggingFace repo metadata is not a source here
//
// It was audited and deliberately left out. `hf-client.ts` fetches a repo's
// `.gguf` tree and an LFS oid, and nothing else; reading `config.json` or
// `tokenizer_config.json` off the Hub would add an outbound request for an
// answer the downloaded GGUF already carries in `tokenizer.chat_template` —
// and carries BETTER, because it is the template of the exact file on disk
// rather than of whatever the repo's main branch says today. There is no
// `repo-metadata` evidence source for that reason, not by omission.

import type { InstalledModel } from "./types";

/**
 * What is established about a model's reasoning channel.
 *
 *   CONFIRMED_THINKING      the model's own chat format expresses a reasoning
 *                           channel with no switch to turn it off, or a real
 *                           generation has produced one.
 *   OPTIONAL_THINKING       the chat format carries a reasoning channel AND a
 *                           variable that enables or disables it. This is the
 *                           Qwen3 hybrid shape, and it is the state Vesta's own
 *                           `enableThinking` option is meaningful in.
 *   CONFIRMED_NON_THINKING  a chat template WAS read and expresses no reasoning
 *                           channel at all. A statement about the chat format,
 *                           not a promise about the weights — see
 *                           `CAPABILITY_LIMITS` below.
 *   UNKNOWN                 nothing readable said either way.
 */
export type ThinkingCapability =
  | "CONFIRMED_THINKING"
  | "OPTIONAL_THINKING"
  | "CONFIRMED_NON_THINKING"
  | "UNKNOWN";

/**
 * Where a conclusion came from. Ordered weakest-last, and the order is not
 * the precedence order — see {@link thinkingCapabilityFor}.
 *
 *   gguf-chat-template  `tokenizer.chat_template` (or a named variant) out of
 *                       the GGUF's own metadata KV section.
 *   tokenizer-config    `chat_template` in a `tokenizer_config.json` that sits
 *                       beside a QAIRT bundle's weights.
 *   curated-metadata    Vesta's own catalog, for a repo Vesta itself ships.
 *   observed-generation a distinct, non-empty reasoning block in a real
 *                       successful generation on this device.
 *   filename-heuristic  the artifact's file name. ALWAYS weak.
 */
export type ThinkingEvidenceSource =
  | "gguf-chat-template"
  | "tokenizer-config"
  | "curated-metadata"
  | "observed-generation"
  | "filename-heuristic";

export const THINKING_CAPABILITY_LABELS: Record<ThinkingCapability, string> = {
  CONFIRMED_THINKING: "Thinking",
  OPTIONAL_THINKING: "Thinking optional",
  CONFIRMED_NON_THINKING: "No thinking mode",
  UNKNOWN: "Thinking mode unknown",
};

export const THINKING_EVIDENCE_LABELS: Record<ThinkingEvidenceSource, string> = {
  "gguf-chat-template": "GGUF embedded chat template",
  "tokenizer-config": "tokenizer_config.json chat template",
  "curated-metadata": "Vesta curated catalog metadata",
  "observed-generation": "observed in a successful generation on this device",
  "filename-heuristic": "file name only — heuristic, decides nothing",
};

/**
 * What CONFIRMED_NON_THINKING does and does not claim, in one place so the UI
 * and the docs cannot drift from each other.
 */
export const CAPABILITY_LIMITS =
  "A chat template that expresses no reasoning channel means this model has " +
  "no dedicated thinking mode in the format Vesta drives it with. It is not a " +
  "promise that the weights never emit reasoning prose.";

/**
 * Only the states a badge is drawn for.
 *
 * CONFIRMED_NON_THINKING is deliberately not here. "No thinking mode" on every
 * ordinary instruct model is noise that reads as a shortcoming, and UNKNOWN
 * with a badge would be a claim about a model nothing examined. Both still say
 * what they are in the detail line, where there is room for the qualifier.
 */
export const BADGED_CAPABILITIES: readonly ThinkingCapability[] = [
  "CONFIRMED_THINKING",
  "OPTIONAL_THINKING",
];

export function thinkingBadgeLabel(capability: ThinkingCapability): string | null {
  return BADGED_CAPABILITIES.includes(capability)
    ? THINKING_CAPABILITY_LABELS[capability]
    : null;
}

export interface ThinkingEvidenceItem {
  source: ThinkingEvidenceSource;
  /** What this one source, on its own, establishes. Never UNKNOWN. */
  capability: Exclude<ThinkingCapability, "UNKNOWN">;
  /** Exact: names the key, file, variable or marker it was read from. */
  detail: string;
  /** True when this item must never decide a state by itself. */
  weak: boolean;
}

export interface ThinkingCapabilityReport {
  capability: ThinkingCapability;
  /** The item that decided `capability`; null when nothing did. */
  decidedBy: ThinkingEvidenceItem | null;
  /** Every item that was available, in precedence order. */
  evidence: ThinkingEvidenceItem[];
  /** Set when an item that did not decide disagrees with the state. */
  conflict: string | null;
  /** Why nothing could be read, when a probe was attempted and failed. */
  probeError: string | null;
}

// ── Chat-template analysis ───────────────────────────────────────────────────

/**
 * Marker pairs a reasoning channel is delimited by, as published by the models
 * that use them. Verbatim, because they are literals in a template and in a
 * token vocabulary, and a normalized or fuzzy form would match prose.
 *
 * `open`/`close` are also what a runtime observation is matched against, so
 * one list serves both the template read and the generated text.
 */
export const THINKING_MARKER_PAIRS: readonly { open: string; close: string }[] = [
  { open: "<think>", close: "</think>" },
  { open: "<|think|>", close: "<|/think|>" },
  { open: "<reasoning>", close: "</reasoning>" },
  { open: "<seed:think>", close: "</seed:think>" },
  { open: "◁think▷", close: "◁/think▷" },
  { open: "[THINK]", close: "[/THINK]" },
  { open: "<|START_THINKING|>", close: "<|END_THINKING|>" },
];

/**
 * Reasoning constructs that are not a delimiter pair: a structured field for
 * prior reasoning, or a channel name. Their presence in a template is the
 * author saying this model produces reasoning separately from its answer.
 */
const REASONING_CONSTRUCTS: readonly string[] = [
  "reasoning_content",
  "<|channel|>analysis",
];

/**
 * Template variables that switch a reasoning channel on or off.
 *
 * Longest-first so `enable_thinking` is never also reported as `thinking`.
 */
const SWITCH_NAMES: readonly string[] = [
  "enable_thinking",
  "enable_reasoning",
  "reasoning_effort",
  "thinking_budget",
  "thinking_mode",
  "add_thinking",
];

/**
 * A bare `thinking` variable, which only counts when it is used as one.
 *
 * The word appears in prose inside templates ("show your thinking"), so an
 * unqualified substring match would turn a comment into a capability. These
 * are the Jinja shapes a switch is actually written in.
 */
const BARE_THINKING_USE =
  /(?:\bif\s+thinking\b|\bthinking\s+is\s+(?:not\s+)?defined\b|\bthinking\s*(?:==|!=)\s*(?:true|false)\b)/;

export interface ChatTemplateSignals {
  /** Reasoning markers and constructs found, verbatim and de-duplicated. */
  markers: string[];
  /** Switch variables found, verbatim and de-duplicated. */
  switches: string[];
}

export function chatTemplateSignals(template: string): ChatTemplateSignals {
  const lower = template.toLowerCase();
  const markers: string[] = [];
  for (const pair of THINKING_MARKER_PAIRS) {
    for (const token of [pair.open, pair.close]) {
      if (lower.includes(token.toLowerCase())) markers.push(token);
    }
  }
  for (const construct of REASONING_CONSTRUCTS) {
    if (lower.includes(construct.toLowerCase())) markers.push(construct);
  }
  const switches: string[] = [];
  for (const name of SWITCH_NAMES) {
    // Word-bounded so `thinking_budget` is not also counted as `thinking`.
    if (new RegExp(`(?:^|[^a-z0-9_])${name}(?:[^a-z0-9_]|$)`).test(lower)) {
      switches.push(name);
    }
  }
  if (switches.length === 0 && BARE_THINKING_USE.test(lower)) switches.push("thinking");
  return { markers, switches };
}

/**
 * What a chat template establishes on its own, or null when there is no
 * template to read.
 *
 * A switch outranks a marker: a template carrying both is the hybrid shape,
 * and reporting it as always-on would make Vesta's own `enableThinking: false`
 * look like it was fighting the model. A marker with no switch is always-on —
 * including the case where the only occurrences are a template STRIPPING
 * reasoning out of prior assistant turns, because a template only strips what
 * its model emits.
 */
export function analyzeChatTemplate(
  template: string | null | undefined,
  source: Extract<ThinkingEvidenceSource, "gguf-chat-template" | "tokenizer-config">,
  origin: string,
): ThinkingEvidenceItem | null {
  if (typeof template !== "string" || template.trim().length === 0) return null;
  const { markers, switches } = chatTemplateSignals(template);
  if (switches.length > 0) {
    return {
      source,
      capability: "OPTIONAL_THINKING",
      detail: `${origin} carries the reasoning switch ${switches.join(", ")}${
        markers.length > 0 ? ` and the marker ${markers.join(", ")}` : ""
      }.`,
      weak: false,
    };
  }
  if (markers.length > 0) {
    return {
      source,
      capability: "CONFIRMED_THINKING",
      detail: `${origin} expresses a reasoning channel (${markers.join(", ")}) with no switch to disable it.`,
      weak: false,
    };
  }
  return {
    source,
    capability: "CONFIRMED_NON_THINKING",
    detail: `${origin} was read and expresses no reasoning channel. ${CAPABILITY_LIMITS}`,
    weak: false,
  };
}

/**
 * Every chat template a GGUF's metadata KV section carries.
 *
 * `loadLlamaModelInfo` returns each KV key verbatim with a string value, so
 * `tokenizer.chat_template` is there and so is every named variant llama.cpp
 * supports (`tokenizer.chat_template.tool_use`). The named ones are included
 * because a model that reasons only in its tool-use template still reasons.
 *
 * NOTE on what is NOT available here: llama.rn asks the native side to SKIP
 * `tokenizer.ggml.tokens`, `token_type`, `merges` and `scores`, so the
 * vocabulary cannot be scanned for a `<think>` special token before a load.
 * The template is the pre-run structural evidence; the vocabulary is not.
 */
export function thinkingFromGgufMetadata(
  info: Record<string, unknown> | null | undefined,
): ThinkingEvidenceItem | null {
  if (!info) return null;
  const keys = Object.keys(info)
    .filter((k) => k === "tokenizer.chat_template" || k.startsWith("tokenizer.chat_template."))
    .sort();
  const items = keys.flatMap((key) => {
    const value = info[key];
    const item = analyzeChatTemplate(
      typeof value === "string" ? value : null,
      "gguf-chat-template",
      `GGUF metadata key \`${key}\``,
    );
    return item ? [item] : [];
  });
  if (items.length === 0) return null;
  // Strongest first: a model that reasons under any of its templates reasons.
  const rank: Record<ThinkingEvidenceItem["capability"], number> = {
    CONFIRMED_THINKING: 0,
    OPTIONAL_THINKING: 1,
    CONFIRMED_NON_THINKING: 2,
  };
  return items.sort((a, b) => rank[a.capability] - rank[b.capability])[0];
}

// ── The file-name hint, which decides nothing ───────────────────────────────

/**
 * A reasoning hint in the artifact's own name, marked weak forever.
 *
 * Matched on a word boundary so `Qwen3-4B-Thinking-2507` hits and
 * `rethinking` does not. The absence of a hint is NOT evidence either — a
 * thinking model with a plain name is the common case — so there is no
 * negative counterpart.
 */
export function thinkingFromFileName(name: string | null | undefined): ThinkingEvidenceItem | null {
  if (!name) return null;
  const hit = /(?:^|[^a-z0-9])(thinking|reasoner|reasoning)(?:[^a-z0-9]|$)/i.exec(name);
  if (!hit) return null;
  return {
    source: "filename-heuristic",
    capability: "CONFIRMED_THINKING",
    detail: `The file name contains "${hit[1]}". A name is chosen by whoever uploaded the file and establishes nothing; this does not set a capability.`,
    weak: true,
  };
}

// ── Runtime observation ─────────────────────────────────────────────────────

export interface ObservedThinkingBlock {
  /** The opening marker that delimited it, verbatim. */
  marker: string;
  /** Characters inside the block, trimmed. Measured, never a default. */
  chars: number;
}

/**
 * A distinct reasoning block in text a generation actually produced, or null.
 *
 * Deliberately STRICTER than `ChatBubble`'s display parser, which also renders
 * an orphan closing tag so a truncated stream still shows an answer. Three
 * rules, each of which rules out something that is not evidence:
 *
 *   - a MATCHED pair is required. An orphan `</think>` means the open was
 *     never seen, which is a stream-boundary artifact rather than an
 *     observation.
 *   - the content must be non-empty after trimming. Qwen3's template emits a
 *     literal empty `<think>\n\n</think>` when reasoning is switched OFF; that
 *     is the opposite of evidence and would otherwise be the strongest kind.
 *   - nothing is inferred from prose. Chain-of-thought phrasing with no marker
 *     is not a dedicated thinking channel, and absence of a block proves
 *     nothing at all, which is why only POSITIVE observations are ever
 *     recorded.
 */
export function observedThinkingBlock(
  text: string | null | undefined,
): ObservedThinkingBlock | null {
  if (!text) return null;
  for (const { open, close } of THINKING_MARKER_PAIRS) {
    const start = text.indexOf(open);
    if (start === -1) continue;
    const end = text.indexOf(close, start + open.length);
    if (end === -1) continue;
    const inner = text.slice(start + open.length, end).trim();
    if (inner.length === 0) continue;
    return { marker: open, chars: inner.length };
  }
  return null;
}

/**
 * One recorded observation. Scoped to the artifact it was seen on, and carrying
 * the installation and runtime it was seen under as provenance.
 */
export interface ThinkingObservation {
  scopeKey: string;
  modelId: string;
  installationKey: string;
  /** The run record's backend id, and the labels it reported. */
  backend: string;
  backendLabel: string;
  computeLabel: string;
  observedAt: number;
  marker: string;
  thinkingChars: number;
}

export function parseThinkingObservation(value: unknown): ThinkingObservation | null {
  if (!value || typeof value !== "object") return null;
  const o = value as ThinkingObservation;
  const strings = [o.scopeKey, o.modelId, o.installationKey, o.backend, o.backendLabel,
    o.computeLabel, o.marker];
  if (strings.some((s) => typeof s !== "string" || s.length === 0)) return null;
  if (!Number.isFinite(o.observedAt) || !Number.isFinite(o.thinkingChars)) return null;
  if (o.thinkingChars <= 0) return null;
  return o;
}

// ── Scope: which artifact a conclusion is about ─────────────────────────────

/** The fields a thinking conclusion is scoped by. Nothing display-level. */
export type ThinkingScopedModel = Pick<
  InstalledModel,
  "backend" | "artifact" | "filePath" | "sizeBytes" | "sha256" | "runtimeModelName" | "tokenizerPath"
>;

export const THINKING_SCOPE_VERSION = 1;

/**
 * The artifact a thinking conclusion belongs to, or null when a field is not
 * established.
 *
 * Deliberately NOT `installationIdentity`: that includes the display name,
 * the trust level and `createdAt`, so renaming a model or running Verify would
 * discard a conclusion that is still exactly true about the same bytes. What a
 * chat template says is a fact about the FILE.
 *
 * It is also what keeps a reinstall from inheriting evidence improperly.
 * Replacing a model changes its path, size or digest, so the new bytes get a
 * new scope and the old conclusion is ignored rather than trusted. A
 * byte-identical re-download keeps the scope, and inheriting there is correct —
 * it is the same template and the same device.
 *
 * The bounded limit, stated rather than papered over: a local GGUF overwritten
 * in place by a different model of identical size, on a row with no digest at
 * all (`trust: "unverified"`, which happens only when hashing was unavailable
 * at import), keeps its scope. Every other path records a digest.
 */
export function thinkingScopeKey(model: Partial<ThinkingScopedModel>): string | null {
  if (!model.backend || !model.artifact) return null;
  // An empty path and a zero size are both "not established", not values. A
  // scope built from either would be shared by every broken row, which is how
  // one row's observation would reach another.
  if (typeof model.filePath !== "string" || model.filePath.length === 0) return null;
  if (typeof model.sizeBytes !== "number" || !(model.sizeBytes > 0)) return null;
  return JSON.stringify([
    THINKING_SCOPE_VERSION,
    model.backend,
    model.artifact,
    model.filePath,
    model.sizeBytes,
    model.sha256 ?? null,
    model.runtimeModelName ?? null,
    model.tokenizerPath ?? null,
  ]);
}

// ── The persisted pre-run record ────────────────────────────────────────────

export const THINKING_RECORD_VERSION = 1;

/**
 * What was derived WITHOUT running the model, stored on the registry row.
 *
 * Never holds an `observed-generation` item: an observation is not
 * re-derivable, so it lives in its own table and cannot be overwritten by a
 * re-derivation. `scopeKey` is carried so a record left behind by different
 * bytes is detected and ignored instead of inherited.
 */
export interface ThinkingStructuralRecord {
  v: number;
  scopeKey: string;
  derivedAt: number;
  evidence: ThinkingEvidenceItem[];
  /** Why nothing could be read. Null when the read succeeded. */
  probeError: string | null;
}

const SOURCES = new Set<string>([
  "gguf-chat-template", "tokenizer-config", "curated-metadata",
  "observed-generation", "filename-heuristic",
]);
const CAPABILITIES = new Set<string>([
  "CONFIRMED_THINKING", "OPTIONAL_THINKING", "CONFIRMED_NON_THINKING",
]);

function parseEvidenceItem(value: unknown): ThinkingEvidenceItem | null {
  if (!value || typeof value !== "object") return null;
  const i = value as ThinkingEvidenceItem;
  if (!SOURCES.has(i.source) || !CAPABILITIES.has(i.capability)) return null;
  if (typeof i.detail !== "string" || typeof i.weak !== "boolean") return null;
  // An observation is never a structural item; see ThinkingStructuralRecord.
  if (i.source === "observed-generation") return null;
  return i;
}

/** A malformed or foreign record reads as no record, never as a pass. */
export function parseThinkingRecord(raw: string | null | undefined): ThinkingStructuralRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ThinkingStructuralRecord;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.v !== THINKING_RECORD_VERSION) return null;
    if (typeof parsed.scopeKey !== "string" || parsed.scopeKey.length === 0) return null;
    if (!Number.isFinite(parsed.derivedAt)) return null;
    const evidence = Array.isArray(parsed.evidence)
      ? parsed.evidence.flatMap((e) => { const i = parseEvidenceItem(e); return i ? [i] : []; })
      : [];
    return {
      v: THINKING_RECORD_VERSION,
      scopeKey: parsed.scopeKey,
      derivedAt: parsed.derivedAt,
      evidence,
      probeError: typeof parsed.probeError === "string" ? parsed.probeError : null,
    };
  } catch {
    return null;
  }
}

export function serializeThinkingRecord(record: ThinkingStructuralRecord): string {
  return JSON.stringify(record);
}

// ── Curated knowledge Vesta owns ────────────────────────────────────────────

/**
 * Vesta's own authoritative statement about a repo it ships in its catalog.
 *
 * Keyed by `hfRepo`, exactly as the row records it, because a repo is one
 * model while `preferredFile` is only a hint about which quant. A repo Vesta
 * does not ship gets no curated item and falls through to the structural read,
 * which is the better evidence anyway.
 */
export function curatedThinking(
  hfRepo: string | null | undefined,
  table: Readonly<Record<string, { capability: Exclude<ThinkingCapability, "UNKNOWN">; detail: string }>>,
): ThinkingEvidenceItem | null {
  if (!hfRepo) return null;
  const entry = table[hfRepo.toLowerCase()];
  if (!entry) return null;
  return {
    source: "curated-metadata",
    capability: entry.capability,
    detail: entry.detail,
    weak: false,
  };
}

// ── Resolution ──────────────────────────────────────────────────────────────

/**
 * Precedence, highest first. Each step exists because the one below it can be
 * wrong in a way this one is not:
 *
 *   1. a structural POSITIVE — the model's own chat template expressing a
 *      reasoning channel. Model-authored, exact, and about the bytes on disk.
 *   2. a runtime OBSERVATION — a real non-empty reasoning block this device
 *      produced. It outranks a structural NEGATIVE because a negative is an
 *      inference from absence while an observation is a thing that happened.
 *      It never downgrades a positive: seeing reasoning on a model whose
 *      template says OPTIONAL leaves it OPTIONAL, which is what it is.
 *   3. CURATED metadata — authoritative, but about a repo rather than a file.
 *   4. a structural NEGATIVE — a template that was read and carries nothing.
 *   5. nothing → UNKNOWN. A weak item never reaches this list.
 *
 * Disagreement between a step that decided and one that did not is recorded in
 * `conflict` and surfaced, never dropped: the two interesting cases are a
 * curated claim contradicted by the artifact's own template, and a template
 * that says non-thinking under a model that was seen reasoning.
 */
export function resolveThinkingCapability(
  items: readonly ThinkingEvidenceItem[],
  probeError: string | null,
): ThinkingCapabilityReport {
  const usable = items.filter((i) => !i.weak);
  const structural = usable.filter(
    (i) => i.source === "gguf-chat-template" || i.source === "tokenizer-config",
  );
  const observed = usable.find((i) => i.source === "observed-generation") ?? null;
  const curated = usable.find((i) => i.source === "curated-metadata") ?? null;
  const positive = structural.find((i) => i.capability !== "CONFIRMED_NON_THINKING") ?? null;
  const negative = structural.find((i) => i.capability === "CONFIRMED_NON_THINKING") ?? null;

  const decidedBy = positive ?? observed ?? curated ?? negative ?? null;
  const capability: ThinkingCapability = decidedBy?.capability ?? "UNKNOWN";

  const disagreeing = usable.filter(
    (i) => i !== decidedBy && i.capability !== capability,
  );
  const conflict = disagreeing.length > 0 && decidedBy
    ? `${THINKING_EVIDENCE_LABELS[decidedBy.source]} says ${capability}; ` +
      disagreeing
        .map((i) => `${THINKING_EVIDENCE_LABELS[i.source]} says ${i.capability}`)
        .join("; ") +
      ". The higher-precedence source decides; neither is discarded."
    : null;

  // Precedence order, so a reader of `evidence` sees why, not just what.
  const ordered = [
    ...(positive ? [positive] : []),
    ...(observed ? [observed] : []),
    ...(curated ? [curated] : []),
    ...(negative ? [negative] : []),
    ...items.filter((i) => i.weak),
  ];
  return { capability, decidedBy, evidence: ordered, conflict, probeError };
}

/**
 * The whole answer for one installed model.
 *
 * Takes the stored structural record and the newest observation for this
 * artifact. A record whose `scopeKey` does not match the model's current scope
 * is IGNORED — that is how a replaced artifact fails to inherit a conclusion
 * about different bytes — and so is an observation from another scope.
 */
export function thinkingCapabilityFor(
  model: ThinkingScopedModel & Pick<InstalledModel, "hfRepo" | "hfFile">,
  record: ThinkingStructuralRecord | null,
  observation: ThinkingObservation | null,
  curatedTable: Readonly<Record<string, { capability: Exclude<ThinkingCapability, "UNKNOWN">; detail: string }>>,
): ThinkingCapabilityReport {
  const scope = thinkingScopeKey(model);
  const inScope = record && scope !== null && record.scopeKey === scope ? record : null;
  const items: ThinkingEvidenceItem[] = [...(inScope?.evidence ?? [])];

  if (observation && scope !== null && observation.scopeKey === scope) {
    items.push({
      source: "observed-generation",
      capability: "CONFIRMED_THINKING",
      detail:
        `A ${observation.thinkingChars}-character \`${observation.marker}\` block was produced on ` +
        `${observation.backendLabel} (${observation.computeLabel}) at ` +
        `${new Date(observation.observedAt).toISOString()}, for this exact artifact.`,
      weak: false,
    });
  }

  const curated = curatedThinking(model.hfRepo, curatedTable);
  if (curated) items.push(curated);

  const hint = thinkingFromFileName(model.hfFile ?? model.filePath);
  if (hint) items.push(hint);

  return resolveThinkingCapability(items, inScope?.probeError ?? null);
}

/**
 * The detail text under a badge: the state, then where it came from.
 *
 * All four states say something here, including the two that never get a
 * badge, because the detail line is where there is room for the qualifier that
 * makes "No thinking mode" and "unknown" honest.
 */
export function describeThinkingCapability(report: ThinkingCapabilityReport): string {
  const head = THINKING_CAPABILITY_LABELS[report.capability];
  if (!report.decidedBy) {
    return report.probeError
      ? `${head} — nothing readable said either way: ${report.probeError}`
      : report.evidence.length > 0
        ? `${head} — only a weak signal is available: ${report.evidence[0].detail}`
        : `${head} — no chat template or recorded observation has been read for this model.`;
  }
  return [
    `${head} — ${THINKING_EVIDENCE_LABELS[report.decidedBy.source]}.`,
    report.decidedBy.detail,
    report.conflict,
  ].filter((s): s is string => !!s).join(" ");
}
