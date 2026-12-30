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
  fallbackNotice,
  fallbackSessionNotice,
  formatCompactMetadata,
  shortComputeLabel,
  MAX_SHORT_COMPUTE_CHARS,
  formatDuration,
  generationMetadataFromRun,
  generationMetadataRows,
  parseGenerationMetadata,
  parseMetadataVisibility,
  serializeGenerationMetadata,
  threadRoutingNotice,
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

/** The GenieX llama.cpp lane, whose compute unit is chosen per load. */
const genieXRun = (over: Partial<RunRecord> = {}): RunRecord => ({
  purpose: "foreground",
  at: 1_700_000_200_000,
  backend: "geniex_llama_cpp",
  backendLabel: "Qualcomm GenieX / llama.cpp",
  computeLabel: "Hexagon HTP + CPU (hybrid)",
  modelName: "Qwen3 4B (GenieX)",
  artifactLabel: "GGUF Q4_0",
  ttftMs: 210,
  generatedTokens: 22,
  decodeTokensPerSecond: 17.4,
  totalMs: 4200,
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

  it("reads as the intended summary for an NPU turn, in the short form", () => {
    // "Hexagon HTP / NPU" is what the record holds and what the expanded view
    // shows. It is also 17 characters that do not fit beside the numbers on a
    // phone, so the summary says "NPU".
    expect(formatCompactMetadata(generationMetadataFromRun(npuRun()))).toBe(
      "Gemma 3n E4B it · NPU · 3.8s · 18 tok · 13.9 tok/s",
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
  it("splits into the two lines the renderer stacks", () => {
    const { modelName, metrics } = compactMetadataSegments(
      generationMetadataFromRun(npuRun({ modelName: "Qwen3 4B Instruct 2507 (NPU)" })),
    );

    expect(modelName).toBe("Qwen3 4B Instruct 2507 (NPU)");
    expect(metrics).toBe("NPU · 3.8s · 18 tok · 13.9 tok/s");
    // Nothing abbreviated: the display name IS the model's short name, and a
    // truncation computed here would be a second, wrong identity for it.
    expect(modelName).not.toContain("…");
  });

  it("keeps the metrics line short enough to fit a narrow bubble", () => {
    // Not a pixel measurement — a budget. The reported overflow was a
    // 47-character metrics string in a bubble that holds about 40 at this type
    // size, and every backend has to stay inside that on its own. The hard
    // guarantee is the renderer's ellipsis (no value can defeat that); this is
    // the design check that says the ellipsis should never have to fire.
    const backends = [
      generationMetadataFromRun(cpuRun()),
      // The exact NPU turn from the bug report.
      generationMetadataFromRun(
        npuRun({ totalMs: 3780, generatedTokens: 59, decodeTokensPerSecond: 21.9 }),
      ),
      generationMetadataFromRun(genieXRun()),
      generationMetadataFromRun(genieXRun({ computeLabel: "Hexagon HTP (pinned HTP0)" })),
    ];
    for (const meta of backends) {
      expect(compactMetadataSegments(meta).metrics!.length).toBeLessThanOrEqual(40);
    }

    // The reported NPU line, stated exactly.
    expect(
      compactMetadataSegments(
        generationMetadataFromRun(
          npuRun({ totalMs: 3780, generatedTokens: 59, decodeTokensPerSecond: 21.9 }),
        ),
      ).metrics,
    ).toBe("NPU · 3.78s · 59 tok · 21.9 tok/s");
  });

  it("holds every compute label to the width budget the line is built around", () => {
    // The invariant that keeps the line fitting: the numbers are roughly thirty
    // characters, so the label gets the rest. A new runtime whose short form
    // breaks this breaks the layout, and fails here first.
    const labels = [
      generationMetadataFromRun(cpuRun()),
      generationMetadataFromRun(npuRun()),
      ...[
        "Hexagon HTP (pinned HTP0)",
        "Hexagon HTP + CPU (hybrid)",
        "Adreno GPU (OpenCL)",
        "CPU (GenieX llama.cpp)",
        "a label from a runtime that does not exist yet",
      ].map((computeLabel) => generationMetadataFromRun(genieXRun({ computeLabel }))),
    ].map(shortComputeLabel);

    for (const label of labels) {
      expect(label.length).toBeLessThanOrEqual(MAX_SHORT_COMPUTE_CHARS);
    }
  });

  it("reports the processor, not the prose, for every backend", () => {
    expect(shortComputeLabel(generationMetadataFromRun(cpuRun()))).toBe("CPU");
    expect(shortComputeLabel(generationMetadataFromRun(npuRun()))).toBe("NPU");
  });

  it("labels BigMoE answers from the mode that ran, not the presence of CPU weights", () => {
    const bigmoe = (computeLabel: string, extra: Record<string, unknown> = {}) =>
      shortComputeLabel({
        v: 1,
        generatedAt: 1,
        backend: "bigmoe",
        backendLabel: "BigMoE",
        computeLabel,
        ...extra,
      } as never);
    // New runs record computeMode: NPU only stays "NPU" even with non-layer CPU weights.
    expect(bigmoe("NPU only (NPU 2.4 GB, CPU 0.3 GB)", { computeMode: "npu_only" })).toBe("NPU");
    expect(bigmoe("NPU 2.4 GB, CPU 0.3 GB", { computeMode: "npu_only" })).toBe("NPU");
    expect(bigmoe("16 layers on NPU (NPU 2.6 GB, CPU 4.1 GB)", { computeMode: "npu_layers" })).toBe("NPU+CPU");
    expect(bigmoe("NPU read, CPU wrote", { computeMode: "npu_reads" })).toBe("NPU+CPU");
    expect(bigmoe("CPU (too few new words for the NPU)", { computeMode: "npu_reads" })).toBe("CPU");
    expect(bigmoe("CPU", { computeMode: "cpu_only" })).toBe("CPU");
    // Already saved answers without computeMode: explicit labels still resolve cleanly.
    expect(bigmoe("NPU only (NPU 2.4 GB, CPU 0.3 GB)")).toBe("NPU");
    expect(bigmoe("NPU 2.4 GB")).toBe("NPU");
    expect(bigmoe("NPU read, CPU wrote")).toBe("NPU+CPU");
    expect(bigmoe("CPU (the NPU did not read this prompt)")).toBe("CPU");
  });

  it("formats compute change notices and rows with user-facing mode names, never internal ids", () => {
    const meta = {
      v: 1,
      generatedAt: 1,
      backend: "bigmoe" as const,
      backendLabel: "BigMoE",
      computeLabel: "NPU read, CPU wrote",
      computeMode: "npu_reads" as const,
      wantedCompute: "npu_only",
      computeChangeReason: "The NPU driver refused the request.",
    };
    const rows = generationMetadataRows(meta);
    const chosenRow = rows.find((r) => r.label === "Chosen mode");
    expect(chosenRow?.value).toBe("NPU only");
    expect(chosenRow?.value).not.toContain("npu_only");
    expect(rows.find((r) => r.label === "Why the mode changed")?.value).toBe("The NPU driver refused the request.");
    const { computeChangeNotice } = require("../generation-metadata") as typeof import("../generation-metadata");
    const notice = computeChangeNotice(meta);
    expect(notice).toContain("NPU only");
    expect(notice).toContain("NPU reads, CPU writes");
    expect(notice).not.toContain("npu_only");
    expect(notice).not.toContain("npu_reads");
  });

  it("keeps the GenieX lane distinguishable, and never calls hybrid an NPU", () => {
    // This lane's compute unit is chosen per load and genuinely varies, and
    // hybrid is HTP *and* CPU by design — so it keeps the runtime's name and
    // says what it actually got.
    const unit = (computeLabel: string) =>
      shortComputeLabel(generationMetadataFromRun(genieXRun({ computeLabel })));

    // Hybrid is HTP and CPU at once, so it names no processor at all rather
    // than picking the flattering half.
    expect(unit("Hexagon HTP + CPU (hybrid)")).toBe("GenieX");
    expect(unit("Hexagon HTP (pinned HTP0)")).toBe("GenieX NPU");
    expect(unit("Adreno GPU (OpenCL)")).toBe("GenieX GPU");
    expect(unit("CPU (GenieX llama.cpp)")).toBe("GenieX CPU");
  });

  it("falls back to the runtime name when the label is one it does not know", () => {
    // Including the form the backend emits when device binding failed. The
    // safe direction is "GenieX" — never a hardware claim it cannot support.
    expect(
      shortComputeLabel(
        generationMetadataFromRun(
          genieXRun({
            computeLabel:
              "Hexagon HTP (pinned HTP0) — requested, but GenieX found no valid device",
          }),
        ),
      ),
    ).toBe("GenieX");
    expect(shortComputeLabel(generationMetadataFromRun(genieXRun({ computeLabel: "something new" })))).toBe(
      "GenieX",
    );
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

describe("the fallback summary a turn carries when a fallback answered it", () => {
  const summary = {
    primaryModelName: "Qwen3 4B (NPU)",
    primaryLane: "qairt" as const,
    failureClass: "generation-failed-before-output" as const,
    reason: "the runtime produced no tokens",
  };

  it("is absent on an ordinary turn — not false, not empty", () => {
    const meta = generationMetadataFromRun(cpuRun());
    expect("fallback" in meta).toBe(false);
    expect(fallbackNotice(meta)).toBeNull();
    expect(generationMetadataRows(meta).map((r) => r.label)).not.toContain("Fallback");
  });

  it("names the primary and its lane, never a backend label it never had", () => {
    const meta = generationMetadataFromRun(cpuRun(), { fallback: summary });
    // The lane's own label, because a failed attempt filed no run record and so
    // has no backendLabel/computeLabel to copy.
    expect(fallbackNotice(meta)).toBe(
      "Fallback used · primary Qwen3 4B (NPU) on QAIRT / NPU failed (generation-failed-before-output) · the CPU answered, which is slower",
    );
    expect(fallbackNotice({ ...meta, computeLabel: "GPU" })).not.toContain("CPU answered");
    const rows = Object.fromEntries(generationMetadataRows(meta).map((r) => [r.label, r.value]));
    expect(rows["Fallback"]).toMatch(/^yes/);
    expect(rows["Primary model"]).toBe("Qwen3 4B (NPU)");
    expect(rows["Primary lane"]).toBe("QAIRT / NPU");
    expect(rows["Primary failure"]).toBe("generation-failed-before-output");
    expect(rows["Fallback reason"]).toBe("the runtime produced no tokens");
  });

  it("survives the round-trip, and carries no session serial into a later process", () => {
    const meta = generationMetadataFromRun(cpuRun(), { fallback: summary });
    const read = parseGenerationMetadata(serializeGenerationMetadata(meta));
    expect(read).toEqual(meta);
    expect(read!.fallback).toEqual(summary);
    // Session serials are meaningful only inside the process that issued them,
    // so nothing shaped like one may be persisted beside a message.
    expect(JSON.stringify(read)).not.toMatch(/serial/i);
  });

  it("leaves the compact metrics line alone: the notice is its own line", () => {
    const meta = generationMetadataFromRun(cpuRun(), { fallback: summary });
    const plain = generationMetadataFromRun(cpuRun());
    expect(compactMetadataSegments(meta)).toEqual(compactMetadataSegments(plain));
  });
});

// ── Every turn AFTER the switch, while the fallback's session is still live ──
//
// The gap: the turn that caused a fallback said so, and the next three turns in
// the same conversation said nothing — they named the fallback model and its
// lane as if that were the model the user had selected. The selection is
// deliberately untouched by a fallback, so nothing on the screen disagreed with
// anything, and nothing said why the named model was not the chosen one.

describe("the quieter notice a turn carries when it RAN ON a fallback session", () => {
  const session = {
    primaryModelName: "Qwen3 4B (NPU)",
    primaryLane: "qairt" as const,
  };
  const summary = {
    primaryModelName: "Qwen3 4B (NPU)",
    primaryLane: "qairt" as const,
    failureClass: "generation-failed-before-output" as const,
    reason: "the runtime produced no tokens",
  };

  it("is absent on an ordinary turn", () => {
    const meta = generationMetadataFromRun(cpuRun());
    expect("fallbackSession" in meta).toBe(false);
    expect(fallbackSessionNotice(meta)).toBeNull();
  });

  it("names the primary, and does not repeat the switch's warning wording", () => {
    const meta = generationMetadataFromRun(cpuRun(), { fallbackSession: session });
    expect(fallbackSessionNotice(meta)).toBe(
      "Fallback session active · primary Qwen3 4B (NPU) (QAIRT / NPU) · the CPU answered, which is slower",
    );
    // llama.cpp also runs on the GPU, and the short line says which it was.
    expect(["GPU", "12 layers on the GPU, the rest on the CPU", "CPU"].map((computeLabel) => shortComputeLabel({ ...meta, computeLabel })))
      .toEqual(["GPU", "GPU+CPU", "CPU"]);
    // The loud line belongs to the turn where the switch happened.
    expect(fallbackNotice(meta)).toBeNull();
    const rows = Object.fromEntries(generationMetadataRows(meta).map((r) => [r.label, r.value]));
    expect(rows["Fallback session"]).toMatch(/^yes/);
    expect(rows["Primary model"]).toBe("Qwen3 4B (NPU)");
    expect(rows["Primary lane"]).toBe("QAIRT / NPU");
    expect(rows["Fallback"]).toBeUndefined();
  });

  it("never appears beside the switch's own notice on one message", () => {
    // The turn that opened the fallback gets the full statement and nothing
    // else: two lines about one event read as two events.
    const meta = generationMetadataFromRun(cpuRun(), {
      fallback: summary,
      fallbackSession: session,
    });
    expect("fallbackSession" in meta).toBe(false);
    expect(fallbackNotice(meta)).not.toBeNull();
    expect(fallbackSessionNotice(meta)).toBeNull();
  });

  it("survives the round-trip and carries no serial", () => {
    const meta = generationMetadataFromRun(cpuRun(), { fallbackSession: session });
    const read = parseGenerationMetadata(serializeGenerationMetadata(meta));
    expect(read).toEqual(meta);
    expect(read!.fallbackSession).toEqual(session);
    expect(JSON.stringify(read)).not.toMatch(/serial/i);
  });

  it("leaves the compact metrics line alone", () => {
    expect(
      compactMetadataSegments(generationMetadataFromRun(cpuRun(), { fallbackSession: session })),
    ).toEqual(compactMetadataSegments(generationMetadataFromRun(cpuRun())));
  });
});

// ── Thread routing on a stored message ────────────────────────────────────

describe("a message names the routing it ran under", () => {
  const base = {
    v: 1, generatedAt: 1, backend: "geniex_llama_cpp", backendLabel: "Qualcomm GenieX / llama.cpp", computeLabel: "GPU",
  } as const;

  it("never reads as though the profile proposed the user's alternate", () => {
    const line = fallbackNotice({
      ...base,
      fallback: {
        primaryModelName: "Qwen3 4B QAIRT", primaryLane: "qairt", failureClass: "generation-failed-before-output",
        reason: "x", profileProposed: { modelName: "Qwen3 4B HiFi", lane: "htp" }, userChoice: "alternate",
      },
    } as never);
    expect(line).toBe(
      "Fallback used · primary Qwen3 4B QAIRT on QAIRT / NPU failed (generation-failed-before-output) · " +
        "profile proposed Qwen3 4B HiFi (llama / HTP NPU) · you chose this model for this thread",
    );
  });

  it("says when the failed model was the thread's own, and when the proposal was kept", () => {
    const line = fallbackNotice({
      ...base,
      fallback: {
        primaryModelName: "Qwen3 4B HiFi", primaryLane: "gpu", failureClass: "native-load-failed", reason: "x",
        profileProposed: { modelName: "Qwen3-1.7B", lane: "cpu" }, userChoice: "suggested", requestedBy: "thread-override",
      },
    } as never);
    expect(line).toBe("Fallback used · thread model Qwen3 4B HiFi on GPU failed (native-load-failed) · kept for this thread");
  });

  it("carries the thread model on every turn it applied to, and on none other", () => {
    const run = { purpose: "foreground", at: 1, backend: "geniex_llama_cpp", backendLabel: "GenieX", computeLabel: "GPU" } as const;
    const withThread = generationMetadataFromRun(run as never, { threadRouting: { targetLabel: "Qwen3 4B HiFi · GPU" } });
    expect(threadRoutingNotice(withThread)).toBe("Thread model · Qwen3 4B HiFi · GPU");
    expect(threadRoutingNotice(generationMetadataFromRun(run as never))).toBeNull();
    // Survives the storage round trip unchanged.
    expect(parseGenerationMetadata(serializeGenerationMetadata(withThread))?.threadRouting).toEqual({
      targetLabel: "Qwen3 4B HiFi · GPU",
    });
  });
});

describe("the thread line never names the wrong model as the thread's", () => {
  const meta = {
    v: 1, generatedAt: 1, backend: "llama_cpp", backendLabel: "llama.cpp", computeLabel: "CPU",
    modelName: "Qwen3-1.7B", threadRouting: { targetLabel: "Qwen3 4B HiFi · GPU" },
  } as const;
  const failed = {
    primaryModelName: "Qwen3 4B HiFi", primaryLane: "gpu", failureClass: "generation-failed-before-output", reason: "x",
  } as const;

  it("after a stall-recovery hop (C): recovery used Y, the thread is still set to X", () => {
    const line = threadRoutingNotice({ ...meta, fallback: { ...failed, requestedBy: "thread-override", recoveryHop: true } } as never);
    expect(line).toBe(
      "Recovery used Qwen3-1.7B · this thread is still set to Qwen3 4B HiFi · GPU — " +
        "change the thread model to keep using Qwen3-1.7B",
    );
  });

  it("on the turn a confirmation choice changed the thread's model, the fallback line says it instead", () => {
    const withChoice = { ...meta, fallback: { ...failed, userChoice: "alternate", profileProposed: { modelName: "X", lane: "htp" } } };
    expect(threadRoutingNotice(withChoice as never)).toBeNull();
    expect(fallbackNotice(withChoice as never)).toMatch(/you chose this model for this thread/);
  });

  it("an ordinary fallback of the thread's model keeps the plain thread line", () => {
    expect(threadRoutingNotice({ ...meta, fallback: { ...failed, requestedBy: "thread-override" } } as never)).toBe(
      "Thread model · Qwen3 4B HiFi · GPU",
    );
  });
});
