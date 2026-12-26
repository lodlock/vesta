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
// ## Why HuggingFace repo metadata is not FETCHED here
//
// It was audited and deliberately left out. `hf-client.ts` fetches a repo's
// `.gguf` tree and an LFS oid, and nothing else; reading `config.json` off the
// Hub would add an outbound request for an answer the downloaded GGUF already
// carries in its own `general.*` metadata and in `tokenizer.chat_template` —
// and carries BETTER, because it describes the exact file on disk rather than
// whatever the repo's main branch says today. What the artifact itself states
// about which published model it is becomes an `ArtifactProvenance`, which
// `upstream-variants.ts` resolves. There is no network evidence source for
// that reason, not by omission.
//
// ## What this module does NOT decide: which model it is
//
// A chat template says what will be RENDERED. It does not say which published
// variant the weights are, and the two come apart: `unsloth/Qwen3-4B-Instruct-
// 2507-GGUF` embeds the original Qwen3 hybrid template with the
// `enable_thinking` branch deleted, so it mentions `<think>`, `</think>` and
// `reasoning_content` while never opening a reasoning channel for its own
// turn — and the model it packages is the one Qwen documents as non-thinking.
// So identity lives in `upstream-variants.ts`, and the item it produces
// (`upstream-variant`) is resolved HERE, between a template that opens a
// channel and a template that only mentions one.

import type { InstalledModel } from "./types";

/**
 * What is established about a model's reasoning channel.
 *
 *   CONFIRMED_THINKING      the model's own chat format expresses a reasoning
 *                           channel with no switch to turn it off, or a real
 *                           generation has produced one.
 *   OPTIONAL_THINKING       the chat format carries a reasoning channel AND a
 *                           variable that enables or disables it. This is the
 *                           Qwen3 hybrid shape, and it is the state LODNARB's own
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
 * the precedence order — see {@link resolveThinkingCapability}.
 *
 *   gguf-chat-template  `tokenizer.chat_template` (or a named variant) out of
 *                       the GGUF's own metadata KV section.
 *   tokenizer-config    `chat_template` in a `tokenizer_config.json` that sits
 *                       beside a QAIRT bundle's weights.
 *   upstream-variant    the exact published model this artifact is, identified
 *                       from provenance its publisher wrote, plus what that
 *                       publisher says about the variant's reasoning channel.
 *                       See `upstream-variants.ts`.
 *   observed-generation a distinct, non-empty reasoning block in a real
 *                       successful generation on this device.
 *   filename-heuristic  the WORD "thinking" in the artifact's file name.
 *                       ALWAYS weak — and not to be confused with identifying
 *                       a whole published model name, which is an identity and
 *                       arrives as `upstream-variant`.
 */
export type ThinkingEvidenceSource =
  | "gguf-chat-template"
  | "tokenizer-config"
  | "upstream-variant"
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
  "upstream-variant": "the published model this artifact is, and its publisher's own statement",
  "observed-generation": "observed in a successful generation on this device",
  "filename-heuristic": "file name only — heuristic, decides nothing",
};

/**
 * What CONFIRMED_NON_THINKING does and does not claim, in one place so the UI
 * and the docs cannot drift from each other.
 */
export const CAPABILITY_LIMITS =
  "A chat template that expresses no reasoning channel means this model has " +
  "no dedicated thinking mode in the format LODNARB drives it with. It is not a " +
  "promise that the weights never emit reasoning prose.";

/**
 * Only the capability conclusions that are a positive claim.
 *
 * CONFIRMED_NON_THINKING is deliberately not here. "No thinking mode" on every
 * ordinary instruct model is noise that reads as a shortcoming, and UNKNOWN
 * with a badge would be a claim about a model nothing examined. Both still say
 * what they are in the detail line, where there is room for the qualifier.
 *
 * This is the EVIDENCE level and it is not what a badge is drawn from —
 * {@link BADGED_STATUSES} is, because a badge has to say whether reasoning is
 * controllable and a capability cannot.
 */
export const BADGED_CAPABILITIES: readonly ThinkingCapability[] = [
  "CONFIRMED_THINKING",
  "OPTIONAL_THINKING",
];

/**
 * Identity strings an artifact states about ITSELF, captured verbatim.
 *
 * A GGUF's `general.basename` / `general.base_model.0.repo_url`, or a bundle
 * neighbour's `_name_or_path`. Each carries the key it was read from, because
 * a claim whose origin is lost cannot be judged — and because two keys naming
 * two different models must be detectable as the disagreement they are.
 *
 * Stored inside the structural record: it is derived from the same read, for
 * the same bytes, and is re-derivable with them.
 */
export interface ArtifactProvenance {
  claims: { key: string; value: string }[];
}

export interface ThinkingEvidenceItem {
  source: ThinkingEvidenceSource;
  /** What this one source, on its own, establishes. Never UNKNOWN. */
  capability: Exclude<ThinkingCapability, "UNKNOWN">;
  /** Exact: names the key, file, variable or marker it was read from. */
  detail: string;
  /** True when this item must never decide a state by itself. */
  weak: boolean;
  /**
   * The switch variables this item found, when it found any.
   *
   * Carried as data rather than left inside `detail`, because the per-model
   * thinking control is only offered when a switch is evidenced in THIS
   * artifact's own chat template — and reading that back out of a sentence is
   * how a toggle ends up offered for a model nothing can apply it to. See
   * {@link thinkingSwitchControl}.
   */
  switchNames?: string[];
  /**
   * The template mentions a reasoning channel only to PARSE or RE-RENDER one
   * from a prior turn, and never opens one for the model's own turn.
   *
   * Always paired with `weak: true`. It is the shape
   * `unsloth/Qwen3-4B-Instruct-2507-GGUF` ships: the original Qwen3 hybrid
   * template with its `enable_thinking` branch deleted, so the reasoning
   * plumbing for history survives with nothing left to produce it.
   */
  representational?: boolean;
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
  /**
   * Markers the GENERATION PROMPT opens: the channel this template actually
   * asks the model to produce on its own turn.
   *
   * This is the distinction that separates "the format can carry reasoning"
   * from "this model is being asked to reason", and every case below was read
   * out of the publisher's own template rather than guessed:
   *
   *   Qwen3-4B-Thinking-2507   the generation prompt is
   *                            `'<|im_start|>assistant\n<think>\n'` — opened,
   *                            always on, no switch.
   *   Qwen3-0.6B/1.7B/4B/8B    the generation prompt emits a CLOSED, EMPTY
   *                            `<think>\n\n</think>` and only when
   *                            `enable_thinking is false`. Hybrid, and the
   *                            switch decides before this does.
   *   unsloth/Qwen3-4B-Instruct-2507-GGUF
   *                            `'<|im_start|>assistant\n'` and nothing else.
   *                            Its `<think>`, `</think>` and
   *                            `reasoning_content` occurrences are all in the
   *                            history loop. Nothing is opened.
   */
  openedInGenerationPrompt: string[];
  /**
   * There are markers, but none of them is opened for this model's own turn:
   * the template can represent a reasoning channel it never asks for.
   */
  representationalOnly: boolean;
}

/**
 * The tail of a template that is emitted AFTER the last message — what the
 * model continues from.
 *
 * Every HuggingFace chat template gates it on `add_generation_prompt`, so the
 * region runs from the last mention of that variable to the end. A template
 * that never mentions it has no separable generation prompt and the whole
 * template is used: the conservative reading, and the one that keeps the
 * previous behaviour for a format that does not follow the convention.
 */
export function generationPromptRegion(template: string): string {
  const at = template.lastIndexOf("add_generation_prompt");
  return at === -1 ? template : template.slice(at);
}

/**
 * Whether a region OPENS a reasoning channel rather than closing an empty one.
 *
 * Qwen3's suppression branch emits `<think>\n\n</think>`: an open marker
 * immediately followed by its close with nothing in between. That is the
 * template saying "do not think", and counting it as an opened channel would
 * invert the one case that proves reasoning was switched off.
 */
function openedMarkers(region: string): string[] {
  const out: string[] = [];
  for (const { open, close } of THINKING_MARKER_PAIRS) {
    let from = 0;
    for (;;) {
      const at = region.indexOf(open, from);
      if (at === -1) break;
      const after = region.slice(at + open.length);
      // Whitespace, Jinja's escaped newlines and its string quoting still make
      // the pair empty: `'<think>\n\n</think>\n\n'`.
      const emptyClose = new RegExp(
        '^(?:\\s|\\\\n|\\\\t|\'|"|\\+)*' + close.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      );
      if (!emptyClose.test(after) && !out.includes(open)) out.push(open);
      from = at + open.length;
    }
  }
  // A channel NAME is opened wherever it appears: `<|channel|>analysis` has no
  // closing counterpart that could be empty.
  for (const construct of REASONING_CONSTRUCTS) {
    if (!construct.startsWith("<|channel|>")) continue;
    if (region.toLowerCase().includes(construct.toLowerCase()) && !out.includes(construct)) {
      out.push(construct);
    }
  }
  return out;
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
  const openedInGenerationPrompt = openedMarkers(generationPromptRegion(template));
  return {
    markers,
    switches,
    openedInGenerationPrompt,
    representationalOnly: markers.length > 0 && openedInGenerationPrompt.length === 0,
  };
}

/**
 * What a chat template establishes on its own, or null when there is no
 * template to read.
 *
 * Four answers, and the third is the fix for a real misclassification:
 *
 *  1. **A switch outranks everything else here.** A template carrying both a
 *     switch and a marker is the hybrid shape, and reporting it as always-on
 *     would make LODNARB's own `enableThinking: false` look like it was fighting
 *     the model.
 *  2. **A channel OPENED in the generation prompt is always-on.** The template
 *     puts the model inside a reasoning block before it writes a token.
 *  3. **Markers that are only PARSED or RE-RENDERED decide nothing.** They used
 *     to be read as always-on, on the reasoning that "a template only strips
 *     what its model emits". That reasoning is false for a repack:
 *     `unsloth/Qwen3-4B-Instruct-2507-GGUF` inherited the hybrid template's
 *     entire history loop — `{%- if '</think>' in content %}`,
 *     `content.split('</think>')`, a `reasoning_content` re-render — with the
 *     `enable_thinking` branch deleted, while Qwen's own 2507-Instruct
 *     template contains none of those strings at all. So the item comes back
 *     `weak` and `representational`: recorded, shown, and never a state. What
 *     a reasoning-capable template proves is that the FORMAT can carry a
 *     channel; which variant the weights are is `upstream-variants.ts`'s
 *     question, and its item is what decides instead.
 *  4. **No marker at all is the structural negative**, unchanged.
 *
 * Case 3 is deliberately not turned into a negative either: a format whose
 * model opens its own channel (gpt-oss harmony's `<|channel|>analysis` in the
 * model's output rather than in the prompt) looks the same from here, and
 * calling that non-thinking would be the mirror of the bug being fixed.
 */
export function analyzeChatTemplate(
  template: string | null | undefined,
  source: Extract<ThinkingEvidenceSource, "gguf-chat-template" | "tokenizer-config">,
  origin: string,
): ThinkingEvidenceItem | null {
  if (typeof template !== "string" || template.trim().length === 0) return null;
  const { markers, switches, openedInGenerationPrompt, representationalOnly } =
    chatTemplateSignals(template);
  if (switches.length > 0) {
    return {
      source,
      capability: "OPTIONAL_THINKING",
      detail: `${origin} carries the reasoning switch ${switches.join(", ")}${
        markers.length > 0 ? ` and the marker ${markers.join(", ")}` : ""
      }.`,
      weak: false,
      switchNames: [...switches],
    };
  }
  if (openedInGenerationPrompt.length > 0) {
    return {
      source,
      capability: "CONFIRMED_THINKING",
      detail:
        `${origin} opens a reasoning channel (${openedInGenerationPrompt.join(", ")}) in its own ` +
        "generation prompt, with no switch to disable it.",
      weak: false,
    };
  }
  if (representationalOnly) {
    return {
      source,
      capability: "CONFIRMED_THINKING",
      detail:
        `${origin} mentions a reasoning channel (${markers.join(", ")}) only where it parses or ` +
        "re-renders a previous turn's reasoning: its generation prompt opens no channel and it " +
        "carries no switch. That says the chat FORMAT can represent reasoning, not that this " +
        "model variant produces it, so on its own it establishes nothing.",
      weak: true,
      representational: true,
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

/**
 * Identity keys a GGUF states about itself, verbatim.
 *
 * These are written by whoever converted the model and are the reason a local
 * `.gguf` import with no `hfRepo` can still be identified exactly. The ones
 * read are the ones that name a MODEL:
 *
 *   general.basename                  "Qwen3-4B-Instruct-2507"
 *   general.name                      "Qwen3-4B-Instruct-2507"
 *   general.base_model.0.name         "Qwen3 4B Instruct 2507"
 *   general.base_model.0.repo_url     "https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507"
 *
 * (Values above are the real ones in `unsloth/Qwen3-4B-Instruct-2507-GGUF`'s
 * Q4_K_M file, read out of its header.)
 *
 * `general.quantized_by`, `general.size_label` and the rest are deliberately
 * not here: they identify a packager and a size, not a model. The bound worth
 * knowing is that a FINETUNE of a known base carries its base's keys, so it
 * can be identified as the base — but only while nothing else in the artifact
 * disagrees (two claims naming different variants resolve to NOTHING), and
 * only while its own chat template says nothing, which outranks this.
 */
export function ggufArtifactProvenance(
  info: Record<string, unknown> | null | undefined,
): ArtifactProvenance | null {
  if (!info) return null;
  const keys = [
    "general.basename",
    "general.name",
    "general.base_model.0.name",
    "general.base_model.0.repo_url",
  ];
  const claims = keys.flatMap((key) => {
    const value = info[key];
    return typeof value === "string" && value.trim().length > 0
      ? [{ key, value: value.trim() }]
      : [];
  });
  return claims.length > 0 ? { claims } : null;
}

/**
 * Identity keys a bundle neighbour states, verbatim.
 *
 * A QAIRT bundle embeds no chat template, but the HuggingFace files beside its
 * weights sometimes carry `_name_or_path` — the repo the export was made from.
 * Read opportunistically: its absence is the normal case and is not an error.
 */
export function jsonArtifactProvenance(
  raw: string | null | undefined,
  file: string,
): ArtifactProvenance | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const claims = ["_name_or_path", "name_or_path"].flatMap((key) => {
      const value = parsed[key];
      return typeof value === "string" && value.trim().length > 0
        ? [{ key: `${file} ${key}`, value: value.trim() }]
        : [];
    });
    return claims.length > 0 ? { claims } : null;
  } catch {
    return null;
  }
}

/** Every claim from several reads, de-duplicated by key and value. */
export function mergeArtifactProvenance(
  ...parts: (ArtifactProvenance | null | undefined)[]
): ArtifactProvenance | null {
  const claims: { key: string; value: string }[] = [];
  for (const part of parts) {
    for (const claim of part?.claims ?? []) {
      if (!claims.some((c) => c.key === claim.key && c.value === claim.value)) claims.push(claim);
    }
  }
  return claims.length > 0 ? { claims } : null;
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

/**
 * Bumped to 2 by the addition of `provenance`.
 *
 * A version bump is also the backfill: `parseThinkingRecord` reads a v1 value
 * as NO record, `needsThinkingDerivation` compares the record's scope key
 * against the row's and finds none, and the next `refresh()` re-derives from
 * the artifact. Nothing migrates a stored JSON blob — the thing it describes
 * is still on disk and is cheaper to read again than to rewrite blind.
 */
export const THINKING_RECORD_VERSION = 2;

/**
 * What was derived WITHOUT running the model, stored on the registry row.
 *
 * Never holds an `observed-generation` item: an observation is not
 * re-derivable, so it lives in its own table and cannot be overwritten by a
 * re-derivation. `scopeKey` is carried so a record left behind by different
 * bytes is detected and ignored instead of inherited.
 *
 * `provenance` is kept RAW rather than resolved. Which published variant a
 * claim names is a question about LODNARB's own table — a table that changes
 * when a model is added to it — so resolving at install would freeze an answer
 * that a later build knows better. The claims are facts about the bytes; the
 * conclusion is computed on every read.
 */
export interface ThinkingStructuralRecord {
  v: number;
  scopeKey: string;
  derivedAt: number;
  evidence: ThinkingEvidenceItem[];
  /** Identity the artifact states about itself. Null when it states none. */
  provenance: ArtifactProvenance | null;
  /** Why nothing could be read. Null when the read succeeded. */
  probeError: string | null;
}

const SOURCES = new Set<string>([
  "gguf-chat-template", "tokenizer-config", "upstream-variant",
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
  // An upstream-variant item is DERIVED from `provenance` on every read and is
  // never stored: storing it would let a build's table be frozen into a row.
  if (i.source === "upstream-variant") return null;
  const switchNames = Array.isArray(i.switchNames)
    ? i.switchNames.filter((n): n is string => typeof n === "string" && n.length > 0)
    : [];
  return {
    source: i.source,
    capability: i.capability,
    detail: i.detail,
    weak: i.weak,
    ...(switchNames.length > 0 ? { switchNames } : {}),
    ...(i.representational === true ? { representational: true as const } : {}),
  };
}

/** Claims an artifact made about itself, or null. A malformed one is null. */
export function parseArtifactProvenance(value: unknown): ArtifactProvenance | null {
  if (!value || typeof value !== "object") return null;
  const raw = (value as ArtifactProvenance).claims;
  if (!Array.isArray(raw)) return null;
  const claims = raw.flatMap((c) =>
    c && typeof c === "object" &&
    typeof (c as { key?: unknown }).key === "string" &&
    typeof (c as { value?: unknown }).value === "string" &&
    (c as { value: string }).value.length > 0
      ? [{ key: (c as { key: string }).key, value: (c as { value: string }).value }]
      : [],
  );
  return claims.length > 0 ? { claims } : null;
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
      provenance: parseArtifactProvenance(parsed.provenance),
      probeError: typeof parsed.probeError === "string" ? parsed.probeError : null,
    };
  } catch {
    return null;
  }
}

export function serializeThinkingRecord(record: ThinkingStructuralRecord): string {
  return JSON.stringify(record);
}

// ── Resolution ──────────────────────────────────────────────────────────────

/**
 * Precedence, highest first. Each step exists because the one below it can be
 * wrong in a way this one is not:
 *
 *   1. a structural POSITIVE from the artifact's own chat template — a
 *      reasoning switch, or a channel the template OPENS in its generation
 *      prompt. Model-authored, exact, and about what will actually be rendered
 *      for the bytes on disk, which is why nothing overrides it.
 *   2. a runtime OBSERVATION — a real non-empty reasoning block this device
 *      produced. It outranks the two steps below because they are claims about
 *      a model while this is a thing that happened. It never downgrades a
 *      positive: seeing reasoning on a model whose template says OPTIONAL
 *      leaves it OPTIONAL, which is what it is.
 *   3. the UPSTREAM VARIANT — which published model this artifact is, from
 *      provenance its publisher wrote, plus that publisher's own statement.
 *      It sits above the structural negative because a negative is an
 *      inference from absence, and above a REPRESENTATIONAL template item
 *      (which is weak and decides nothing at all) because a template that can
 *      carry a reasoning channel is not a variant documented to use one. That
 *      ordering is the whole fix for `Qwen3-4B-Instruct-2507` read through
 *      unsloth's repacked template.
 *   4. a structural NEGATIVE — a template that was read and carries nothing.
 *   5. nothing → UNKNOWN. A weak item never reaches this list.
 *
 * Disagreement between a step that decided and one that did not is recorded in
 * `conflict` and surfaced, never dropped: the interesting cases are a publisher
 * statement contradicted by the artifact's own template, and a template that
 * says non-thinking under a model that was seen reasoning.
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
  const upstream = usable.find((i) => i.source === "upstream-variant") ?? null;
  const positive = structural.find((i) => i.capability !== "CONFIRMED_NON_THINKING") ?? null;
  const negative = structural.find((i) => i.capability === "CONFIRMED_NON_THINKING") ?? null;

  const decidedBy = positive ?? observed ?? upstream ?? negative ?? null;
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
    ...(upstream ? [upstream] : []),
    ...(negative ? [negative] : []),
    ...items.filter((i) => i.weak),
  ];
  return { capability, decidedBy, evidence: ordered, conflict, probeError };
}

/**
 * The whole answer for one installed model.
 *
 * Takes the stored structural record, the newest observation for this
 * artifact, and the upstream-variant item resolved from the record's
 * provenance (`upstreamVariantEvidence` in `upstream-variants.ts` — passed in
 * rather than imported, because this module decides and owns no table).
 *
 * A record whose `scopeKey` does not match the model's current scope is
 * IGNORED — that is how a replaced artifact fails to inherit a conclusion
 * about different bytes — and so is an observation from another scope.
 */
export function thinkingCapabilityFor(
  model: ThinkingScopedModel & Pick<InstalledModel, "hfRepo" | "hfFile">,
  record: ThinkingStructuralRecord | null,
  observation: ThinkingObservation | null,
  identity: ThinkingEvidenceItem | null,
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

  if (identity) items.push(identity);

  const hint = thinkingFromFileName(model.hfFile ?? model.filePath);
  if (hint) items.push(hint);

  return resolveThinkingCapability(items, inScope?.probeError ?? null);
}

// ── The per-model thinking switch ───────────────────────────────────────────

/**
 * What the user chose for a model whose reasoning can be switched.
 *
 * `null` is a value, not a missing one: it means "whatever the model's own
 * chat template does by default", and it is what every row starts at. LODNARB
 * passes NOTHING to the runtime for it, so the default is upstream's rather
 * than LODNARB's opinion of upstream's — which for Qwen3 is reasoning ON.
 */
export type ThinkingPreference = "on" | "off" | null;

export function parseThinkingPreference(value: unknown): ThinkingPreference {
  return value === "on" || value === "off" ? value : null;
}

export const THINKING_PREFERENCE_LABELS: Record<"on" | "off", string> = {
  on: "Thinking on",
  off: "Thinking off",
};

/**
 * Which lanes can actually carry the switch to a model, and what each does
 * with it. A lane that cannot carry it gets no control, however optional the
 * model is — see {@link thinkingSwitchControl}.
 *
 * Every entry is a call that exists in this repository, not a capability
 * claimed on a runtime's behalf:
 *
 *   llama_cpp          `llm-engine.generate` passes `enable_thinking` into
 *                      llama.rn's `completion`, which hands it to
 *                      `getFormattedChat` and so to the Jinja renderer as the
 *                      template variable of that name. Attested: LODNARB's
 *                      assist surface has driven it as `false` since the
 *                      surface existed.
 *   geniex_llama_cpp   `npuGenerate` forwards `enableThinking` to
 *   qualcomm_npu       `LodnarbNpuModule.generate`, which calls GenieX's
 *                      `applyChatTemplate(messages, tools, enableThinking,
 *                      addGenerationPrompt)` — the SDK's own parameter, read
 *                      out of the AAR. So the runtime API does expose a way to
 *                      apply it, and it is applied. What LODNARB cannot do is
 *                      attest the RESULT: GenieX renders the template itself
 *                      and reports nothing about what it did with the flag,
 *                      and QAIRT's reasoning output is still an open audit
 *                      (`docs/BUGS.md`). `attested: false` says exactly that,
 *                      and it is what WITHHOLDS the control: a value being
 *                      passed into a backend is not enough to present the
 *                      control as user-facing and reliable. The plumbing stays
 *                      (`appliesSwitch`, `applied`) so that attesting a lane
 *                      later is a change to this table rather than a feature
 *                      to rebuild.
 */
export interface ThinkingSwitchLane {
  /** Does this lane pass the value to the model at all? */
  appliesSwitch: boolean;
  /** Can LODNARB show that the runtime honoured it? */
  attested: boolean;
  /** How it travels, in one phrase. */
  via: string;
}

export const THINKING_SWITCH_LANES: Readonly<Record<string, ThinkingSwitchLane>> = {
  llama_cpp: {
    appliesSwitch: true,
    attested: true,
    via: "llama.rn renders the chat template with `enable_thinking`",
  },
  geniex_llama_cpp: {
    appliesSwitch: true,
    attested: false,
    via: "GenieX's own `applyChatTemplate(..., enableThinking, ...)`",
  },
  qualcomm_npu: {
    appliesSwitch: true,
    attested: false,
    via: "GenieX's own `applyChatTemplate(..., enableThinking, ...)`",
  },
  // The engine renders the template with `enable_thinking`, as llama.rn does. Not attested until
  // a phone run has shown it both ways.
  bigmoe: {
    appliesSwitch: true,
    attested: false,
    via: "the BigMoE engine's `chat_template_kwargs.enable_thinking`",
  },
};

export function thinkingSwitchLane(backend: string): ThinkingSwitchLane {
  return (
    THINKING_SWITCH_LANES[backend] ?? {
      appliesSwitch: false,
      attested: false,
      via: "this backend has no chat-template switch to pass it to",
    }
  );
}

export type ThinkingSwitchBlocked =
  | "not-optional"
  | "no-switch-in-artifact"
  | "backend-cannot-apply"
  | "control-not-attested";

export interface ThinkingSwitchControl {
  /** Offer the control, or do not. There is no third answer. */
  exposed: boolean;
  /**
   * Whether LODNARB can say this model's reasoning is actually under the user's
   * control: a switch exists in this artifact, the lane carries it, AND the
   * lane can show the runtime honoured it.
   *
   * This is the SAME condition as `exposed`, deliberately: a control is
   * offered only where control can be attested. The two names are kept apart
   * because they answer two different questions — draw the control, and make
   * the claim — and because the one way they could come apart is a lane that
   * becomes attested before it has a UI, which must not silently start
   * labelling models "Thinking optional".
   */
  controllable: boolean;
  /**
   * Whether a stored preference would actually REACH the runtime on this lane.
   *
   * Wider than `exposed`, and the two come apart on exactly the lanes where it
   * matters. Both GenieX lanes forward `enableThinking` into
   * `applyChatTemplate` — the call exists and is made — but they render the
   * template themselves and report nothing back, so `attested` is false and
   * nothing in the build can state what the runtime did with the flag. The
   * control is therefore NOT offered there: a value being passed in is not
   * enough to present the switch as user-facing and reliable.
   *
   * The field exists for two honest uses and no third one. A preference stored
   * before the control was withdrawn is still applied by
   * `lib/llm/thinking-mode.ts`, so the summary line and the diagnostics report
   * must be able to say the value is being sent rather than quietly drop a
   * choice that is still in effect. And a lane being considered for
   * attestation needs the plumbing demonstrably intact before it is trusted.
   * It must never gate a control or a label.
   */
  applied: boolean;
  /** Why not, when it is not. */
  blocked: ThinkingSwitchBlocked | null;
  /** The template variable that would carry it. */
  switchName: string | null;
  lane: ThinkingSwitchLane;
  /** One sentence for the UI, in every case. */
  note: string;
}

/**
 * Whether a per-model thinking control may be offered for this model.
 *
 * FOUR conditions, all required, and each rules out a control that would lie:
 *
 *  1. the resolved capability is OPTIONAL_THINKING. A thinking-only model gets
 *     no fake disable, a non-thinking model gets no fake enable, and UNKNOWN
 *     gets nothing because nothing was established.
 *  2. a switch is evidenced in THIS ARTIFACT's own chat template. A model that
 *     is OPTIONAL because its PUBLISHER says so — a QAIRT bundle identified by
 *     provenance whose own tokenizer config exposed no template — has nothing
 *     here to carry the value, and offering the control would be LODNARB
 *     pretending it read a template it did not. The identity is still honoured
 *     for the STATE; it just cannot produce a switch.
 *  3. the lane passes the value to the model at all.
 *  4. the lane can ATTEST what the runtime did with it. A value that is
 *     demonstrably sent but whose effect nothing in the build can observe is
 *     not a control a user can rely on — it is an unverifiable request. Both
 *     GenieX lanes are in exactly that position: `applyChatTemplate` is called
 *     with the flag, GenieX renders the template itself, and nothing comes
 *     back. The plumbing is preserved and reported (`applied`), so attesting a
 *     lane is a change to one table entry and not a feature to rebuild.
 */
export function thinkingSwitchControl(
  report: ThinkingCapabilityReport,
  backend: string,
): ThinkingSwitchControl {
  const lane = thinkingSwitchLane(backend);
  const templateSwitch = report.evidence.find(
    (i) =>
      (i.source === "gguf-chat-template" || i.source === "tokenizer-config") &&
      (i.switchNames?.length ?? 0) > 0,
  );
  const switchName = templateSwitch?.switchNames?.[0] ?? null;
  const blocked: ThinkingSwitchBlocked | null =
    report.capability !== "OPTIONAL_THINKING"
      ? "not-optional"
      : !switchName
        ? "no-switch-in-artifact"
        : !lane.appliesSwitch
          ? "backend-cannot-apply"
          : !lane.attested
            ? "control-not-attested"
            : null;
  const note =
    blocked === null
      ? `Sent as \`${switchName}\` — ${lane.via}.`
      : blocked === "not-optional"
        ? `${THINKING_CAPABILITY_LABELS[report.capability]}: there is no switch to offer.`
        : blocked === "no-switch-in-artifact"
          ? "This model's reasoning is switchable upstream, but no chat template carrying the" +
            " switch was read from this artifact, so LODNARB has nothing to send it through."
          : blocked === "backend-cannot-apply"
            ? `This backend cannot apply a chat-template switch: ${lane.via}.`
            : `This lane would send it as \`${switchName}\` — ${lane.via} — but it renders the` +
              " template itself and reports nothing back, so LODNARB cannot confirm the runtime" +
              " honoured it. No reasoning control is offered here until that can be verified.";
  return {
    // A control is offered only where control can be ATTESTED. `applied` keeps
    // the plumbing fact separate: a preference stored before the control was
    // withdrawn is still sent, and a lane can be validated before it is
    // trusted.
    exposed: blocked === null,
    controllable: blocked === null,
    applied: blocked === null || blocked === "control-not-attested",
    blocked,
    switchName,
    lane,
    note,
  };
}

/**
 * What to hand the runtime for this turn: `true`, `false`, or nothing at all.
 *
 * `undefined` is the third answer and the default one — it leaves the model's
 * own template default standing instead of restating it, which is also what
 * keeps this change invisible for every user who never touches the control.
 *
 * `suppressed` is LODNARB's own stronger policy and wins over the preference:
 * the spoken assist surface has no room to think out loud, and a background
 * memory extraction is not a conversation. Both have passed `false` since
 * before there was a preference, and a user's "Thinking on" must not turn
 * reasoning on inside them.
 */
export function enableThinkingForTurn(args: {
  preference: ThinkingPreference;
  suppressed: boolean;
}): boolean | undefined {
  if (args.suppressed) return false;
  if (args.preference === "on") return true;
  if (args.preference === "off") return false;
  return undefined;
}

/**
 * The compact "Thinking optional · Thinking off" line.
 *
 * One function so a card, a fallback candidate row and the saved fallback
 * PREVIEW cannot describe the same model differently. The preference is only
 * named when it has been set AND the control is actually exposed: a stored
 * value nothing can apply is not something to print as if it were in effect.
 */
export function thinkingStateSummary(
  report: ThinkingCapabilityReport,
  preference: ThinkingPreference = null,
  backend?: string,
): string {
  const head = THINKING_STATUS_LABELS[thinkingStatus(report, backend).status];
  if (!preference) return head;
  // Named when the value is actually SENT, which is `applied` and not
  // `exposed`: an unattested lane offers no control but still applies a
  // preference stored before it was withdrawn, and a user who chose "Thinking
  // off" there should see their choice rather than have it disappear because
  // the runtime will not confirm it.
  const applies = backend === undefined || thinkingSwitchControl(report, backend).applied;
  return applies ? `${head} · ${THINKING_PREFERENCE_LABELS[preference]}` : head;
}

/**
 * The detail line under the badge.
 *
 * `backend` is optional and its absence is a real answer rather than a
 * default: with no lane named, nothing can say whether the switch reaches the
 * model, so the status can never be `optional`. Every caller that has a lane
 * passes it.
 */
export function describeThinkingCapability(
  report: ThinkingCapabilityReport,
  backend?: string,
): string {
  const status = thinkingStatus(report, backend);
  const head = THINKING_STATUS_LABELS[status.status];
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
    status.controllabilityNote,
    report.conflict,
  ].filter((s): s is string => !!s).join(" ");
}

// ── The user-facing status: capability AND controllability ──────────────────

/**
 * What LODNARB says about a model's reasoning, in the five meanings that are
 * actually distinguishable.
 *
 * This is a SEPARATE question from {@link ThinkingCapability}, and conflating
 * them is what produced a wrong label on a real device. A capability is a
 * conclusion about an artifact's chat format and its published identity: it
 * can say a reasoning channel exists and that a switch exists in the template.
 * It cannot say whether THIS BUILD, on THIS LANE, can actually turn that
 * channel on and off — and "Thinking optional" means exactly that it can.
 *
 * On QAIRT the two come apart. A Qwen3 bundle's template carries
 * `enable_thinking`, so the capability is OPTIONAL_THINKING; the lane forwards
 * the flag into GenieX's own `applyChatTemplate`, so the value is applied; and
 * GenieX renders the template itself and reports nothing back, so nothing in
 * the build can attest that the flag did anything — which is why no control is
 * offered there at all. Calling that model
 * "Thinking optional" is a claim about LODNARB's control that LODNARB cannot make.
 * It has, however, physically produced a reasoning block on device — which is
 * a fact, and the one this status names.
 *
 *   optional   LODNARB can actually control reasoning on and off for THIS
 *              artifact on THIS lane: the switch is offered AND the lane can
 *              show the runtime honoured it.
 *   observed   this exact installed artifact HAS physically emitted reasoning
 *              on this device, and LODNARB cannot currently control whether it
 *              does so.
 *   capable    artifact or publisher evidence says a reasoning channel is
 *              supported, this exact artifact has not been observed using one,
 *              and there is no attested control.
 *   none       exact variant / artifact / lane evidence says this is
 *              non-thinking. See {@link CAPABILITY_LIMITS} for what that does
 *              and does not claim.
 *   unknown    the evidence is insufficient, ambiguous or conflicting.
 *
 * Three rules hold over the whole type, and each rules out a claim the old
 * two-level labelling could make:
 *
 *   - **capability is not controllability.** A switch in a template is not a
 *     switch LODNARB can attest.
 *   - **observation is not controllability.** Seeing reasoning says the model
 *     reasons, never that it can be stopped.
 *   - **absence of observed thinking NEVER proves non-thinking.** `none` comes
 *     only from positive negative evidence (a template that was read and
 *     carries nothing, or a publisher's own statement about the exact
 *     variant), never from "we have not seen it".
 */
export type ThinkingStatus = "optional" | "observed" | "capable" | "none" | "unknown";

export const THINKING_STATUS_LABELS: Record<ThinkingStatus, string> = {
  optional: "Thinking optional",
  observed: "Thinking observed",
  capable: "Thinking capable",
  none: "No thinking mode",
  unknown: "Thinking mode unknown",
};

/**
 * What each status means, in one sentence, in the one place the UI, the
 * diagnostics report and the docs all read it from.
 */
export const THINKING_STATUS_MEANINGS: Record<ThinkingStatus, string> = {
  optional:
    "LODNARB can turn this model's reasoning on and off, and the lane can show the runtime honoured it.",
  observed:
    "This exact artifact has produced a reasoning block on this device. LODNARB cannot currently control whether it does.",
  capable:
    "Evidence says this model supports a reasoning channel. It has not been observed using one here, and there is no attested control.",
  none:
    "Evidence about this exact variant and artifact says it has no dedicated reasoning channel in the format LODNARB drives it with.",
  unknown: "Nothing readable said either way.",
};

/**
 * The statuses a badge is drawn for: the three that are a positive claim.
 *
 * `none` stays unbadged because "No thinking mode" on every ordinary instruct
 * model is noise that reads as a shortcoming, and `unknown` stays unbadged
 * because a badge there would be a claim about a model nothing examined. Both
 * still say what they are in the detail line, where there is room for the
 * qualifier.
 */
export const BADGED_STATUSES: readonly ThinkingStatus[] = ["optional", "observed", "capable"];

export function thinkingStatusBadgeLabel(status: ThinkingStatus): string | null {
  return BADGED_STATUSES.includes(status) ? THINKING_STATUS_LABELS[status] : null;
}

export interface ThinkingStatusReport {
  status: ThinkingStatus;
  /** A positive runtime observation for THIS artifact is among the evidence. */
  observed: boolean;
  /** The switch is offered, which is only where control can be attested. */
  controllable: boolean;
  /** The whole switch answer, including the sent-but-unattested case. */
  control: ThinkingSwitchControl;
  /** The evidence-level conclusion this was derived from. */
  capability: ThinkingCapability;
  /** Which evidence item decided the capability, when one did. */
  decidedBy: ThinkingEvidenceItem | null;
  /** One sentence about control, or null when there is nothing to say. */
  controllabilityNote: string | null;
}

/**
 * The five-state status for one resolved capability report on one lane.
 *
 * PURE, and derived rather than stored: it is a function of the capability
 * report (which carries its own evidence) and the backend. Nothing new is
 * persisted for it, so no migration and nothing that can go stale.
 *
 * Precedence, and why it is this way round: `optional` outranks `observed`
 * because the definition of `observed` says in so many words that LODNARB cannot
 * control the channel, so a controllable model is never `observed`. `observed`
 * outranks `capable` because one is a thing that happened and the other is a
 * claim about a model. Both outrank `none`, which is unreachable from a
 * positive observation anyway — `resolveThinkingCapability` already puts an
 * observation above a structural negative.
 */
export function thinkingStatus(
  report: ThinkingCapabilityReport,
  backend?: string,
): ThinkingStatusReport {
  // No lane named is not a default: with no lane there is nothing that could
  // carry the switch, so the control is not attested and the status cannot be
  // `optional`. `thinkingSwitchLane` returns the honest no-switch lane for an
  // unrecognised id, which is what an absent one is.
  const control = thinkingSwitchControl(report, backend ?? "");
  const observed = report.evidence.some(
    (i) => i.source === "observed-generation" && !i.weak,
  );
  const positive =
    report.capability === "CONFIRMED_THINKING" || report.capability === "OPTIONAL_THINKING";
  const status: ThinkingStatus = control.controllable
    ? "optional"
    : observed
      ? "observed"
      : positive
        ? "capable"
        : report.capability === "CONFIRMED_NON_THINKING"
          ? "none"
          : "unknown";
  // The control's own sentence already says why, in every case that needs one.
  // `observed` and `capable` cannot be controllable by definition, so there is
  // no case where it would contradict the status — including the
  // sent-but-unattested lane, which is the one a user most needs spelled out.
  // `none` and `unknown` get nothing: "there is no switch to offer" only
  // repeats the label above it.
  const controllabilityNote =
    status === "none" || status === "unknown" ? null : control.note;
  return {
    status,
    observed,
    controllable: control.controllable,
    control,
    capability: report.capability,
    decidedBy: report.decidedBy,
    controllabilityNote,
  };
}
