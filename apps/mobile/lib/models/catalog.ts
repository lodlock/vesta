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
    // G22-M2. The same model as the entry above, in the quantization the
    // Hexagon (HTP) kernels support: the file Qualcomm names for GenieX
    // llama.cpp. Its own card, its own file, its own row; it never adopts the
    // Q4_K_M download and the Q4_K_M card never adopts it (catalog-identity.ts).
    id: "qwen3-4b-instruct-2507-q4_0",
    displayName: "Qwen3 4B Instruct (2507) Q4_0",
    description:
      "The same model in Q4_0, the quantization Qualcomm's Hexagon (HTP) kernels support. Choose it to run on the NPU or HTP + CPU hybrid with GenieX (experimental). A separate file from the Q4_K_M entry.",
    hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF",
    preferredFile: "Qwen3-4B-Instruct-2507-Q4_0.gguf",
    quant: "Q4_0",
    strictFile: true,
    // The live tree listed 2,375,773,280 bytes on 2026-12-10; the download
    // uses the size and SHA-256 the tree lists at that moment, never this.
    sizeBytesApprox: 2_380_000_000,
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

// What LODNARB knows about a model's reasoning channel is NOT here any more.
//
// It used to be `CURATED_THINKING`, keyed by `hfRepo`. That shape could not
// answer the two questions that matter: a QAIRT bundle has no `hfRepo` at all,
// and a repo name is not a model name once a repacker is involved. It now
// lives in `upstream-variants.ts`, keyed by the exact published variant and
// resolved from whatever provenance an installed row actually has — the repo,
// the GGUF's own `general.*` metadata, the runtime manager's key, or the
// artifact's published name. The repos this catalog ships are pinned there by
// name (`REPO_VARIANT_PINS`).
