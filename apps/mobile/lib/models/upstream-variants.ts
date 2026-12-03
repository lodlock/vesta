// WHICH published model an installed artifact actually is, and what its
// publisher says about its reasoning channel.
//
// This module is PURE: a table of hand-verified facts plus exact-match
// resolution over provenance strings somebody else already read. It touches no
// file, no database and no model.
//
// ## Why this exists at all
//
// `thinking-capability.ts` reads the artifact's own chat template, which is the
// best evidence about what will be RENDERED. It is not evidence about which
// model variant the weights are. Those come apart in practice, and the case
// that found it is exact:
//
//   `unsloth/Qwen3-4B-Instruct-2507-GGUF` embeds a chat template that is the
//   ORIGINAL Qwen3 hybrid template with the `enable_thinking` branch deleted.
//   It therefore mentions `<think>`, `</think>` and `reasoning_content` — but
//   only to parse and re-render a PRIOR assistant turn's reasoning, and its
//   generation prompt ends at `'<|im_start|>assistant\n'` with no reasoning
//   channel opened and no switch to open one. Qwen's own
//   `Qwen/Qwen3-4B-Instruct-2507` template contains none of those strings at
//   all, and Qwen publishes `Qwen3-4B-Thinking-2507` as a separate model
//   precisely because this one does not think.
//
// A template that can REPRESENT a reasoning channel is not a model that is
// documented to use one. So the structural read now says "this template never
// opens a channel" (see `generationPromptOpensReasoning`) and this module
// supplies the other half: who the model is, from provenance the publisher
// wrote, matched exactly.
//
// ## The three rules this table lives by
//
//  1. **Exact variants, never families.** `qwen3-4b-instruct-2507` and
//     `qwen3-4b-thinking-2507` are two rows with opposite answers. Nothing here
//     matches "qwen3", "4b" or "2507", and a model not in the table gets no
//     statement rather than a guessed one.
//  2. **Every row was read from the publisher.** The `thinking` column of each
//     row below was established by reading that repo's own
//     `tokenizer_config.json` chat template (counted markers and switches) and
//     its model card, not from recollection. `source` says which.
//  3. **Absence means silence.** A repo with no row falls through to the
//     artifact's own template, which is better evidence anyway.

import type {
  ArtifactProvenance,
  ThinkingCapability,
  ThinkingEvidenceItem,
} from "./thinking-capability";

export interface UpstreamVariant {
  /** The publisher's exact model name, as they spell it. */
  name: string;
  /** The HuggingFace organisation that publishes it. */
  org: string;
  /** What the publisher says this variant's reasoning channel is. */
  thinking: Exclude<ThinkingCapability, "UNKNOWN">;
  /**
   * The chat-template variable the switch is published as, or null when the
   * variant has no switch. Stated here so a toggle is never offered for a
   * variant whose format has nothing to carry it.
   */
  switchName: string | null;
  /** One sentence, in the publisher's terms. */
  statement: string;
  /** Where rule 2 was satisfied. */
  source: string;
}

/**
 * Keyed by the canonical variant id: the publisher's model name, lowercased.
 *
 * The key is the string an artifact's provenance is matched against, so it is
 * deliberately the repo name and not a LODNARB id — `hfRepo`, a GGUF's
 * `general.basename`, a GenieX manager key and an AI Hub export name all spell
 * the same model this way once case and separators are normalised.
 */
export const UPSTREAM_VARIANTS: Readonly<Record<string, UpstreamVariant>> = {
  // ── The original Qwen3 releases: hybrid reasoning, one switch ────────────
  // All four carry the identical 4168-byte template whose generation prompt is
  // `<|im_start|>assistant\n` followed by `{%- if enable_thinking is defined
  // and enable_thinking is false %}{{- '<think>\n\n</think>\n\n' }}`: an EMPTY
  // closed block when reasoning is switched off, and nothing when it is on.
  "qwen3-0.6b": {
    name: "Qwen3-0.6B", org: "Qwen", thinking: "OPTIONAL_THINKING",
    switchName: "enable_thinking",
    statement: "Hybrid reasoning: thinking is on by default and suppressed by enable_thinking=false.",
    source: "https://huggingface.co/Qwen/Qwen3-0.6B/raw/main/tokenizer_config.json",
  },
  "qwen3-1.7b": {
    name: "Qwen3-1.7B", org: "Qwen", thinking: "OPTIONAL_THINKING",
    switchName: "enable_thinking",
    statement: "Hybrid reasoning: thinking is on by default and suppressed by enable_thinking=false.",
    source: "https://huggingface.co/Qwen/Qwen3-1.7B/raw/main/tokenizer_config.json",
  },
  "qwen3-4b": {
    name: "Qwen3-4B", org: "Qwen", thinking: "OPTIONAL_THINKING",
    switchName: "enable_thinking",
    statement: "Hybrid reasoning: thinking is on by default and suppressed by enable_thinking=false.",
    source: "https://huggingface.co/Qwen/Qwen3-4B/raw/main/tokenizer_config.json",
  },
  "qwen3-8b": {
    name: "Qwen3-8B", org: "Qwen", thinking: "OPTIONAL_THINKING",
    switchName: "enable_thinking",
    statement: "Hybrid reasoning: thinking is on by default and suppressed by enable_thinking=false.",
    source: "https://huggingface.co/Qwen/Qwen3-8B/raw/main/tokenizer_config.json",
  },

  // ── The 2507 split: two models, opposite answers, never one rule ─────────
  "qwen3-4b-instruct-2507": {
    name: "Qwen3-4B-Instruct-2507", org: "Qwen", thinking: "CONFIRMED_NON_THINKING",
    switchName: null,
    statement:
      "The non-thinking half of the 2507 split: it supports non-thinking mode only, " +
      "does not generate `<think></think>` blocks, and takes no enable_thinking switch. " +
      "Qwen publishes Qwen3-4B-Thinking-2507 as the separate thinking sibling.",
    // Its published template contains no `<think>`, no `</think>`, no
    // `reasoning_content` and no `enable_thinking` — verified by counting them
    // in the file below.
    source: "https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507/raw/main/tokenizer_config.json",
  },
  "qwen3-4b-thinking-2507": {
    name: "Qwen3-4B-Thinking-2507", org: "Qwen", thinking: "CONFIRMED_THINKING",
    switchName: null,
    statement:
      "The thinking-only half of the 2507 split: its chat template opens `<think>` in the " +
      "generation prompt itself and there is no switch to turn it off.",
    source: "https://huggingface.co/Qwen/Qwen3-4B-Thinking-2507/raw/main/tokenizer_config.json",
  },
};

/**
 * Repos LODNARB itself ships or installs, pinned to a variant by hand.
 *
 * A pin exists because a repacker's repo name is not always the model's name
 * (and because being explicit about the repos in LODNARB's own catalog costs
 * nothing). Everything else goes through the derivation below, which is
 * strict: a repo resolves only when a normalised candidate equals a variant id
 * exactly.
 */
export const REPO_VARIANT_PINS: Readonly<Record<string, string>> = {
  "unsloth/qwen3-1.7b-gguf": "qwen3-1.7b",
  "unsloth/qwen3-4b-instruct-2507-gguf": "qwen3-4b-instruct-2507",
  "qwen/qwen3-8b-gguf": "qwen3-8b",
};

/** Which kind of provenance identified a model. Ordered strongest-first. */
export type VariantRoute =
  | "repo-pin"
  | "artifact-metadata"
  | "hf-repo"
  | "runtime-model-name"
  | "artifact-name";

export const VARIANT_ROUTE_LABELS: Record<VariantRoute, string> = {
  "repo-pin": "the source repository, pinned in LODNARB's own catalog",
  "artifact-metadata": "the artifact's own metadata",
  "hf-repo": "the source repository name",
  "runtime-model-name": "the runtime model manager's own key for it",
  "artifact-name": "the artifact's published name",
};

/**
 * Lowercase, and make `_`, `.` and whitespace read as the `-` they stand in
 * for.
 *
 * Applied to the TABLE's own keys too, by `canonicalVariantId` below. That is
 * what makes `Qwen3-1.7B`, `qwen3_1_7b` and `Qwen3-1.7B-Q4_K_M.gguf` one
 * model: the dot in a parameter count is a separator like any other, and
 * normalising only the provenance side would have left `qwen3-1.7b` in the
 * table unable to match anything that had been through here.
 */
function normalize(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_.]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** A table key in the same spelling every provenance string is reduced to. */
export function canonicalVariantId(id: string): string {
  return normalize(id);
}

const ARTIFACT_SUFFIX = /-(?:gguf|ggml|mlx|awq|gptq|w4a16|w8a16|int4|int8|q\d.*)$/;

/**
 * Every spelling of one provenance string that could BE a variant id.
 *
 * Exact candidates only — nothing here searches inside a longer string. The
 * five shapes are the ones real provenance actually takes:
 * `unsloth/Qwen3-1.7B-GGUF`, `https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507`,
 * `ai-hub-models/Qwen3-4B-Instruct-2507`, `Qwen_Qwen3-4B-Instruct-2507-GGUF`
 * and `qwen3_4b_instruct_2507`.
 */
export function variantCandidates(value: string): string[] {
  const out: string[] = [];
  const push = (candidate: string) => {
    const n = normalize(candidate);
    // A string with no letter or digit in it names nothing. Keeping one would
    // only ever be a candidate that cannot match, and it makes a caller's
    // "resolved nothing" harder to read.
    if (!/[a-z0-9]/.test(n) || out.includes(n)) return;
    out.push(n);
  };
  const raw = value.trim();
  if (raw.length === 0) return out;
  // A URL or an `org/model` key: the model is the last path segment.
  const segments = raw.replace(/\/+$/, "").split("/");
  for (const base of [raw, segments[segments.length - 1]]) {
    push(base);
    push(base.replace(/\.(?:gguf|zip|json)$/i, ""));
    const normalized = normalize(base);
    push(normalized.replace(ARTIFACT_SUFFIX, ""));
    // `Qwen_Qwen3-4B-Instruct-2507-GGUF`: a repacker's `<org>_<model>`.
    const underscored = base.includes("_") ? base.slice(base.lastIndexOf("_") + 1) : null;
    if (underscored) {
      push(underscored);
      push(normalize(underscored).replace(ARTIFACT_SUFFIX, ""));
    }
  }
  return out;
}

/**
 * Tokens that turn a known family name into a DIFFERENT model.
 *
 * The danger the name route has to survive is an unknown variant of a known
 * family: `qwen3-4b` is in the table and is a delimited run inside
 * `Qwen3-4B-Instruct-2508` — a model that does not exist today and whose
 * reasoning channel this table could not possibly state. So a match whose very
 * next token is a variant qualifier, or a four-digit release code, is refused.
 *
 * What may follow a match is everything that describes the FILE rather than
 * the model: a quantization (`Q4_K_M`, `w4a16`), a runtime (`genie`), a
 * chipset (`snapdragon-8-elite-gen5`), an extension. Those are the real
 * suffixes on real artifacts, and they are why the rule names what must not
 * follow instead of whitelisting what may.
 */
const VARIANT_QUALIFIERS: readonly string[] = [
  "instruct", "thinking", "chat", "base", "it", "reasoner", "reasoning",
  "coder", "code", "math", "vl", "omni", "audio", "vision", "moe", "distill",
  "preview", "next", "plus", "turbo", "lite", "mini", "nano",
];

function qualifiedBeyond(rest: string): boolean {
  const next = rest.replace(/^-/, "").split("-")[0] ?? "";
  // A release code — `2507`, `2411`. The same family with a different date is
  // a different model, and Qwen's own 2507 split is the proof.
  if (/^\d{4}$/.test(next)) return true;
  return VARIANT_QUALIFIERS.includes(next);
}

/**
 * The variant ids that appear as a whole, delimited run inside a name.
 *
 * This is how an AI Hub export (`qwen3_4b_instruct_2507-genie-w4a16-…`) and a
 * quantized GGUF file name (`Qwen3-4B-Instruct-2507-Q4_K_M.gguf`) are
 * identified. It is NOT the file-name HEURISTIC that
 * `thinkingFromFileName` carries and that decides nothing: that one looks for
 * the WORD "thinking" and concludes a property; this one looks for the whole
 * exact name of a published model and concludes an identity, whose properties
 * are then read from the publisher.
 *
 * A match that is a substring of a longer match is subsumed, so
 * `qwen3-4b-instruct-2507-q4-k-m` identifies one model and not also `qwen3-4b`.
 * Two surviving matches are an ambiguity and resolve to NOTHING.
 */
export function variantIdsInName(value: string, ids: readonly string[]): string[] {
  const name = normalize(value);
  if (name.length === 0) return [];
  const hits = ids.filter((id) => {
    let from = 0;
    for (;;) {
      const at = name.indexOf(id, from);
      if (at === -1) return false;
      const before = at === 0 || name[at - 1] === "-";
      const afterIndex = at + id.length;
      const rest = name.slice(afterIndex);
      const after = rest.length === 0 || rest[0] === "-";
      if (before && after && !qualifiedBeyond(rest)) return true;
      from = at + 1;
    }
  });
  return hits.filter((id) => !hits.some((other) => other !== id && other.includes(id)));
}

/** The provenance fields an installed row carries itself. */
export interface VariantProvenanceInput {
  hfRepo?: string | null;
  hfFile?: string | null;
  filePath?: string | null;
  displayName?: string | null;
  runtimeModelName?: string | null;
}

export interface ResolvedVariant {
  id: string;
  variant: UpstreamVariant;
  route: VariantRoute;
  /** The provenance string this came from, verbatim. */
  evidence: string;
  /** The key it was read from, when it came from artifact metadata. */
  key: string | null;
}

/**
 * Which published variant this installed artifact is, or null.
 *
 * Routes are tried strongest-first and the FIRST that resolves wins, because a
 * later route cannot be more authoritative than an earlier one about the same
 * artifact. Within the artifact-metadata route, a disagreement between two
 * keys resolves to nothing rather than to the first one read.
 *
 * `provenance` is what the probe captured from the artifact's own metadata —
 * a GGUF's `general.*` keys, a bundle's `_name_or_path`. It is the strongest
 * route after an explicit pin because the publisher wrote it INTO the file.
 */
export function resolveUpstreamVariant(
  model: VariantProvenanceInput,
  provenance: ArtifactProvenance | null | undefined,
  table: Readonly<Record<string, UpstreamVariant>> = UPSTREAM_VARIANTS,
  pins: Readonly<Record<string, string>> = REPO_VARIANT_PINS,
): ResolvedVariant | null {
  // One normalized index over the table, so both routes below compare like
  // with like and the original key is still what a caller sees.
  const byCanonical = new Map<string, string>();
  for (const key of Object.keys(table)) byCanonical.set(canonicalVariantId(key), key);
  const ids = [...byCanonical.keys()];
  const hit = (canonical: string, route: VariantRoute, evidence: string, key: string | null) => {
    const id = byCanonical.get(canonical);
    return id ? { id, variant: table[id], route, evidence, key } : null;
  };

  // 1. An explicit pin for a repo LODNARB ships.
  if (model.hfRepo) {
    const pinned = pins[model.hfRepo.trim().toLowerCase()];
    if (pinned) {
      const resolved = hit(canonicalVariantId(pinned), "repo-pin", model.hfRepo, null);
      if (resolved) return resolved;
    }
  }

  // 2. The artifact's own metadata, as its publisher wrote it. Every claim is
  //    resolved and they must agree: `general.basename` and
  //    `general.base_model.0.repo_url` describing different models is exactly
  //    the case where picking one would be inventing an answer.
  const fromMetadata: ResolvedVariant[] = [];
  for (const claim of provenance?.claims ?? []) {
    for (const candidate of variantCandidates(claim.value)) {
      const resolved = hit(candidate, "artifact-metadata", claim.value, claim.key);
      if (resolved) {
        fromMetadata.push(resolved);
        break;
      }
    }
  }
  const metadataIds = [...new Set(fromMetadata.map((r) => r.id))];
  if (metadataIds.length === 1) return fromMetadata[0];
  if (metadataIds.length > 1) return null;

  // 3. The repository name, derived rather than pinned.
  if (model.hfRepo) {
    for (const candidate of variantCandidates(model.hfRepo)) {
      const resolved = hit(candidate, "hf-repo", model.hfRepo, null);
      if (resolved) return resolved;
    }
  }

  // 4. The runtime manager's own key — `ai-hub-models/Qwen3-4B-Instruct-2507`.
  if (model.runtimeModelName) {
    for (const candidate of variantCandidates(model.runtimeModelName)) {
      const resolved = hit(candidate, "runtime-model-name", model.runtimeModelName, null);
      if (resolved) return resolved;
    }
  }

  // 5. The artifact's published name, matched whole. Last, and never a
  //    partial: see `variantIdsInName`.
  // The artifact's OWN names first and a display label last: a path and a file
  // name are written by the exporter, while a display name is the one string
  // closest to being a human label for the row. For an imported AI Hub bundle
  // all three carry the export name, so the order only matters for a row whose
  // label has drifted from its artifact.
  for (const name of [model.hfFile, model.filePath, model.displayName]) {
    if (!name) continue;
    const found = variantIdsInName(name, ids);
    if (found.length === 1) {
      const resolved = hit(found[0], "artifact-name", name, null);
      if (resolved) return resolved;
    }
    // Two different variants in one name is an ambiguity, not a race.
    if (found.length > 1) return null;
  }
  return null;
}

/**
 * The publisher's statement as one evidence item, or null.
 *
 * `weak` is false: this is an identification of an exact published model
 * followed by that publisher's own claim about it. What it is NOT is evidence
 * about the bytes' rendering — which is why it sits BELOW a template that
 * actually opens a reasoning channel in `resolveThinkingCapability`, and above
 * a template that merely mentions one.
 */
export function upstreamVariantEvidence(
  model: VariantProvenanceInput,
  provenance: ArtifactProvenance | null | undefined,
  table: Readonly<Record<string, UpstreamVariant>> = UPSTREAM_VARIANTS,
  pins: Readonly<Record<string, string>> = REPO_VARIANT_PINS,
): ThinkingEvidenceItem | null {
  const resolved = resolveUpstreamVariant(model, provenance, table, pins);
  if (!resolved) return null;
  const { variant, route, evidence, key } = resolved;
  const via = `${VARIANT_ROUTE_LABELS[route]} (${key ? `${key} = ` : ""}\`${evidence}\`)`;
  return {
    source: "upstream-variant",
    capability: variant.thinking,
    detail:
      `Identified as ${variant.org}/${variant.name} from ${via}. ` +
      `${variant.statement} Published at ${variant.source}.`,
    weak: false,
    ...(variant.switchName ? { switchNames: [variant.switchName] } : {}),
  };
}
