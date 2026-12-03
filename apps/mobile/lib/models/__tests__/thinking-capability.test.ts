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
  describeThinkingCapability,
  observedThinkingBlock,
  parseThinkingObservation,
  parseThinkingRecord,
  resolveThinkingCapability,
  serializeThinkingRecord,
  thinkingStatusBadgeLabel,
  thinkingStatus,
  thinkingCapabilityFor,
  thinkingFromFileName,
  thinkingFromGgufMetadata,
  thinkingScopeKey,
  thinkingStateSummary,
  thinkingSwitchControl,
  enableThinkingForTurn,
  ggufArtifactProvenance,
  generationPromptRegion,
  THINKING_RECORD_VERSION,
  type ArtifactProvenance,
  type ThinkingEvidenceItem,
  type ThinkingObservation,
  type ThinkingStructuralRecord,
} from "../thinking-capability";
import { upstreamVariantEvidence } from "../upstream-variants";
import {
  chatTemplateFromTokenizerConfig,
  deriveThinkingRecord,
  thinkingRecordFromGgufInfo,
  tokenizerConfigCandidates,
} from "../thinking-probe";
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

/**
 * `unsloth/Qwen3-4B-Instruct-2507-GGUF`'s ACTUAL embedded template, abridged
 * to its reasoning-relevant lines and otherwise verbatim — read out of the
 * Q4_K_M file's own GGUF metadata header.
 *
 * This is the artifact that was being reported as "Thinking". Every marker is
 * in the history loop: a `</think>` test, two splits, and a re-render of a
 * PRIOR assistant turn's `reasoning_content`. The generation prompt opens
 * nothing. Qwen's own 2507-Instruct template contains none of these strings.
 */
const REPACKED_HISTORY_ONLY = `
{%- for message in messages %}
    {%- if message.role == "assistant" %}
        {%- set reasoning_content = '' %}
        {%- if message.reasoning_content is string %}
            {%- set reasoning_content = message.reasoning_content %}
        {%- else %}
            {%- if '</think>' in content %}
                {%- set reasoning_content = ((content.split('</think>')|first).rstrip('\\n').split('<think>')|last).lstrip('\\n') %}
                {%- set content = (content.split('</think>')|last).lstrip('\\n') %}
            {%- endif %}
        {%- endif %}
        {{- '<|im_start|>' + message.role + '\\n<think>\\n' + reasoning_content.strip('\\n') + '\\n</think>\\n\\n' + content.lstrip('\\n') }}
    {%- endif %}
{%- endfor %}
{%- if add_generation_prompt %}
    {{- '<|im_start|>assistant\\n' }}
{%- endif %}
`;

/**
 * `Qwen/Qwen3-4B-Thinking-2507`'s tail, verbatim: the same history loop as
 * above AND a generation prompt that opens the channel.
 */
const THINKING_2507 = REPACKED_HISTORY_ONLY.replace(
  "{{- '<|im_start|>assistant\\n' }}",
  "{{- '<|im_start|>assistant\\n<think>\\n' }}",
);

/** Qwen3-4B-Instruct-2507 style, as QWEN publishes it: no construct anywhere. */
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
    chipsetOverride: false, thinking: null, thinkingPreference: null, isActive: false, createdAt: 1, ...over,
  };
}

function record(
  m: InstalledModel,
  evidence: ThinkingEvidenceItem[],
  provenance: ArtifactProvenance | null = null,
): ThinkingStructuralRecord {
  return {
    v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(m)!, derivedAt: 10,
    evidence, provenance, probeError: null,
  };
}

/** The identity half, resolved the way both production call sites resolve it. */
const identity = (m: InstalledModel, r: ThinkingStructuralRecord | null = null) =>
  upstreamVariantEvidence(m, r?.provenance);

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
    // always-on would make LODNARB's own `enableThinking: false` look like it was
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
      m, record(m, [ggufItem(PLAIN_TEMPLATE)]), null, null,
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
      m, record(m, [ggufItem(PLAIN_TEMPLATE)]), observation(m), null,
    );
    expect(report.capability).toBe("CONFIRMED_THINKING");
    expect(report.decidedBy!.source).toBe("observed-generation");
    expect(report.conflict).toContain("CONFIRMED_NON_THINKING");
  });

  it("does not let an observation downgrade OPTIONAL to always-on", () => {
    const m = model();
    const report = thinkingCapabilityFor(
      m, record(m, [ggufItem(OPTIONAL_TEMPLATE)]), observation(m), null,
    );
    expect(report.capability).toBe("OPTIONAL_THINKING");
    expect(report.decidedBy!.source).toBe("gguf-chat-template");
    // The observation is still listed: seeing reasoning on a switchable model
    // is exactly what OPTIONAL predicts.
    expect(report.evidence.map((e) => e.source)).toContain("observed-generation");
  });

  it("lets a template that OPENS a channel outrank the publisher's statement", () => {
    // A publisher statement is about the variant; a template that opens a
    // reasoning channel in its generation prompt is about what this file will
    // actually render. The second wins, and the disagreement is surfaced.
    const m = model({ hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF" });
    const report = thinkingCapabilityFor(
      m, record(m, [ggufItem(ALWAYS_THINKING)]), null, identity(m),
    );
    expect(report.capability).toBe("CONFIRMED_THINKING");
    expect(report.decidedBy!.source).toBe("gguf-chat-template");
    expect(report.conflict).toContain("CONFIRMED_NON_THINKING");
  });

  it("falls back to the publisher's statement when nothing structural could be read", () => {
    const m = model({ hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF" });
    const report = thinkingCapabilityFor(m, null, null, identity(m));
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.decidedBy!.source).toBe("upstream-variant");
  });

  it("is UNKNOWN when nothing readable said either way", () => {
    const m = model({ hfRepo: null, hfFile: "model.gguf" });
    const report = thinkingCapabilityFor(m, null, null, null);
    expect(report.capability).toBe("UNKNOWN");
    expect(report.evidence).toEqual([]);
    expect(describeThinkingCapability(report)).toContain("no chat template or recorded observation");
  });

  it("keeps a probe error, so UNKNOWN says why", () => {
    const m = model();
    const report = thinkingCapabilityFor(
      m,
      { v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(m)!, derivedAt: 1,
        evidence: [], provenance: null, probeError: "Not a valid GGUF file." },
      null, null,
    );
    expect(report.capability).toBe("UNKNOWN");
    expect(describeThinkingCapability(report)).toContain("Not a valid GGUF file.");
  });
});

describe("the misclassification this fixes", () => {
  // The whole bug, as one test. The artifact is the exact one that was on the
  // device: the unsloth repack of a model Qwen documents as non-thinking.
  const m = () => model({
    displayName: "Qwen3 4B Instruct (2507)",
    hfRepo: "unsloth/Qwen3-4B-Instruct-2507-GGUF",
    hfFile: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    filePath: "file:///models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    sizeBytes: 2_500_000_000,
  });
  // The real `general.*` keys out of that file's own header.
  const provenance: ArtifactProvenance = { claims: [
    { key: "general.basename", value: "Qwen3-4B-Instruct-2507" },
    { key: "general.name", value: "Qwen3-4B-Instruct-2507" },
    { key: "general.base_model.0.name", value: "Qwen3 4B Instruct 2507" },
    { key: "general.base_model.0.repo_url",
      value: "https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507" },
  ] };

  it("reads the repacked template's markers as representational, deciding nothing", () => {
    const item = ggufItem(REPACKED_HISTORY_ONLY);
    expect(item.weak).toBe(true);
    expect(item.representational).toBe(true);
    expect(item.detail).toContain("parses or re-renders");
    // On its own: nothing established. NOT a wrong positive, and not a
    // negative either — a format that can carry a channel says neither.
    expect(resolveThinkingCapability([item], null).capability).toBe("UNKNOWN");
  });

  it("resolves CONFIRMED_NON_THINKING from exact upstream identity", () => {
    const row = m();
    const report = thinkingCapabilityFor(
      row, record(row, [ggufItem(REPACKED_HISTORY_ONLY)], provenance), null,
      identity(row, record(row, [], provenance)),
    );
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.decidedBy!.source).toBe("upstream-variant");
    expect(report.decidedBy!.detail).toContain("Qwen/Qwen3-4B-Instruct-2507");
    // No badge, which is the user-visible half of the fix.
    expect(thinkingStatusBadgeLabel(thinkingStatus(report, "llama_cpp").status)).toBeNull();
    // The template evidence is kept and shown, never discarded.
    expect(report.evidence.map((e) => e.source)).toContain("gguf-chat-template");
  });

  it("keeps Qwen3-4B-Thinking-2507 thinking, from the same history loop", () => {
    // Identical history handling; the difference is one `<think>` in the
    // generation prompt. The two variants must never collapse into one rule.
    const item = ggufItem(THINKING_2507);
    expect(item.capability).toBe("CONFIRMED_THINKING");
    expect(item.weak).toBe(false);
    expect(item.detail).toContain("opens a reasoning channel");
    const row = model({ hfRepo: "unsloth/Qwen3-4B-Thinking-2507-GGUF" });
    expect(upstreamVariantEvidence(row, null)!.capability).toBe("CONFIRMED_THINKING");
    expect(thinkingCapabilityFor(row, record(row, [item]), null, identity(row)).capability)
      .toBe("CONFIRMED_THINKING");
  });

  it("keeps Qwen3 1.7B's enable_thinking as OPTIONAL_THINKING", () => {
    const row = model();
    const item = ggufItem(OPTIONAL_TEMPLATE);
    expect(item.capability).toBe("OPTIONAL_THINKING");
    expect(item.switchNames).toEqual(["enable_thinking"]);
    const report = thinkingCapabilityFor(row, record(row, [item]), null, identity(row));
    expect(report.capability).toBe("OPTIONAL_THINKING");
    // Publisher and artifact agree here, so there is nothing to report.
    expect(upstreamVariantEvidence(row, null)!.capability).toBe("OPTIONAL_THINKING");
    expect(report.conflict).toBeNull();
  });

  it("reads a QAIRT bundle with no template at all from its runtime key", () => {
    // The hub pull: no hfRepo, no readable chat template, a probe error — and
    // the manager's own key for the model. Previously "Thinking mode unknown".
    const row = model({
      displayName: "Qwen3 4B Instruct (2507)", hfRepo: null, hfFile: null,
      backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850",
      runtimeModelName: "ai-hub-models/Qwen3-4B-Instruct-2507",
      filePath: "file:///geniex/Qwen3-4B-Instruct-2507/model.bin",
      tokenizerPath: "file:///geniex/Qwen3-4B-Instruct-2507/tokenizer.json",
      sizeBytes: 3_000_000_000, sha256: null, trust: "user_supplied_baseline",
    });
    const stored: ThinkingStructuralRecord = {
      v: THINKING_RECORD_VERSION, scopeKey: thinkingScopeKey(row)!, derivedAt: 1,
      evidence: [], provenance: null, probeError: "No readable `chat_template` in …",
    };
    const report = thinkingCapabilityFor(row, stored, null, identity(row, stored));
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.decidedBy!.detail).toContain("runtime model manager");
    // And it does NOT pretend a template was read: the probe error survives,
    // and no control is offered.
    expect(report.probeError).toContain("No readable");
    expect(thinkingSwitchControl(report, "qualcomm_npu").exposed).toBe(false);
  });

  it("identifies a locally imported AI Hub bundle from its export name", () => {
    const row = model({
      displayName: "qwen3_4b_instruct_2507-genie-w4a16-snapdragon_8_elite_gen5",
      hfRepo: null, hfFile: null, runtimeModelName: null,
      backend: "qualcomm_npu", artifact: "qairt_context",
      filePath: "file:///imported/qwen3_4b_instruct_2507-genie-w4a16/model.bin",
      sizeBytes: 3_000_000_000,
    });
    const report = thinkingCapabilityFor(row, null, null, identity(row));
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.decidedBy!.detail).toContain("published name");
  });

  it("identifies a local GGUF import from the file's own general.* keys", () => {
    // No repo, no catalog entry: the metadata the converter wrote is the only
    // provenance there is, and it is enough.
    const row = model({ hfRepo: null, hfFile: null, displayName: "my-import",
      filePath: "file:///models/model.gguf" });
    const stored = record(row, [ggufItem(REPACKED_HISTORY_ONLY)], provenance);
    const report = thinkingCapabilityFor(row, stored, null, identity(row, stored));
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.decidedBy!.detail).toContain("general.basename");
  });

  it("reads those keys off a GGUF metadata map, and only the identity ones", () => {
    const captured = ggufArtifactProvenance({
      "general.basename": "Qwen3-4B-Instruct-2507",
      "general.quantized_by": "Unsloth",
      "general.size_label": "4B",
      "general.base_model.0.repo_url": "https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507",
      "tokenizer.chat_template": REPACKED_HISTORY_ONLY,
    })!;
    expect(captured.claims.map((c) => c.key))
      .toEqual(["general.basename", "general.base_model.0.repo_url"]);
    expect(ggufArtifactProvenance({})).toBeNull();
  });

  it("finds the generation prompt even in a template that has no gate", () => {
    expect(generationPromptRegion(PLAIN_TEMPLATE)).toContain("im_start|>assistant");
    // No `add_generation_prompt` anywhere: the whole template is the region,
    // which is the conservative reading rather than a silent negative.
    expect(generationPromptRegion("{{ '<think>' }}")).toBe("{{ '<think>' }}");
  });
});

// ── The per-model thinking control ──────────────────────────────────────────

describe("the thinking switch control", () => {
  const optional = (over: Partial<InstalledModel> = {}) => {
    const row = model(over);
    return thinkingCapabilityFor(row, record(row, [ggufItem(OPTIONAL_TEMPLATE)]), null, identity(row));
  };

  it("is offered for an OPTIONAL model on a lane that forwards the switch", () => {
    const control = thinkingSwitchControl(optional(), "llama_cpp");
    expect(control.exposed).toBe(true);
    expect(control.switchName).toBe("enable_thinking");
    expect(control.lane.attested).toBe(true);
    expect(control.note).toContain("enable_thinking");
  });

  it("is not offered for a thinking-only model — there is no fake disable", () => {
    const row = model();
    const report = thinkingCapabilityFor(row, record(row, [ggufItem(ALWAYS_THINKING)]), null, null);
    const control = thinkingSwitchControl(report, "llama_cpp");
    expect(report.capability).toBe("CONFIRMED_THINKING");
    expect(control.exposed).toBe(false);
    expect(control.blocked).toBe("not-optional");
  });

  it("is not offered for a non-thinking model or an unknown one", () => {
    const row = model();
    for (const report of [
      thinkingCapabilityFor(row, record(row, [ggufItem(PLAIN_TEMPLATE)]), null, null),
      thinkingCapabilityFor(row, null, null, null),
    ]) {
      expect(thinkingSwitchControl(report, "llama_cpp").exposed).toBe(false);
      expect(thinkingSwitchControl(report, "llama_cpp").blocked).toBe("not-optional");
    }
  });

  it("is not offered when OPTIONAL came from the publisher and no template was read", () => {
    // A QAIRT bundle identified as Qwen3-8B by its runtime key: the STATE is
    // honoured, and LODNARB still has no template of its own to send a switch
    // through. It must not pretend otherwise.
    const row = model({
      hfRepo: null, hfFile: null, backend: "qualcomm_npu", artifact: "qairt_context",
      runtimeModelName: "ai-hub-models/Qwen3-8B", filePath: "file:///b/model.bin",
    });
    const report = thinkingCapabilityFor(row, null, null, identity(row));
    expect(report.capability).toBe("OPTIONAL_THINKING");
    const control = thinkingSwitchControl(report, "qualcomm_npu");
    expect(control.exposed).toBe(false);
    expect(control.blocked).toBe("no-switch-in-artifact");
    expect(control.note).toContain("no chat template carrying the switch was read");
  });

  it("is not offered on a lane that cannot apply it", () => {
    const control = thinkingSwitchControl(optional(), "some_future_backend");
    expect(control.exposed).toBe(false);
    expect(control.blocked).toBe("backend-cannot-apply");
    expect(control.lane.appliesSwitch).toBe(false);
  });

  it("is not offered on a GenieX lane, because the control is not attested", () => {
    // The judgement this pins: a value being passed into a backend is not
    // enough to present the switch as a reliable user-facing control. The flag
    // IS forwarded into `applyChatTemplate`, and GenieX renders the template
    // itself and reports nothing back, so nothing in the build can say what
    // happened to it. `applied` keeps that plumbing fact available — for a
    // preference stored before the control was withdrawn, and for validating a
    // lane before it is trusted — without gating the control on it.
    for (const backend of ["geniex_llama_cpp", "qualcomm_npu"]) {
      const row = model({ backend: backend as InstalledModel["backend"] });
      const control = thinkingSwitchControl(optional({ backend: row.backend }), backend);
      expect(control.exposed).toBe(false);
      expect(control.controllable).toBe(false);
      expect(control.blocked).toBe("control-not-attested");
      expect(control.applied).toBe(true);
      expect(control.lane.appliesSwitch).toBe(true);
      expect(control.lane.attested).toBe(false);
      expect(control.note).toContain("cannot confirm");
    }
  });

  it("keeps `applied` false wherever the value genuinely cannot travel", () => {
    // `applied` is a plumbing claim, so it must be false for every OTHER
    // reason a control is withheld — otherwise the diagnostics line "a stored
    // preference reaches the runtime" would be wrong in three more places.
    const row = model();
    for (const control of [
      thinkingSwitchControl(
        thinkingCapabilityFor(row, record(row, [ggufItem(ALWAYS_THINKING)]), null, null),
        "llama_cpp",
      ),
      thinkingSwitchControl(thinkingCapabilityFor(row, null, null, null), "llama_cpp"),
      thinkingSwitchControl(optional(), "some_future_backend"),
    ]) {
      expect(control.exposed).toBe(false);
      expect(control.applied).toBe(false);
    }
  });
});

describe("what a turn is told", () => {
  it("sends nothing at all when no preference was set", () => {
    expect(enableThinkingForTurn({ preference: null, suppressed: false })).toBeUndefined();
  });

  it("sends the preference when there is one", () => {
    expect(enableThinkingForTurn({ preference: "on", suppressed: false })).toBe(true);
    expect(enableThinkingForTurn({ preference: "off", suppressed: false })).toBe(false);
  });

  it("lets LODNARB's own suppression win over the preference", () => {
    // The assist surface is spoken aloud; a background extraction is not a
    // conversation. Neither may start reasoning because a chat preference says
    // so.
    for (const preference of ["on", "off", null] as const) {
      expect(enableThinkingForTurn({ preference, suppressed: true })).toBe(false);
    }
  });
});

describe("the one-line state summary", () => {
  const row = model();
  const optionalReport = () =>
    thinkingCapabilityFor(row, record(row, [ggufItem(OPTIONAL_TEMPLATE)]), null, null);

  it("names the state, and the preference only when it is in effect", () => {
    expect(thinkingStateSummary(optionalReport(), null, "llama_cpp")).toBe("Thinking optional");
    expect(thinkingStateSummary(optionalReport(), "off", "llama_cpp"))
      .toBe("Thinking optional · Thinking off");
    expect(thinkingStateSummary(optionalReport(), "on", "llama_cpp"))
      .toBe("Thinking optional · Thinking on");
  });

  it("drops a stored preference nothing can apply", () => {
    // Same stored value, a lane that cannot carry it: the preference is not in
    // effect and the line must not claim it is. The HEAD also changes, and
    // that is the point of the five-state status: a lane that cannot carry the
    // switch cannot make reasoning controllable, so this model is "capable"
    // rather than "optional" there, on the same evidence.
    expect(thinkingStateSummary(optionalReport(), "off", "some_future_backend"))
      .toBe("Thinking capable");
  });

  it("names the preference on a lane that sends it but cannot attest it", () => {
    // Both GenieX lanes forward `enableThinking` into GenieX's own
    // `applyChatTemplate`, so the value IS applied and the user's choice is
    // named. What they cannot do is report back, so the state is not stated as
    // controllable. The two halves are deliberately separate.
    expect(thinkingStateSummary(optionalReport(), "off", "qualcomm_npu"))
      .toBe("Thinking capable · Thinking off");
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
    const report = thinkingCapabilityFor(after, record(before, [ggufItem(ALWAYS_THINKING)]), seen, null);
    expect(report.capability).toBe("UNKNOWN");
    expect(report.evidence).toEqual([]);
  });

  it("does not let one installation's observation reach another", () => {
    const a = model();
    const b = model({ id: "m2", filePath: "file:///models/other.gguf" });
    const report = thinkingCapabilityFor(b, record(b, [ggufItem(PLAIN_TEMPLATE)]), observation(a), null);
    expect(report.capability).toBe("CONFIRMED_NON_THINKING");
    expect(report.evidence.map((e) => e.source)).not.toContain("observed-generation");
  });

  it("does inherit across a byte-identical re-download, which is the same template", () => {
    const m = model();
    const report = thinkingCapabilityFor(m, record(m, [ggufItem(OPTIONAL_TEMPLATE)]), observation(m), null);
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
      expect(thinkingCapabilityFor(rows[i], direct[i], null, null).capability)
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
    expect(thinkingCapabilityFor(bundle, probed, null, null).capability).toBe("CONFIRMED_THINKING");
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
    expect(thinkingCapabilityFor(bundle, probed, null, null).capability).toBe("UNKNOWN");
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
  it("exist only for the three statuses that are a positive claim", () => {
    // The evidence level still names its own two positive conclusions, and is
    // deliberately NOT what a badge is drawn from — a capability cannot say
    // whether reasoning is controllable, and the badge has to.
    expect([...BADGED_CAPABILITIES]).toEqual(["CONFIRMED_THINKING", "OPTIONAL_THINKING"]);
    expect(thinkingStatusBadgeLabel("optional")).toBe("Thinking optional");
    expect(thinkingStatusBadgeLabel("observed")).toBe("Thinking observed");
    expect(thinkingStatusBadgeLabel("capable")).toBe("Thinking capable");
    // "No thinking mode" on every instruct model is noise, and a badge on
    // unknown would be a claim about a model nothing examined.
    expect(thinkingStatusBadgeLabel("none")).toBeNull();
    expect(thinkingStatusBadgeLabel("unknown")).toBeNull();
  });

  it("still describes all four states in the detail line", () => {
    const m = model();
    const states = [
      thinkingCapabilityFor(m, record(m, [ggufItem(ALWAYS_THINKING)]), null, null),
      thinkingCapabilityFor(m, record(m, [ggufItem(OPTIONAL_TEMPLATE)]), null, null),
      thinkingCapabilityFor(m, record(m, [ggufItem(PLAIN_TEMPLATE)]), null, null),
      thinkingCapabilityFor(model({ hfRepo: null, hfFile: "x.gguf" }), null, null, null),
    ];
    for (const report of states) {
      expect(describeThinkingCapability(report).length).toBeGreaterThan(20);
    }
  });
});
