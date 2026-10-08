// What a model's thinking capability is allowed to be concluded from.
//
// The cases here are the ones that cost something to get wrong: a file name
// becoming a confirmation, an empty suppression block becoming an observation,
// and an observation about bytes that are gone surviving onto whatever replaced
// them.

import {
  BADGED_CAPABILITIES,
  analyzeChatTemplate,
  chatTemplateSignals,
  curatedThinking,
  describeThinkingCapability,
  observedThinkingBlock,
  parseThinkingObservation,
  parseThinkingRecord,
  resolveThinkingCapability,
  serializeThinkingRecord,
  thinkingBadgeLabel,
  thinkingCapabilityFor,
  thinkingFromFileName,
  thinkingFromGgufMetadata,
  thinkingScopeKey,
  THINKING_RECORD_VERSION,
  type ThinkingEvidenceItem,
  type ThinkingObservation,
  type ThinkingStructuralRecord,
} from "../thinking-capability";
import {
  chatTemplateFromTokenizerConfig,
  deriveThinkingRecord,
  thinkingRecordFromGgufInfo,
  tokenizerConfigCandidates,
} from "../thinking-probe";
import { CURATED_THINKING } from "../catalog";
import type { InstalledModel } from "../types";

// ── Fixtures: the shapes real templates actually have ───────────────────────

/** DeepSeek-R1-distill style: the reasoning block is opened unconditionally. */
const ALWAYS_THINKING = `
{%- for message in messages %}{{ message['content'] }}{%- endfor %}
{%- if add_generation_prompt %}{{ '<|Assistant|><think>\\n' }}{%- endif %}
`;

/** Qwen3 hybrid style: a marker AND the switch that suppresses it. */
const OPTIONAL_TEMPLATE = `
{%- for message in messages %}{{ message['content'] }}{%- endfor %}
{%- if add_generation_prompt %}
  {%- if enable_thinking is defined and enable_thinking is false %}
    {{- '<think>\\n\\n</think>\\n\\n' }}
  {%- endif %}
{%- endif %}
`;

/** Qwen3-4B-Instruct-2507 style: no reasoning construct anywhere. */
const PLAIN_TEMPLATE = `
{%- for message in messages %}
  {{- '<|im_start|>' + message.role + '\\n' + message.content + '<|im_end|>\\n' }}
{%- endfor %}
{%- if add_generation_prompt %}{{- '<|im_start|>assistant\\n' }}{%- endif %}
`;

function model(over: Partial<InstalledModel> = {}): InstalledModel {
  return {
    id: "m1", displayName: "Qwen3 1.7B", hfRepo: "unsloth/Qwen3-1.7B-GGUF",
    hfFile: "Qwen3-1.7B-Q4_K_M.gguf",
    filePath: "file:///models/Qwen3-1.7B-Q4_K_M.gguf", quant: "Q4_K_M",
    sizeBytes: 1_110_000_000, minRamMb: 3072, chatTemplate: null, contextSize: 4096,
    role: "primary", state: "ready", resumeToken: null, sha256: "a".repeat(64),
    trust: "verified_upstream", backend: "llama_cpp", artifact: "gguf", targetSoc: null,
    runtimeVersion: null, runtimeModelName: null, tokenizerPath: null, bundleFiles: [],
    chipsetOverride: false, thinking: null, isActive: false, createdAt: 1, ...over,
  };
}

function record(m: InstalledModel, evidence: ThinkingEvidenceItem[]): ThinkingStructuralRecord {
  return {
    v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(m)!, derivedAt: 10,
    evidence, probeError: null,
  };
}

function observation(m: InstalledModel, over: Partial<ThinkingObservation> = {}): ThinkingObservation {
  return {
    scopeKey: thinkingScopeKey(m)!, modelId: m.id, installationKey: "install-1",
    backend: "llama_cpp", backendLabel: "llama.cpp", computeLabel: "CPU",
    observedAt: 1_790_000_000_000, marker: "<think>", thinkingChars: 412, ...over,
  };
}

const ggufItem = (template: string) =>
  thinkingFromGgufMetadata({ "tokenizer.chat_template": template })!;

// ── Chat templates ──────────────────────────────────────────────────────────

describe("chat template analysis", () => {
  it("reads an unconditional reasoning channel as confirmed thinking", () => {
    const item = analyzeChatTemplate(ALWAYS_THINKING, "gguf-chat-template", "the template")!;
    expect(item.capability).toBe("CONFIRMED_THINKING");
    expect(item.weak).toBe(false);
    expect(item.detail).toContain("<think>");
  });

  it("reads an enable_thinking switch as OPTIONAL even though a marker is there too", () => {
    const signals = chatTemplateSignals(OPTIONAL_TEMPLATE);
    expect(signals.switches).toEqual(["enable_thinking"]);
    expect(signals.markers).toContain("<think>");
    // The switch outranks the marker: reporting Qwen3's hybrid template as
    // always-on would make Vesta's own `enableThinking: false` look like it was
    // fighting the model.
    expect(analyzeChatTemplate(OPTIONAL_TEMPLATE, "gguf-chat-template", "t")!.capability)
      .toBe("OPTIONAL_THINKING");
  });

  it("reads a template with no reasoning construct as confirmed non-thinking, with the limit stated", () => {
    const item = analyzeChatTemplate(PLAIN_TEMPLATE, "gguf-chat-template", "the template")!;
    expect(item.capability).toBe("CONFIRMED_NON_THINKING");
    expect(item.detail).toContain("not a promise that the weights never emit reasoning prose");
  });

  it("treats an absent or blank template as nothing to read, not as non-thinking", () => {
    expect(analyzeChatTemplate(null, "gguf-chat-template", "t")).toBeNull();
    expect(analyzeChatTemplate("   \n ", "gguf-chat-template", "t")).toBeNull();
  });

  it("does not turn the word 'thinking' in template prose into a switch", () => {
    const prose = `{{ 'Explain your thinking in the answer.' }}${PLAIN_TEMPLATE}`;
    expect(chatTemplateSignals(prose).switches).toEqual([]);
    expect(analyzeChatTemplate(prose, "gguf-chat-template", "t")!.capability)
      .toBe("CONFIRMED_NON_THINKING");
  });

  it("counts a longer switch name once, not also as the bare word", () => {
    expect(chatTemplateSignals("{% if thinking_budget %}x{% endif %}").switches)
      .toEqual(["thinking_budget"]);
  });

  it("recognises reasoning_content and a harmony analysis channel as constructs", () => {
    for (const construct of ["reasoning_content", "<|channel|>analysis"]) {
      expect(chatTemplateSignals(`{{ ${construct} }}`).markers).toContain(construct);
    }
  });
});

// ── GGUF metadata ───────────────────────────────────────────────────────────

describe("GGUF metadata", () => {
  it("reads tokenizer.chat_template out of the KV map", () => {
    expect(ggufItem(OPTIONAL_TEMPLATE).capability).toBe("OPTIONAL_THINKING");
    expect(ggufItem(OPTIONAL_TEMPLATE).detail).toContain("tokenizer.chat_template");
  });

  it("takes the strongest answer across named template variants", () => {
    // A model that reasons under its tool-use template reasons.
    const item = thinkingFromGgufMetadata({
      "tokenizer.chat_template": PLAIN_TEMPLATE,
      "tokenizer.chat_template.tool_use": ALWAYS_THINKING,
    })!;
    expect(item.capability).toBe("CONFIRMED_THINKING");
    expect(item.detail).toContain("tool_use");
  });

  it("is null when the GGUF embeds no template at all", () => {
    expect(thinkingFromGgufMetadata({ "general.architecture": "qwen3" })).toBeNull();
    expect(thinkingFromGgufMetadata(null)).toBeNull();
  });
});

// ── The file name, which decides nothing ────────────────────────────────────

describe("file name", () => {
  it("is recorded as weak and never sets a capability", () => {
    const hint = thinkingFromFileName("Qwen3-4B-Thinking-2507-Q4_K_M.gguf")!;
    expect(hint.weak).toBe(true);
    expect(resolveThinkingCapability([hint], null).capability).toBe("UNKNOWN");
    expect(resolveThinkingCapability([hint], null).decidedBy).toBeNull();
    // Still visible, so the hint is not silently thrown away.
    expect(describeThinkingCapability(resolveThinkingCapability([hint], null)))
      .toContain("only a weak signal");
  });

  it("matches on a word boundary, so an unrelated word is not a hint", () => {
    expect(thinkingFromFileName("model-rethinking-v2.gguf")).toBeNull();
    expect(thinkingFromFileName("Qwen3-8B-Q4_K_M.gguf")).toBeNull();
  });

  it("never outranks the artifact's own template", () => {
    const m = model({ hfRepo: null, hfFile: "Something-Thinking.gguf" });
    const report = thinkingCapabilityFor(
      m, record(m, [ggufItem(PLAIN_TEMPLATE)]), null, {},
    );
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.decidedBy!.source).toBe("gguf-chat-template");
  });
});

// ── Runtime observation ─────────────────────────────────────────────────────

describe("observed thinking block", () => {
  it("accepts a matched pair with real content", () => {
    expect(observedThinkingBlock("<think>The user wants an alarm.</think>Done."))
      .toEqual({ marker: "<think>", chars: 24 });
  });

  it("rejects the EMPTY block a suppressed Qwen3 template emits", () => {
    // `enable_thinking: false` renders a literal `<think>\n\n</think>`. Reading
    // that as an observation would make the strongest evidence out of the one
    // case that proves reasoning was turned off.
    expect(observedThinkingBlock("<think>\n\n</think>\n\nSet for 07:00.")).toBeNull();
  });

  it("rejects an orphan closing tag", () => {
    // The open was never seen; that is a stream boundary, not an observation.
    expect(observedThinkingBlock("…and so</think>Here you go.")).toBeNull();
  });

  it("rejects chain-of-thought prose with no marker", () => {
    expect(observedThinkingBlock("First I need the time, then the date, so: 07:00.")).toBeNull();
    expect(observedThinkingBlock("")).toBeNull();
    expect(observedThinkingBlock(null)).toBeNull();
  });

  it("recognises a non-angle-bracket marker pair", () => {
    expect(observedThinkingBlock("[THINK]weighing it up[/THINK]answer")!.marker).toBe("[THINK]");
  });

  it("refuses to parse a row with no measured size", () => {
    const m = model();
    expect(parseThinkingObservation(observation(m, { thinkingChars: 0 }))).toBeNull();
    expect(parseThinkingObservation(observation(m, { marker: "" }))).toBeNull();
    expect(parseThinkingObservation(observation(m))).not.toBeNull();
  });
});

// ── Precedence ──────────────────────────────────────────────────────────────

describe("precedence", () => {
  it("lets an observation overturn a structural NEGATIVE and records the conflict", () => {
    // A negative is an inference from absence; an observation is a thing that
    // happened. The disagreement is surfaced, not dropped.
    const m = model();
    const report = thinkingCapabilityFor(
      m, record(m, [ggufItem(PLAIN_TEMPLATE)]), observation(m), {},
    );
    expect(report.capability).toBe("CONFIRMED_THINKING");
    expect(report.decidedBy!.source).toBe("observed-generation");
    expect(report.conflict).toContain("CONFIRMED_NON_THINKING");
  });

  it("does not let an observation downgrade OPTIONAL to always-on", () => {
    const m = model();
    const report = thinkingCapabilityFor(
      m, record(m, [ggufItem(OPTIONAL_TEMPLATE)]), observation(m), {},
    );
    expect(report.capability).toBe("OPTIONAL_THINKING");
    expect(report.decidedBy!.source).toBe("gguf-chat-template");
    // The observation is still listed: seeing reasoning on a switchable model
    // is exactly what OPTIONAL predicts.
    expect(report.evidence.map((e) => e.source)).toContain("observed-generation");
  });

  it("lets the artifact's own template outrank a curated claim about the repo", () => {
    const m = model({ hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF" });
    const report = thinkingCapabilityFor(
      m, record(m, [ggufItem(ALWAYS_THINKING)]), null, CURATED_THINKING,
    );
    expect(report.capability).toBe("CONFIRMED_THINKING");
    expect(report.conflict).toContain("curated");
  });

  it("falls back to curated metadata when nothing structural could be read", () => {
    const m = model({ hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF" });
    const report = thinkingCapabilityFor(m, null, null, CURATED_THINKING);
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.decidedBy!.source).toBe("curated-metadata");
  });

  it("is UNKNOWN when nothing readable said either way", () => {
    const m = model({ hfRepo: null, hfFile: "model.gguf" });
    const report = thinkingCapabilityFor(m, null, null, {});
    expect(report.capability).toBe("UNKNOWN");
    expect(report.evidence).toEqual([]);
    expect(describeThinkingCapability(report)).toContain("no chat template or recorded observation");
  });

  it("keeps a probe error, so UNKNOWN says why", () => {
    const m = model();
    const report = thinkingCapabilityFor(
      m,
      { v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(m)!, derivedAt: 1,
        evidence: [], probeError: "Not a valid GGUF file." },
      null, {},
    );
    expect(report.capability).toBe("UNKNOWN");
    expect(describeThinkingCapability(report)).toContain("Not a valid GGUF file.");
  });
});

describe("curated metadata", () => {
  it("is per repo and never a family rule", () => {
    // Both are "Qwen3" and the answers are opposite. A name match would get one
    // of them wrong whichever way it leaned.
    expect(curatedThinking("unsloth/Qwen3-1.7B-GGUF", CURATED_THINKING)!.capability)
      .toBe("OPTIONAL_THINKING");
    expect(curatedThinking("unsloth/Qwen3-4B-Instruct-2507-GGUF", CURATED_THINKING)!.capability)
      .toBe("CONFIRMED_NON_THINKING");
    // A Qwen3 repo Vesta does not ship gets nothing, and reads its own template.
    expect(curatedThinking("Qwen/Qwen3-1.7B-GGUF", CURATED_THINKING)).toBeNull();
    expect(curatedThinking(null, CURATED_THINKING)).toBeNull();
  });

  it("says nothing about the embedding model, which has no chat format", () => {
    expect(curatedThinking("nomic-ai/nomic-embed-text-v1.5-GGUF", CURATED_THINKING)).toBeNull();
  });
});

// ── Scope: no inheritance across a replacement ──────────────────────────────

describe("artifact scope", () => {
  it("is unchanged by a rename, a trust change or a re-verification", () => {
    const base = model();
    const scope = thinkingScopeKey(base);
    for (const over of [{ displayName: "My model" }, { trust: "unverified" as const },
      { isActive: true }, { createdAt: 999 }] as Partial<InstalledModel>[]) {
      expect(thinkingScopeKey(model(over))).toBe(scope);
    }
  });

  it("changes when the bytes do", () => {
    const scope = thinkingScopeKey(model());
    expect(thinkingScopeKey(model({ sizeBytes: 2_000_000_000 }))).not.toBe(scope);
    expect(thinkingScopeKey(model({ sha256: "b".repeat(64) }))).not.toBe(scope);
    expect(thinkingScopeKey(model({ filePath: "file:///models/other.gguf" }))).not.toBe(scope);
    expect(thinkingScopeKey(model({ artifact: "qairt_context" }))).not.toBe(scope);
  });

  it("is null for a row with no established path or size", () => {
    expect(thinkingScopeKey({ backend: "llama_cpp", artifact: "gguf" })).toBeNull();
  });

  it("does not let a replacement inherit the previous artifact's observation", () => {
    const before = model();
    const seen = observation(before);
    // Same registry row id, new bytes: a re-download or a replaced local file.
    const after = model({ sizeBytes: 2_000_000_000, sha256: "b".repeat(64) });
    const report = thinkingCapabilityFor(after, record(before, [ggufItem(ALWAYS_THINKING)]), seen, {});
    expect(report.capability).toBe("UNKNOWN");
    expect(report.evidence).toEqual([]);
  });

  it("does not let one installation's observation reach another", () => {
    const a = model();
    const b = model({ id: "m2", filePath: "file:///models/other.gguf" });
    const report = thinkingCapabilityFor(b, record(b, [ggufItem(PLAIN_TEMPLATE)]), observation(a), {});
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.evidence.map((e) => e.source)).not.toContain("observed-generation");
  });

  it("does inherit across a byte-identical re-download, which is the same template", () => {
    const m = model();
    const report = thinkingCapabilityFor(m, record(m, [ggufItem(OPTIONAL_TEMPLATE)]), observation(m), {});
    expect(report.capability).toBe("OPTIONAL_THINKING");
  });
});

// ── The persisted record ────────────────────────────────────────────────────

describe("persisted record", () => {
  it("round-trips", () => {
    const m = model();
    const original = record(m, [ggufItem(OPTIONAL_TEMPLATE)]);
    expect(parseThinkingRecord(serializeThinkingRecord(original))).toEqual(original);
  });

  it("reads a malformed, foreign-version or empty value as no record", () => {
    expect(parseThinkingRecord(null)).toBeNull();
    expect(parseThinkingRecord("{not json")).toBeNull();
    expect(parseThinkingRecord(JSON.stringify({ v: 99, scopeKey: "x", derivedAt: 1, evidence: [] })))
      .toBeNull();
    expect(parseThinkingRecord(JSON.stringify({ v: THINKING_RECORD_VERSION, derivedAt: 1, evidence: [] })))
      .toBeNull();
  });

  it("refuses to carry an observation, which belongs in its own table", () => {
    const m = model();
    const smuggled = JSON.stringify({
      v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(m), derivedAt: 1,
      evidence: [{ source: "observed-generation", capability: "CONFIRMED_THINKING",
        detail: "x", weak: false }],
      probeError: null,
    });
    expect(parseThinkingRecord(smuggled)!.evidence).toEqual([]);
  });
});

// ── The install paths agree ─────────────────────────────────────────────────

describe("install paths", () => {
  const info = { "tokenizer.chat_template": OPTIONAL_TEMPLATE };

  it("gives the same answer for a download, a local import and a GenieX GGUF", async () => {
    const rows = [
      model({ id: "dl", hfRepo: "unsloth/Qwen3-1.7B-GGUF", backend: "llama_cpp" }),
      model({ id: "local", hfRepo: null, hfFile: "Qwen3-1.7B-Q4_K_M.gguf",
        trust: "user_supplied_baseline" }),
      model({ id: "geniex", backend: "geniex_llama_cpp",
        runtimeModelName: "local/qwen3-1-7b" }),
    ];
    // Both the "metadata already in hand" path and the probe path.
    const direct = rows.map((m) => thinkingRecordFromGgufInfo(m, info)!);
    const probed = await Promise.all(rows.map((m) => deriveThinkingRecord(m, {
      ggufInfo: async () => ({ ok: true, info }),
      readSmallText: async () => null,
    })));
    for (let i = 0; i < rows.length; i++) {
      expect(direct[i].evidence).toEqual(probed[i]!.evidence);
      expect(direct[i].scopeKey).toBe(probed[i]!.scopeKey);
      expect(thinkingCapabilityFor(rows[i], direct[i], null, {}).capability)
        .toBe("OPTIONAL_THINKING");
    }
  });

  it("records WHY it could not read a GGUF rather than guessing", async () => {
    const m = model();
    const probed = (await deriveThinkingRecord(m, {
      ggufInfo: async () => ({ ok: false, error: "Not a GGUF file (bad magic bytes)." }),
      readSmallText: async () => null,
    }))!;
    expect(probed.evidence).toEqual([]);
    expect(probed.probeError).toContain("bad magic bytes");
  });

  it("reads a QAIRT bundle's tokenizer_config.json, which is where its template lives", async () => {
    const bundle = model({
      backend: "qualcomm_npu", artifact: "qairt_context",
      filePath: "file:///geniex/qwen3/model.bin",
      tokenizerPath: "file:///geniex/qwen3/tokenizer.json",
      sha256: null, runtimeModelName: "ai-hub-models/Qwen3-1.7B",
    });
    expect(tokenizerConfigCandidates(bundle))
      .toEqual(["file:///geniex/qwen3/tokenizer_config.json"]);
    const probed = (await deriveThinkingRecord(bundle, {
      ggufInfo: async () => { throw new Error("a bundle is not a GGUF"); },
      readSmallText: async () => JSON.stringify({ chat_template: ALWAYS_THINKING }),
    }))!;
    expect(probed.evidence[0].source).toBe("tokenizer-config");
    expect(thinkingCapabilityFor(bundle, probed, null, {}).capability).toBe("CONFIRMED_THINKING");
  });

  it("says a bundle with no readable tokenizer config is unknown, and why", async () => {
    const bundle = model({
      backend: "qualcomm_npu", artifact: "qairt_context",
      filePath: "file:///geniex/qwen3/model.bin", sha256: null,
    });
    const probed = (await deriveThinkingRecord(bundle, {
      ggufInfo: async () => ({ ok: false }),
      readSmallText: async () => null,
    }))!;
    expect(thinkingCapabilityFor(bundle, probed, null, {}).capability).toBe("UNKNOWN");
    expect(probed.probeError).toContain("tokenizer_config.json");
  });

  it("reads a list-shaped chat_template, and nothing from a broken file", () => {
    expect(chatTemplateFromTokenizerConfig(JSON.stringify({
      chat_template: [{ name: "default", template: ALWAYS_THINKING }],
    }))).toContain("<think>");
    expect(chatTemplateFromTokenizerConfig("{nope")).toBeNull();
    expect(chatTemplateFromTokenizerConfig(JSON.stringify({ model_max_length: 8 }))).toBeNull();
    expect(chatTemplateFromTokenizerConfig(null)).toBeNull();
  });
});

// ── What the UI is allowed to draw ──────────────────────────────────────────

describe("badges", () => {
  it("exist only for the two states that are a positive claim", () => {
    expect([...BADGED_CAPABILITIES]).toEqual(["CONFIRMED_THINKING", "OPTIONAL_THINKING"]);
    expect(thinkingBadgeLabel("CONFIRMED_THINKING")).toBe("Thinking");
    expect(thinkingBadgeLabel("OPTIONAL_THINKING")).toBe("Thinking optional");
    // "No thinking mode" on every instruct model is noise, and a badge on
    // UNKNOWN would be a claim about a model nothing examined.
    expect(thinkingBadgeLabel("CONFIRMED_NON_THINKING")).toBeNull();
    expect(thinkingBadgeLabel("UNKNOWN")).toBeNull();
  });

  it("still describes all four states in the detail line", () => {
    const m = model();
    const states = [
      thinkingCapabilityFor(m, record(m, [ggufItem(ALWAYS_THINKING)]), null, {}),
      thinkingCapabilityFor(m, record(m, [ggufItem(OPTIONAL_TEMPLATE)]), null, {}),
      thinkingCapabilityFor(m, record(m, [ggufItem(PLAIN_TEMPLATE)]), null, {}),
      thinkingCapabilityFor(model({ hfRepo: null, hfFile: "x.gguf" }), null, null, {}),
    ];
    for (const report of states) {
      expect(describeThinkingCapability(report).length).toBeGreaterThan(20);
    }
  });
});
