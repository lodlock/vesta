// Which published model an installed artifact is — exactly, or not at all.
//
// This is the half of the thinking fix that a chat template cannot answer, and
// the half with the most room to go wrong: an identity resolver that is a
// little too eager is a family rule in disguise, and a family rule is what
// made `Qwen3-4B-Instruct-2507` and `Qwen3-4B-Thinking-2507` interchangeable in
// the first place. So the cases below are mostly about what must NOT resolve.

import {
  REPO_VARIANT_PINS,
  UPSTREAM_VARIANTS,
  canonicalVariantId,
  resolveUpstreamVariant,
  upstreamVariantEvidence,
  variantCandidates,
  variantIdsInName,
} from "../upstream-variants";
import type { ArtifactProvenance } from "../thinking-capability";

const ids = Object.keys(UPSTREAM_VARIANTS).map(canonicalVariantId);

describe("the table itself", () => {
  it("states a source for every row, and never a family", () => {
    for (const [id, variant] of Object.entries(UPSTREAM_VARIANTS)) {
      expect(canonicalVariantId(variant.name)).toBe(canonicalVariantId(id));
      expect(variant.source).toMatch(/^https:\/\/huggingface\.co\//);
      expect(variant.statement.length).toBeGreaterThan(20);
      // A switch name only where the publisher has one, and it has to be the
      // variable a template would actually carry.
      if (variant.switchName) expect(variant.switchName).toBe("enable_thinking");
      if (variant.thinking === "OPTIONAL_THINKING") expect(variant.switchName).not.toBeNull();
      else expect(variant.switchName).toBeNull();
    }
  });

  it("keeps the 2507 siblings as two rows with opposite answers", () => {
    expect(UPSTREAM_VARIANTS["qwen3-4b-instruct-2507"].thinking).toBe("CONFIRMED_NON_THINKING");
    expect(UPSTREAM_VARIANTS["qwen3-4b-thinking-2507"].thinking).toBe("CONFIRMED_THINKING");
    // And the original hybrid 4B is a third, different answer again.
    expect(UPSTREAM_VARIANTS["qwen3-4b"].thinking).toBe("OPTIONAL_THINKING");
  });

  it("pins only repos that exist in the table", () => {
    for (const id of Object.values(REPO_VARIANT_PINS)) {
      expect(UPSTREAM_VARIANTS[id]).toBeDefined();
    }
  });
});

describe("candidate spellings", () => {
  it("reduces the five real provenance shapes to a variant id", () => {
    for (const [value, expected] of [
      ["unsloth/Qwen3-4B-Instruct-2507-GGUF", "qwen3-4b-instruct-2507"],
      ["https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507", "qwen3-4b-instruct-2507"],
      ["ai-hub-models/Qwen3-4B-Instruct-2507", "qwen3-4b-instruct-2507"],
      ["Qwen_Qwen3-4B-Instruct-2507-GGUF", "qwen3-4b-instruct-2507"],
      ["qwen3_4b_instruct_2507", "qwen3-4b-instruct-2507"],
      ["Qwen3 4B Instruct 2507", "qwen3-4b-instruct-2507"],
    ] as const) {
      expect(variantCandidates(value)).toContain(expected);
    }
  });

  it("treats a dot in a parameter count as the separator it is", () => {
    // `qwen3-1.7b` in the table and `Qwen3-1.7B` on a row have to meet
    // somewhere, and normalising only one side is how they failed to.
    expect(variantCandidates("Qwen/Qwen3-1.7B")).toContain(canonicalVariantId("qwen3-1.7b"));
    expect(canonicalVariantId("qwen3-1.7b")).toBe("qwen3-1-7b");
  });

  it("never invents a candidate from an empty or punctuation-only string", () => {
    expect(variantCandidates("")).toEqual([]);
    expect(variantCandidates("   ")).toEqual([]);
    expect(variantCandidates("///")).toEqual([]);
  });
});

describe("a name is matched whole, or not at all", () => {
  it("finds a variant inside a quantized file name", () => {
    expect(variantIdsInName("Qwen3-4B-Instruct-2507-Q4_K_M.gguf", ids))
      .toEqual([canonicalVariantId("qwen3-4b-instruct-2507")]);
    expect(variantIdsInName("qwen3_4b_instruct_2507-genie-w4a16-snapdragon_8_elite_gen5", ids))
      .toEqual([canonicalVariantId("qwen3-4b-instruct-2507")]);
  });

  it("subsumes a shorter match inside a longer one", () => {
    // `qwen3-4b` is also in the table and is also present. One model is named
    // here, and the longer name is which one.
    expect(variantIdsInName("Qwen3-4B-Instruct-2507-Q4_K_M.gguf", ids)).toHaveLength(1);
  });

  it("resolves nothing when two different variants are named", () => {
    const both = variantIdsInName("qwen3-4b-instruct-2507-vs-qwen3-4b-thinking-2507", ids);
    expect(both.length).toBeGreaterThan(1);
    expect(resolveUpstreamVariant({ hfFile: "qwen3-4b-instruct-2507-vs-qwen3-4b-thinking-2507.gguf" }, null))
      .toBeNull();
  });

  it("does not match a prefix, a suffix or a partial", () => {
    expect(variantIdsInName("myqwen3-4b-instruct-2507x", ids)).toEqual([]);
    expect(variantIdsInName("qwen3-4b-instruct-2507b", ids)).toEqual([]);
    // "2507" alone, "4b" alone and "qwen3" alone identify nothing.
    for (const name of ["something-2507.gguf", "a-4b-model.gguf", "qwen3-finetune.gguf"]) {
      expect(variantIdsInName(name, ids)).toEqual([]);
    }
  });
});

describe("routes, strongest first", () => {
  const claims = (...pairs: [string, string][]): ArtifactProvenance =>
    ({ claims: pairs.map(([key, value]) => ({ key, value })) });

  it("uses a pinned repo before anything else", () => {
    const resolved = resolveUpstreamVariant(
      { hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF", hfFile: "Qwen3-4B-Thinking-2507.gguf" },
      null,
    )!;
    expect(resolved.id).toBe("qwen3-4b-instruct-2507");
    expect(resolved.route).toBe("repo-pin");
  });

  it("uses the artifact's own metadata before a repo it is not pinned for", () => {
    const resolved = resolveUpstreamVariant(
      { hfRepo: "somebody/random-repack" },
      claims(["general.basename", "Qwen3-4B-Instruct-2507"]),
    )!;
    expect(resolved.route).toBe("artifact-metadata");
    expect(resolved.key).toBe("general.basename");
  });

  it("resolves NOTHING when two metadata keys name different models", () => {
    // A finetune can legitimately carry its base's keys; two DIFFERENT models
    // in one artifact is a disagreement, and picking the first read would be
    // inventing the answer.
    expect(resolveUpstreamVariant({}, claims(
      ["general.basename", "Qwen3-4B-Thinking-2507"],
      ["general.base_model.0.repo_url", "https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507"],
    ))).toBeNull();
  });

  it("agrees with itself across several keys naming one model", () => {
    const resolved = resolveUpstreamVariant({}, claims(
      ["general.basename", "Qwen3-4B-Instruct-2507"],
      ["general.base_model.0.name", "Qwen3 4B Instruct 2507"],
      ["general.base_model.0.repo_url", "https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507"],
    ))!;
    expect(resolved.id).toBe("qwen3-4b-instruct-2507");
  });

  it("uses the runtime manager's key for a bundle with nothing else", () => {
    const resolved = resolveUpstreamVariant(
      { runtimeModelName: "ai-hub-models/Qwen3-4B-Instruct-2507", displayName: "Qwen3 4B Instruct (2507)" },
      null,
    )!;
    expect(resolved.route).toBe("runtime-model-name");
    expect(resolved.id).toBe("qwen3-4b-instruct-2507");
  });

  it("falls to the published name last, and says so", () => {
    const resolved = resolveUpstreamVariant(
      { displayName: "qwen3_4b_instruct_2507-genie-w4a16-snapdragon_8_elite_gen5" },
      null,
    )!;
    expect(resolved.route).toBe("artifact-name");
  });

  it("resolves nothing for a model nobody has stated anything about", () => {
    expect(resolveUpstreamVariant({ hfRepo: "mistralai/Mistral-7B-Instruct-v0.3" }, null)).toBeNull();
    expect(resolveUpstreamVariant({}, null)).toBeNull();
    expect(resolveUpstreamVariant({ hfRepo: null, hfFile: null, displayName: null }, null)).toBeNull();
  });
});

describe("the evidence item it produces", () => {
  it("is not weak, names the model, the route and the publisher's page", () => {
    const item = upstreamVariantEvidence({ hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF" }, null)!;
    expect(item.source).toBe("upstream-variant");
    expect(item.capability).toBe("CONFIRMED_NON_THINKING");
    expect(item.weak).toBe(false);
    expect(item.detail).toContain("Qwen/Qwen3-4B-Instruct-2507");
    expect(item.detail).toContain("pinned in LODNARB's own catalog");
    expect(item.detail).toContain("https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507");
    expect(item.switchNames).toBeUndefined();
  });

  it("carries the switch name for a variant that has one", () => {
    const item = upstreamVariantEvidence({ hfRepo: "unsloth/Qwen3-1.7B-GGUF" }, null)!;
    expect(item.capability).toBe("OPTIONAL_THINKING");
    expect(item.switchNames).toEqual(["enable_thinking"]);
  });

  it("is null when nothing resolved", () => {
    expect(upstreamVariantEvidence({ hfRepo: "unknown/model" }, null)).toBeNull();
  });

  it("reads from an injected table, so a test is never pinned to the shipped one", () => {
    const item = upstreamVariantEvidence(
      { hfRepo: "someone/Fictional-Model-9" }, null,
      { "fictional-model-9": { name: "Fictional-Model-9", org: "Someone",
        thinking: "CONFIRMED_THINKING", switchName: null,
        statement: "Reasons unconditionally, for the purposes of this test.",
        source: "https://huggingface.co/Someone/Fictional-Model-9" } },
      {},
    )!;
    expect(item.capability).toBe("CONFIRMED_THINKING");
  });
});
