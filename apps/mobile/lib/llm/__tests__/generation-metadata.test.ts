// The persisted shape of "what produced this answer".
//
// Two claims are load-bearing and everything else here supports them:
//
//   1. **A metric nobody measured never appears.** Not as 0, not as "—", not
//      as "0 tok/s". A fabricated number in a metrics line is worse than a
//      missing one, because it looks like evidence. Each backend reports a
//      different subset, so "absent stays absent" is not an edge case — it is
//      the normal case for most fields on most runs.
//   2. **A stored record reads back as itself.** These rows outlive the model
//      that wrote them, the app version that wrote them, and eventually the
//      shape they were written in; the envelope version is what lets a future
//      build decline a shape it does not understand instead of half-reading it.

import {
  GENERATION_METADATA_VERSION,
  DEFAULT_METADATA_VISIBILITY,
  compactMetadataSegments,
  formatCompactMetadata,
  formatDuration,
  generationMetadataFromRun,
  generationMetadataRows,
  parseGenerationMetadata,
  parseMetadataVisibility,
  serializeGenerationMetadata,
  type GenerationMetadata,
} from "../generation-metadata";
import type { RunRecord } from "../run-record";

/** A llama.cpp foreground turn, with everything that lane actually reports. */
const cpuRun = (over: Partial<RunRecord> = {}): RunRecord => ({
  purpose: "foreground",
  at: 1_700_000_000_000,
  backend: "llama_cpp",
  backendLabel: "llama.cpp",
  computeLabel: "CPU",
  modelName: "Qwen3 4B Instruct (2507)",
  modelId: "model-qwen3-4b",
  artifactLabel: "GGUF Q4_K_M",
  promptTokens: 1629,
  prefillMs: 3870,
  cachedPromptTokens: 1580,
  prefillTokensPerSecond: 421,
  generatedTokens: 25,
  generatedChars: 118,
  decodeTokensPerSecond: 9.2,
  totalMs: 49_400,
  stopReason: "eos",
  contextSize: 4096,
  historyTrimmed: false,
  reusedSession: true,
  ...over,
});

/** A QAIRT turn: TTFT and a prefill RATE, but no prompt-eval wall time and no KV reuse. */
const npuRun = (over: Partial<RunRecord> = {}): RunRecord => ({
  purpose: "foreground",
  at: 1_700_000_100_000,
  backend: "qualcomm_npu",
  backendLabel: "Qualcomm GenieX / QAIRT",
  computeLabel: "Hexagon HTP / NPU",
  modelName: "Gemma 3n E4B it",
  artifactLabel: "w4a16 context bundle",
  soc: "SM8850",
  runtimeVersion: "0.4.0",
  promptTokens: 142,
  ttftMs: 180,
  prefillTokensPerSecond: 520,
  generatedTokens: 18,
  generatedChars: 74,
  decodeTokensPerSecond: 13.9,
  totalMs: 3800,
  stopReason: "eos",
  contextSize: 4096,
  historyTrimmed: false,
  reusedSession: false,
  ...over,
});

describe("generationMetadataFromRun — nothing is invented", () => {
  it("copies every measurement the run actually reported", () => {
    const meta = generationMetadataFromRun(cpuRun());

    expect(meta.v).toBe(GENERATION_METADATA_VERSION);
    expect(meta.generatedAt).toBe(1_700_000_000_000);
    expect(meta.backend).toBe("llama_cpp");
    expect(meta.backendLabel).toBe("llama.cpp");
    expect(meta.computeLabel).toBe("CPU");
    expect(meta.modelName).toBe("Qwen3 4B Instruct (2507)");
    expect(meta.modelId).toBe("model-qwen3-4b");
    expect(meta.promptTokens).toBe(1629);
    expect(meta.cachedPromptTokens).toBe(1580);
    expect(meta.prefillMs).toBe(3870);
    expect(meta.decodeTokensPerSecond).toBe(9.2);
    expect(meta.totalMs).toBe(49_400);
    expect(meta.contextSize).toBe(4096);
  });

  it("leaves a metric the runtime did not report ABSENT, not zero", () => {
    // The CPU lane reports no TTFT; the GenieX lanes report no prompt-eval
    // wall time and expose no KV prefix cache. Each absence is a fact about
    // the runtime, and a 0 in its place would read as a measurement.
    const cpu = generationMetadataFromRun(cpuRun());
    expect("ttftMs" in cpu).toBe(false);
    expect(cpu.ttftMs).toBeUndefined();

    const npu = generationMetadataFromRun(npuRun());
    expect("prefillMs" in npu).toBe(false);
    expect("cachedPromptTokens" in npu).toBe(false);
    expect(npu.ttftMs).toBe(180);
  });

  it("a run that reported nothing but its identity yields identity and nothing else", () => {
    const bare: RunRecord = {
      purpose: "foreground",
      at: 1,
      backend: "geniex_llama_cpp",
      backendLabel: "Qualcomm GenieX / llama.cpp",
      computeLabel: "Hexagon HTP + CPU (hybrid)",
      modelName: "Qwen3 4B (GenieX)",
      artifactLabel: "GGUF Q4_0",
    };
    const meta = generationMetadataFromRun(bare);

    expect(meta.computeLabel).toBe("Hexagon HTP + CPU (hybrid)");
    for (const key of [
      "totalMs",
      "ttftMs",
      "promptTokens",
      "generatedTokens",
      "decodeTokensPerSecond",
      "prefillTokensPerSecond",
      "stopReason",
    ]) {
      expect(key in meta).toBe(false);
    }
  });

  it("records how many generations the turn ran, when the caller counted", () => {
    expect(generationMetadataFromRun(cpuRun(), { generations: 2 }).generations).toBe(2);
    expect("generations" in generationMetadataFromRun(cpuRun())).toBe(false);
  });

  it("keeps `historyTrimmed: false` — a lane saying 'no' is not a lane saying nothing", () => {
    const trimmed = generationMetadataFromRun(npuRun({ historyTrimmed: true }));
    const not = generationMetadataFromRun(npuRun({ historyTrimmed: false }));
    const unknown = generationMetadataFromRun(npuRun({ historyTrimmed: undefined }));

    expect(trimmed.historyTrimmed).toBe(true);
    expect(not.historyTrimmed).toBe(false);
    expect("historyTrimmed" in unknown).toBe(false);
  });
});

describe("round-trip through storage", () => {
  it("survives serialize → parse unchanged", () => {
    const meta = generationMetadataFromRun(cpuRun(), { generations: 1 });
    const back = parseGenerationMetadata(serializeGenerationMetadata(meta));
    expect(back).toEqual(meta);
  });

  it("an absent metric stays an absent key after the round trip", () => {
    const meta = generationMetadataFromRun(npuRun());
    const back = parseGenerationMetadata(serializeGenerationMetadata(meta))!;
    expect("prefillMs" in back).toBe(false);
    expect("cachedPromptTokens" in back).toBe(false);
  });

  it("an old message with no metadata reads back as null, not as an error", () => {
    expect(parseGenerationMetadata(null)).toBeNull();
    expect(parseGenerationMetadata(undefined)).toBeNull();
    expect(parseGenerationMetadata("")).toBeNull();
  });

  it("declines a corrupt or unrecognised envelope rather than half-reading it", () => {
    expect(parseGenerationMetadata("{not json")).toBeNull();
    expect(parseGenerationMetadata("[1,2,3]")).toBeNull();
    expect(parseGenerationMetadata("null")).toBeNull();
    // A version this build does not know: decline it, don't guess its shape.
    expect(
      parseGenerationMetadata(
        JSON.stringify({ ...generationMetadataFromRun(cpuRun()), v: 99 }),
      ),
    ).toBeNull();
    // Right version, missing the fields every record is guaranteed to have.
    expect(parseGenerationMetadata(JSON.stringify({ v: 1 }))).toBeNull();
  });
});

describe("the compact line", () => {
  it("reads as the intended summary for a CPU turn", () => {
    expect(formatCompactMetadata(generationMetadataFromRun(cpuRun()))).toBe(
      "Qwen3 4B Instruct (2507) · CPU · 49.4s · 25 tok · 9.2 tok/s",
    );
  });

  it("reads as the intended summary for an NPU turn", () => {
    expect(formatCompactMetadata(generationMetadataFromRun(npuRun()))).toBe(
      "Gemma 3n E4B it · Hexagon HTP / NPU · 3.8s · 18 tok · 13.9 tok/s",
    );
  });

  it("omits segments it has no measurement for instead of padding them", () => {
    const meta = generationMetadataFromRun(
      cpuRun({ decodeTokensPerSecond: undefined, generatedTokens: undefined }),
    );
    const line = formatCompactMetadata(meta);

    expect(line).toBe("Qwen3 4B Instruct (2507) · CPU · 49.4s");
    expect(line).not.toContain("tok/s");
    // Three segments, not five with two of them zeroed.
    expect(line.split(" · ")).toHaveLength(3);
  });

  // The compact line is rendered as two Texts so the model name — the only
  // unbounded part — can shrink and ellipsize while the numbers keep their
  // space. The split lives here so both halves stay one definition.
  it("splits into the shrinkable name and the metrics that must stay readable", () => {
    const { modelName, metrics } = compactMetadataSegments(
      generationMetadataFromRun(npuRun({ modelName: "Qwen3 4B Instruct 2507 (NPU)" })),
    );

    expect(modelName).toBe("Qwen3 4B Instruct 2507 (NPU)");
    expect(metrics).toBe("Hexagon HTP / NPU · 3.8s · 18 tok · 13.9 tok/s");
    // Nothing abbreviated: the display name IS the model's short name, and a
    // truncation computed here would be a second, wrong identity for it.
    expect(modelName).not.toContain("…");
  });

  it("returns null for a half it has nothing to say about", () => {
    const noMetrics = compactMetadataSegments({
      v: 1,
      generatedAt: 1,
      backend: "llama_cpp",
      backendLabel: "llama.cpp",
      computeLabel: "CPU",
      modelName: "Qwen3 4B",
    });
    // computeLabel is always known, so "no metrics at all" needs it gone too.
    expect(noMetrics.metrics).toBe("CPU");

    const noName = compactMetadataSegments(
      generationMetadataFromRun(cpuRun({ modelName: "" })),
    );
    expect(noName.modelName).toBeNull();
    // The joined form then has no orphaned separator either.
    expect(formatCompactMetadata(generationMetadataFromRun(cpuRun({ modelName: "" }))))
      .not.toMatch(/^ ?·/);
  });

  it("shows sub-second turns in milliseconds", () => {
    expect(formatDuration(940)).toBe("940ms");
    expect(formatDuration(1000)).toBe("1s");
    expect(formatDuration(undefined)).toBeNull();
    // A negative duration is not a duration; it is a bug upstream.
    expect(formatDuration(-5)).toBeNull();
  });
});

describe("the expanded rows", () => {
  it("renders a row only for a value the record actually holds", () => {
    const rows = generationMetadataRows(generationMetadataFromRun(npuRun()));
    const labels = rows.map((r) => r.label);

    expect(labels).toContain("TTFT");
    expect(labels).toContain("SoC");
    expect(labels).toContain("Stop reason");
    // QAIRT reports neither of these, so neither gets a row — not a row
    // reading "not reported", which is the diagnostics screen's job and the
    // wrong answer for a historical record.
    expect(labels).not.toContain("Prefill time");
    expect(labels).not.toContain("KV cache reuse");
    for (const row of rows) expect(row.value).not.toBe("");
  });

  it("says 'no' for a false boolean rather than dropping the row", () => {
    const rows = generationMetadataRows(
      generationMetadataFromRun(cpuRun({ historyTrimmed: false, reusedSession: false })),
    );
    expect(rows).toContainEqual({ label: "History trimmed", value: "no" });
    expect(rows).toContainEqual({
      label: "Session reused",
      value: "no (first turn after load)",
    });
  });

  it("spells out KV reuse against the prompt it was reusing", () => {
    const rows = generationMetadataRows(generationMetadataFromRun(cpuRun()));
    expect(rows).toContainEqual({
      label: "KV cache reuse",
      value: "1580 of 1629 tokens",
    });
  });

  it("warns that a multi-generation turn's metrics describe only the last pass", () => {
    const rows = generationMetadataRows(
      generationMetadataFromRun(cpuRun(), { generations: 2 }),
    );
    const row = rows.find((r) => r.label === "Generations this turn");
    expect(row?.value).toBe("2 (metrics are for the final pass)");

    // One generation is the normal case and needs no explanation.
    const single = generationMetadataRows(
      generationMetadataFromRun(cpuRun(), { generations: 1 }),
    );
    expect(single.some((r) => r.label === "Generations this turn")).toBe(false);
  });
});

describe("the visibility setting", () => {
  it("defaults to compact, and treats anything unrecognised as the default", () => {
    expect(DEFAULT_METADATA_VISIBILITY).toBe("compact");
    expect(parseMetadataVisibility(null)).toBe("compact");
    expect(parseMetadataVisibility("banana")).toBe("compact");
  });

  it("round-trips the three real values", () => {
    for (const v of ["off", "compact", "detailed"] as const) {
      expect(parseMetadataVisibility(v)).toBe(v);
    }
  });
});

describe("the type boundary that keeps this out of prompts", () => {
  // Structural, not behavioural, and deliberately so. `CompletionMessage` —
  // what every backend is handed — has exactly `role` and `content`. There is
  // no field a GenerationMetadata could occupy on the way to a chat template,
  // which is why the prompt-isolation guarantee is a property of the types
  // rather than of anyone remembering to strip something.
  it("metadata is a sibling of message content, never part of it", () => {
    const meta: GenerationMetadata = generationMetadataFromRun(cpuRun());
    const message = { role: "assistant" as const, content: "Providence." };

    expect(Object.keys(message).sort()).toEqual(["content", "role"]);
    expect(message.content).not.toContain(meta.backendLabel);
    expect(message.content).not.toContain(String(meta.totalMs));
  });
});
