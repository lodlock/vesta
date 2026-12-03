// What the diagnostics sampler section says, and what it must never say.
//
// Two failures are the reason the module exists, and both are asserted here
// rather than left to a reviewer:
//
//   * Claiming a runtime honoured a value. Nothing in this build reports an
//     applied sampler back, so every rendering is about the REQUEST.
//   * Printing a default where a value is absent. On a repeat-penalty row the
//     difference between "1.1 was sent" and "nothing was sent, 1.0 applied" is
//     the entire difference between `docs/BUGS.md` #53 and its fix.

import {
  SAMPLING_ATTESTATION_NOTE,
  samplingLimitNote,
  samplingLines,
  samplingReportLines,
} from "../sampling-report";
import { requestedSampling } from "../../llm/sampling";

const row = (lane: Parameters<typeof samplingLines>[0], label: string) =>
  samplingLines(lane, sent(lane)).find((l) => l.label.startsWith(label));

const sent = (lane: Parameters<typeof requestedSampling>[0]) =>
  requestedSampling(lane, {
    temperature: 0.7,
    topP: 0.95,
    penaltyRepeat: 1.1,
    penaltyLastN: 256,
  });

describe("nothing is presented as attested", () => {
  it("has a note that says the values are requested, not honoured", () => {
    expect(SAMPLING_ATTESTATION_NOTE).toMatch(/requested, not attested/i);
    expect(SAMPLING_ATTESTATION_NOTE).toMatch(/sent/i);
  });

  it("labels the pasted report's line as a request", () => {
    const [line] = samplingReportLines("qualcomm_npu", sent("qualcomm_npu"));
    expect(line).toContain("not attested");
  });

  it("renders nothing at all for a record that carries no sampling", () => {
    expect(samplingLines("llama_cpp", undefined)).toEqual([]);
    expect(samplingReportLines("llama_cpp", undefined)).toEqual([]);
  });
});

describe("the repeat-penalty row", () => {
  it("shows the sent value on every lane", () => {
    for (const lane of ["llama_cpp", "qualcomm_npu", "geniex_llama_cpp"] as const) {
      expect(row(lane, "Repeat penalty")!.value).toBe("1.1");
    }
  });

  // The row is always drawn, because its absence is the thing being
  // investigated. "not sent" is the honest rendering of an absent request —
  // never "1.0", which LODNARB did not send even though it is what applies.
  it("says it was not sent rather than printing the runtime's default", () => {
    const line = samplingLines(
      "qualcomm_npu",
      requestedSampling("qualcomm_npu", {}),
    ).find((l) => l.label.startsWith("Repeat penalty"))!;
    expect(line.value).toBe("not sent (runtime default)");
    expect(line.value).not.toContain("1.0");
  });

  it("qualifies the label on the lane where the control is approximate", () => {
    expect(row("qualcomm_npu", "Repeat penalty")!.label).toContain("approx");
    expect(row("geniex_llama_cpp", "Repeat penalty")!.label).not.toContain("approx");
    expect(row("llama_cpp", "Repeat penalty")!.label).not.toContain("approx");
  });
});

describe("the repeat-window row", () => {
  it("is drawn on llama.rn, which has one", () => {
    expect(row("llama_cpp", "Repeat window")!.value).toBe("last 256 tokens");
  });

  // Absent rather than "not sent": there is no parameter for it on either
  // GenieX lane, and "not sent" would read as a choice LODNARB made.
  it("is absent on both GenieX lanes", () => {
    for (const lane of ["qualcomm_npu", "geniex_llama_cpp"] as const) {
      expect(row(lane, "Repeat window")).toBeUndefined();
    }
  });
});

describe("the stop-sequence row", () => {
  it("is a count on a lane that can match them", () => {
    expect(row("llama_cpp", "Stop sequences")!.value).toBe("0");
    expect(row("geniex_llama_cpp", "Stop sequences")!.value).toBe("0");
  });

  // QAIRT's generate REFUSES a stop list outright, so a bare "0" there would
  // read as "we sent none" when the truth is "we could not".
  it("says QAIRT does not support them, rather than reporting zero", () => {
    expect(row("qualcomm_npu", "Stop sequences")!.value).toBe(
      "not supported by this runtime",
    );
  });
});

describe("the limit note", () => {
  it("is absent on llama.rn, which lacks nothing", () => {
    expect(samplingLimitNote("llama_cpp")).toBeNull();
  });

  it("names the window on the GenieX llama.cpp lane", () => {
    const note = samplingLimitNote("geniex_llama_cpp")!;
    expect(note).toContain("repeat window");
    expect(note).not.toContain("stop sequences");
  });

  it("names both on QAIRT", () => {
    const note = samplingLimitNote("qualcomm_npu")!;
    expect(note).toContain("repeat window");
    expect(note).toContain("stop sequences");
  });
});
