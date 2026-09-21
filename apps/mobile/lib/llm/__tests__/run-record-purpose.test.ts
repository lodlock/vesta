// A background pass must not be able to answer "what did my last turn do?".
//
// The regression this pins is not hypothetical. `recordRun` kept one slot, the
// memory-extraction pass runs after every substantive turn through the same
// engine and the same backend, and it therefore overwrote the turn the user had
// just read. On a real device that presented the extraction's two-token `[]`
// reply as the profile of a long visible answer, and cost a multi-day hunt for
// a GenieX profiling bug that did not exist.
//
// So these tests assert the ORDER that used to break it: foreground first,
// background second, background newer. If the slots ever merge again, the
// "leaves the foreground record standing" case fails.

import {
  recordRun,
  getLastRun,
  clearLastRun,
  type RunPurpose,
  type RunRecordInput,
} from "../run-record";

function run(
  purpose: RunPurpose,
  over: Partial<RunRecordInput> = {},
): RunRecordInput {
  return {
    purpose,
    backend: "geniex_llama_cpp",
    backendLabel: "Qualcomm GenieX / llama.cpp",
    computeLabel: "Hexagon HTP + CPU (hybrid)",
    modelName: "Qwen3-4B-Instruct-2507",
    artifactLabel: "GGUF Q4_0",
    ...over,
  };
}

beforeEach(() => clearLastRun());

describe("a background run cannot evict the turn", () => {
  it("leaves the foreground record standing when extraction follows it", () => {
    // Exactly the captured device sequence: the visible answer, then the
    // extraction's "[]" reply a moment later.
    const turn = run("foreground", { generatedTokens: 96, generatedChars: 412 });
    const extraction = run("extraction", {
      generatedTokens: 2,
      generatedChars: 2,
      stopReason: "eos",
    });

    recordRun(turn);
    recordRun(extraction);

    expect(getLastRun("foreground")).toMatchObject(turn);
    expect(getLastRun("extraction")).toMatchObject(extraction);
    // The default is what the diagnostics screen reads.
    expect(getLastRun()).toMatchObject(turn);
  });

  it("keeps the extraction record rather than discarding it", () => {
    const extraction = run("extraction", { generatedTokens: 2 });
    recordRun(extraction);
    expect(getLastRun("extraction")).toMatchObject(extraction);
    // ...and it still does not stand in for a turn that never happened.
    expect(getLastRun("foreground")).toBeNull();
  });

  it("keeps the benchmark slot apart from both", () => {
    const turn = run("foreground", { generatedTokens: 96 });
    const bench = run("benchmark", { generatedTokens: 8 });
    recordRun(turn);
    recordRun(bench);
    expect(getLastRun("foreground")).toMatchObject(turn);
    expect(getLastRun("benchmark")).toMatchObject(bench);
  });

  it("still lets a newer run of the SAME purpose replace the older one", () => {
    const first = run("foreground", { generatedTokens: 10 });
    const second = run("foreground", { generatedTokens: 20 });
    recordRun(first);
    recordRun(second);
    expect(getLastRun("foreground")).toMatchObject(second);
  });

  it("forgets every purpose on clear, not just the default one", () => {
    recordRun(run("foreground"));
    recordRun(run("extraction"));
    recordRun(run("benchmark"));
    clearLastRun();
    expect(getLastRun("foreground")).toBeNull();
    expect(getLastRun("extraction")).toBeNull();
    expect(getLastRun("benchmark")).toBeNull();
  });
});
