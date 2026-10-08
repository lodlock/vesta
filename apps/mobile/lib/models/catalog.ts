// Curated starter catalog — the offline-browsable "Recommended" list.
//
// Each entry's exact downloadable file is resolved LIVE against the HuggingFace
// repo tree at download time (see hf-client.listGgufFiles), so `preferredFile`
// is only a hint: if a repo renames/re-quantizes its files, the user still
// picks from the live `.gguf` list and nothing 404s silently.
//
// Sizes are approximate (the live tree gives the authoritative byte size used
// for the free-space preflight). Keep this list small and high-signal — it is
// just a typed constant and is trivial to extend.

import type { ThinkingCapability } from "./thinking-capability";
import type { CatalogModel } from "./types";

const APACHE = "https://www.apache.org/licenses/LICENSE-2.0";

export const CATALOG: CatalogModel[] = [
  {
    id: "qwen3-1.7b-q4",
    displayName: "Qwen3 1.7B",
    description:
      "Smallest and fastest. Good for low-RAM phones; weaker at complex tool calls.",
    hfRepo: "unsloth/Qwen3-1.7B-GGUF",
    preferredFile: "Qwen3-1.7B-Q4_K_M.gguf",
    quant: "Q4_K_M",
    sizeBytesApprox: 1_110_000_000,
    minRamMb: 3072,
    paramsB: 1.7,
    contextSize: 4096,
    role: "primary",
    recommendedFor: "phone",
    supportsTools: true,
    license: "Apache-2.0",
    licenseUrl: APACHE,
  },
  {
    id: "qwen3-4b-instruct-2507",
    displayName: "Qwen3 4B Instruct (2507)",
    description:
      "Recommended. Fast non-thinking model — strong chat and clean tool calls without the reasoning delay. Best all-round pick for modern phones.",
    hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF",
    preferredFile: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    quant: "Q4_K_M",
    sizeBytesApprox: 2_500_000_000,
    minRamMb: 4096,
    paramsB: 4,
    contextSize: 4096,
    role: "primary",
    recommendedFor: "phone",
    supportsTools: true,
    license: "Apache-2.0",
    licenseUrl: APACHE,
  },
  {
    id: "qwen3-8b-q4",
    displayName: "Qwen3 8B",
    description:
      "Highest quality. For flagship phones with 12 GB+ RAM (e.g. Pixel 10 Pro). Slower per token.",
    hfRepo: "Qwen/Qwen3-8B-GGUF",
    preferredFile: "Qwen3-8B-Q4_K_M.gguf",
    quant: "Q4_K_M",
    sizeBytesApprox: 5_030_000_000,
    minRamMb: 8192,
    paramsB: 8,
    contextSize: 4096,
    role: "primary",
    recommendedFor: "tablet",
    supportsTools: true,
    license: "Apache-2.0",
    licenseUrl: APACHE,
  },
  {
    id: "nomic-embed-v1.5-q4",
    displayName: "Nomic Embed v1.5",
    description:
      "Embedding model for on-device document search (RAG). Tiny — pair it with a chat model.",
    hfRepo: "nomic-ai/nomic-embed-text-v1.5-GGUF",
    preferredFile: "nomic-embed-text-v1.5.Q4_K_M.gguf",
    quant: "Q4_K_M",
    sizeBytesApprox: 90_000_000,
    minRamMb: 1024,
    paramsB: 0.1,
    contextSize: 2048,
    role: "embedding",
    recommendedFor: "any",
    supportsTools: false,
    license: "Apache-2.0",
    licenseUrl: APACHE,
  },
];

export function getCatalogModel(id: string): CatalogModel | undefined {
  return CATALOG.find((m) => m.id === id);
}

/**
 * What Vesta itself knows about the reasoning channel of the repos it ships.
 *
 * Keyed by `hfRepo`, LOWERCASED, because that is what an installed row records
 * and what `curatedThinking()` looks up. A repo is one model; `preferredFile`
 * only says which quantization, so the key is deliberately not the file.
 *
 * This is authoritative where it exists and absent everywhere else. It is NOT
 * a family rule: `unsloth/Qwen3-1.7B-GGUF` and
 * `unsloth/Qwen3-4B-Instruct-2507-GGUF` are both "Qwen3" and have opposite
 * answers, which is exactly why this is a per-repo table and not a name match.
 * A Qwen3 repo Vesta does not ship gets no entry and is read from its own
 * embedded chat template instead — better evidence, since it describes the
 * file on disk.
 *
 * It never decides against the artifact's own template: see the precedence in
 * `resolveThinkingCapability`.
 */
export const CURATED_THINKING: Readonly<
  Record<string, { capability: Exclude<ThinkingCapability, "UNKNOWN">; detail: string }>
> = {
  "unsloth/qwen3-1.7b-gguf": {
    capability: "OPTIONAL_THINKING",
    detail:
      "Qwen3 1.7B is a hybrid-reasoning release: its chat template carries an " +
      "`enable_thinking` switch, which is the option Vesta's own `enableThinking` drives.",
  },
  "unsloth/qwen3-4b-instruct-2507-gguf": {
    capability: "CONFIRMED_NON_THINKING",
    detail:
      "Qwen3 4B Instruct 2507 is the non-thinking half of the 2507 split — Qwen " +
      "publishes Qwen3-4B-Thinking-2507 as a separate model. This repo has no " +
      "reasoning mode to enable.",
  },
  "qwen/qwen3-8b-gguf": {
    capability: "OPTIONAL_THINKING",
    detail:
      "Qwen3 8B is a hybrid-reasoning release with an `enable_thinking` switch in " +
      "its chat template.",
  },
};
