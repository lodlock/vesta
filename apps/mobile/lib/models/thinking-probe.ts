// Reading the structural evidence a model carries about its own reasoning
// channel, WITHOUT running it.
//
// The impure half of `thinking-capability.ts`. Everything that decides is
// there; everything that touches a file or a native module is here.
//
// ## What "without running it" means per lane, exactly
//
//   llama_cpp / geniex_llama_cpp (GGUF)
//     `loadLlamaModelInfo(path)` → llama.cpp's `lm_gguf_init_from_file`, which
//     reads the header and the metadata KV section and allocates no tensor
//     data. No context, no weights in RAM, no generation. Every KV key comes
//     back verbatim as a string, so `tokenizer.chat_template` is simply there.
//     This is the same call `validateGguf` already makes on every import and
//     every completed download — it was already reading the answer and
//     throwing it away.
//
//   qualcomm_npu (QAIRT context bundle)
//     A bundle has no embedded template; its tokenizer sits beside the weights
//     as `tokenizer.json` plus `tokenizer_config.json`, and the HuggingFace
//     `chat_template` lives in the latter. `npu-bundle.ts` already treats that
//     file as the thing that makes the chat template work (its absence is a
//     named warning), so reading it here uses a file the bundle check already
//     reasons about. It is small JSON; the multi-GB shards are never touched.
//
// A lane that cannot answer returns a record with `probeError` set, which
// resolves to UNKNOWN. It never guesses from the file name — the file name is
// carried separately and marked weak forever.

import * as FileSystem from "expo-file-system/legacy";

import {
  THINKING_RECORD_VERSION,
  analyzeChatTemplate,
  ggufArtifactProvenance,
  jsonArtifactProvenance,
  mergeArtifactProvenance,
  thinkingFromGgufMetadata,
  thinkingScopeKey,
  type ArtifactProvenance,
  type ThinkingEvidenceItem,
  type ThinkingScopedModel,
  type ThinkingStructuralRecord,
} from "./thinking-capability";

/**
 * The two reads this module needs, injected so the pure decision can be tested
 * without a native module or a filesystem. Same shape as the snapshot
 * gatherer's `evidence` hook, for the same reason.
 */
export interface ThinkingProbeDeps {
  /** GGUF metadata KV, or a reason it could not be read. */
  ggufInfo(path: string): Promise<{ ok: boolean; info?: Record<string, unknown>; error?: string }>;
  /** A small text file's contents, or null when it is absent or too big. */
  readSmallText(uri: string): Promise<string | null>;
}

/** `tokenizer_config.json` is tens of KB at most; anything larger is not it. */
const MAX_TOKENIZER_CONFIG_BYTES = 4 * 1024 * 1024;

async function readSmallText(uri: string): Promise<string | null> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || (info.size ?? 0) > MAX_TOKENIZER_CONFIG_BYTES) return null;
    return await FileSystem.readAsStringAsync(uri);
  } catch {
    // An unreadable neighbour is not an error — it is simply no evidence here.
    return null;
  }
}

export function defaultThinkingProbeDeps(): ThinkingProbeDeps {
  return {
    async ggufInfo(path) {
      // Imported lazily so this module can be required in a test or on a
      // surface that never probes, without pulling in llama.rn.
      const { validateGguf }: typeof import("../llm/llm-engine") =
        require("../llm/llm-engine");
      return validateGguf(path);
    },
    readSmallText,
  };
}

/** The directory part of a `file://` URI or a bare path. */
export function parentDir(path: string): string | null {
  const cut = path.lastIndexOf("/");
  return cut > 0 ? path.slice(0, cut) : null;
}

/**
 * Where a bundle's `tokenizer_config.json` might be, narrowest guess first.
 *
 * `filePath` for a bundle points INSIDE the bundle directory (the model path
 * the GenieX manager resolved), and `tokenizerPath` points at the tokenizer
 * when it is kept apart from the weights. Both directories are tried because
 * the two are the same for every bundle seen so far and nothing guarantees it.
 */
export function tokenizerConfigCandidates(
  model: Pick<ThinkingScopedModel, "filePath" | "tokenizerPath">,
): string[] {
  const dirs = [model.tokenizerPath ? parentDir(model.tokenizerPath) : null, parentDir(model.filePath)];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(`${dir}/tokenizer_config.json`);
  }
  return out;
}

/**
 * The `chat_template` out of a `tokenizer_config.json`.
 *
 * HuggingFace writes it as a string, and newer exports sometimes write a list
 * of `{ name, template }` objects. Both are read; an unparseable file is no
 * evidence rather than an error.
 */
export function chatTemplateFromTokenizerConfig(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { chat_template?: unknown };
    const value = parsed?.chat_template;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      const joined = value
        .map((entry) =>
          entry && typeof entry === "object" && typeof (entry as { template?: unknown }).template === "string"
            ? (entry as { template: string }).template
            : null,
        )
        .filter((t): t is string => !!t)
        .join("\n");
      return joined.length > 0 ? joined : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The record for a GGUF whose metadata has ALREADY been read.
 *
 * Both install paths run `validateGguf` before they commit a file, and that
 * call returns the whole metadata KV section — it was reading the chat
 * template and discarding it. Passing the map here spends no second native
 * read, so a fresh install needs no probe at all.
 *
 * Null only when the model has no establishable artifact scope.
 */
export function thinkingRecordFromGgufInfo(
  model: ThinkingScopedModel,
  info: Record<string, unknown> | null | undefined,
): ThinkingStructuralRecord | null {
  const scopeKey = thinkingScopeKey(model);
  if (!scopeKey) return null;
  const item = thinkingFromGgufMetadata(info);
  return {
    v: THINKING_RECORD_VERSION,
    scopeKey,
    derivedAt: Date.now(),
    evidence: item ? [item] : [],
    // Captured even when a template WAS read: which published model this is
    // and what its template renders are two different facts, and the second
    // one being available is no reason to drop the first.
    provenance: ggufArtifactProvenance(info),
    probeError: item
      ? null
      : "This GGUF carries no `tokenizer.chat_template` in its metadata, so there is " +
        "nothing to read either way. (Absence of a template is not evidence of absence " +
        "of a reasoning mode.)",
  };
}

/**
 * Derive the pre-run record for one installed model.
 *
 * Returns null only when the model has no establishable scope — a row missing
 * a path or a size, which nothing should be deriving evidence for. Everything
 * else returns a record, including the ones that could read nothing: a record
 * with empty `evidence` and a `probeError` is how UNKNOWN is stored as a fact
 * about an attempt rather than as the absence of one.
 */
export async function deriveThinkingRecord(
  model: ThinkingScopedModel,
  deps: ThinkingProbeDeps = defaultThinkingProbeDeps(),
): Promise<ThinkingStructuralRecord | null> {
  const scopeKey = thinkingScopeKey(model);
  if (!scopeKey) return null;
  const base = { v: THINKING_RECORD_VERSION, scopeKey, derivedAt: Date.now() };

  if (model.artifact === "gguf") {
    const read = await deps.ggufInfo(model.filePath);
    if (!read.ok) {
      return {
        ...base, evidence: [], provenance: null,
        probeError: read.error ?? "The GGUF metadata could not be read.",
      };
    }
    const item = thinkingFromGgufMetadata(read.info);
    const provenance = ggufArtifactProvenance(read.info);
    return item
      ? { ...base, evidence: [item], provenance, probeError: null }
      : {
          ...base,
          evidence: [],
          provenance,
          probeError:
            "This GGUF carries no `tokenizer.chat_template` in its metadata, so there is " +
            "nothing to read either way. (Absence of a template is not evidence of absence " +
            "of a reasoning mode.)",
        };
  }

  // A QAIRT context bundle or a GenieX bundle: the template is a neighbouring
  // file, and `npu-bundle.ts` already warns when it is missing. The same
  // neighbours are the only place such a bundle states which model it is, so
  // both are read in one pass — and the identity read happens whether or not
  // a template turns up, because "no template here" is exactly the case the
  // identity exists to answer.
  const candidates = tokenizerConfigCandidates(model);
  let provenance: ArtifactProvenance | null = null;
  let template: ThinkingEvidenceItem | null = null;
  for (const uri of candidates) {
    const raw = await deps.readSmallText(uri);
    provenance = mergeArtifactProvenance(provenance, jsonArtifactProvenance(raw, "tokenizer_config.json"));
    const dir = parentDir(uri);
    if (dir) {
      provenance = mergeArtifactProvenance(
        provenance,
        jsonArtifactProvenance(await deps.readSmallText(`${dir}/config.json`), "config.json"),
      );
    }
    if (!template) {
      template = analyzeChatTemplate(
        chatTemplateFromTokenizerConfig(raw),
        "tokenizer-config",
        `\`chat_template\` in ${uri}`,
      );
    }
  }
  if (template) return { ...base, evidence: [template], provenance, probeError: null };
  return {
    ...base,
    evidence: [],
    provenance,
    probeError:
      candidates.length > 0
        ? `No readable \`chat_template\` in ${candidates.join(" or ")}. A QAIRT bundle embeds no ` +
          "template of its own, and its context length and prompt format come from the " +
          "graph metadata, which exposes nothing about a reasoning channel."
        : "This model's path does not resolve to a bundle directory to read a tokenizer config from.",
  };
}
