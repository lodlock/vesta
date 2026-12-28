// The per-lane sampler support table, and the filtering it performs.
//
// Pure. The point of `requestedSampling` is that a control a lane cannot carry
// cannot be REPORTED either, however the caller's options happened to arrive —
// the options bag is shared across lanes, so llama.rn's `penaltyLastN` is
// present in the object a GenieX backend is handed, and printing it there would
// describe a request no native argument could express.
//
// Every claim in `SAMPLER_SUPPORT` is traceable to GenieX 0.6.1 source, cited
// in that module's header. These cases pin the conclusions so a later edit to
// the table is a decision rather than a drift.

import {
  SAMPLER_SUPPORT,
  requestedSampling,
  samplerControlSupported,
  type SamplerControl,
} from "../sampling";

const CONTROLS: SamplerControl[] = [
  "temperature",
  "topP",
  "topK",
  "minP",
  "seed",
  "penaltyRepeat",
  "penaltyLastN",
  "stopSequences",
];

/** Everything a caller could possibly have set. */
const everything = {
  temperature: 0.5,
  topP: 0.9,
  topK: 40,
  minP: 0.05,
  seed: 7,
  penaltyRepeat: 1.1,
  penaltyLastN: 256,
  stopSequences: ["</tool_call>", "<|im_end|>"],
};

describe("the support table", () => {
  it("has an answer for every lane and every control", () => {
    for (const lane of ["llama_cpp", "qualcomm_npu", "geniex_llama_cpp", "bigmoe"] as const) {
      for (const control of CONTROLS) {
        expect(SAMPLER_SUPPORT[lane][control]).toMatch(
          /^(exact|approximate|unsupported)$/,
        );
      }
    }
  });

  // llama.rn drives llama.cpp's sampler directly through `completion`, so every
  // control LODNARB has is the same field upstream names.
  it("says llama.rn carries all of them exactly", () => {
    for (const control of CONTROLS) {
      expect(SAMPLER_SUPPORT.llama_cpp[control]).toBe("exact");
    }
  });

  // `build_sampling_params` sets `s.penalty_repeat` from
  // `cfg->repetition_penalty` — literally the field llama.rn sets, through the
  // same `common_sampler_init`. Nothing here is approximate.
  it("says the GenieX llama.cpp lane carries the repeat penalty exactly", () => {
    expect(SAMPLER_SUPPORT.geniex_llama_cpp.penaltyRepeat).toBe("exact");
  });

  // Genie's own sampler, reached through `apply_sampler_config`. Same >1.0
  // convention and same 1.0-is-off default, different implementation and a
  // window the context bundle chose.
  it("says QAIRT carries the repeat penalty only approximately", () => {
    expect(SAMPLER_SUPPORT.qualcomm_npu.penaltyRepeat).toBe("approximate");
  });

  // `geniex_SamplerConfig` has no last-N member at all: the llama.cpp plugin
  // leaves `penalty_last_n` at llama.cpp's default and the QAIRT plugin takes
  // it from the bundle's `dialog.sampler` block only.
  it("says neither GenieX lane has a penalty WINDOW", () => {
    expect(SAMPLER_SUPPORT.geniex_llama_cpp.penaltyLastN).toBe("unsupported");
    expect(SAMPLER_SUPPORT.qualcomm_npu.penaltyLastN).toBe("unsupported");
  });

  // `QairtLlm::generate` returns GENIEX_ERROR_COMMON_PARAM_NOT_SUPPORTED for a
  // non-empty stop list, so this is a failed generation rather than a degraded
  // one. The GenieX llama.cpp lane does match stops, but against ONE
  // detokenized token (`strcmp(token_buf, s)`), so a multi-token sequence
  // llama.rn would catch never fires.
  it("says QAIRT refuses stop sequences and the other GenieX lane approximates", () => {
    expect(SAMPLER_SUPPORT.qualcomm_npu.stopSequences).toBe("unsupported");
    expect(SAMPLER_SUPPORT.geniex_llama_cpp.stopSequences).toBe("approximate");
  });
});

describe("samplerControlSupported", () => {
  it("is true for exact and approximate, false only for unsupported", () => {
    expect(samplerControlSupported("geniex_llama_cpp", "penaltyRepeat")).toBe(true);
    expect(samplerControlSupported("qualcomm_npu", "penaltyRepeat")).toBe(true);
    expect(samplerControlSupported("qualcomm_npu", "stopSequences")).toBe(false);
    expect(samplerControlSupported("geniex_llama_cpp", "penaltyLastN")).toBe(false);
  });
});

describe("requestedSampling drops what a lane cannot carry", () => {
  it("keeps everything on llama.rn", () => {
    expect(requestedSampling("llama_cpp", everything)).toEqual({
      temperature: 0.5,
      topP: 0.9,
      topK: 40,
      minP: 0.05,
      seed: 7,
      penaltyRepeat: 1.1,
      penaltyLastN: 256,
      stopSequenceCount: 2,
    });
  });

  // The structural guarantee: for EVERY unsupported control on EVERY lane, a
  // caller value is absent from the report. Written as a sweep rather than
  // per-case so a new control or a new lane cannot be added without it.
  it("omits every unsupported control on every lane, even when supplied", () => {
    for (const lane of ["llama_cpp", "qualcomm_npu", "geniex_llama_cpp", "bigmoe"] as const) {
      const out = requestedSampling(lane, everything) as unknown as Record<string, unknown>;
      for (const control of CONTROLS) {
        if (SAMPLER_SUPPORT[lane][control] !== "unsupported") continue;
        if (control === "stopSequences") {
          // Not an omission but a zero: the count is always present, because
          // "none were sent" is itself the measurement a loop report needs.
          expect(out.stopSequenceCount).toBe(0);
        } else {
          expect(control in out).toBe(false);
        }
      }
    }
  });

  it("reports the QAIRT request as a penalty and nothing else", () => {
    expect(requestedSampling("qualcomm_npu", everything)).toEqual({
      temperature: 0.5,
      topP: 0.9,
      topK: 40,
      seed: 7,
      penaltyRepeat: 1.1,
      stopSequenceCount: 0,
    });
  });

  it("reports the GenieX llama.cpp request without the window", () => {
    expect(requestedSampling("geniex_llama_cpp", everything)).toEqual({
      temperature: 0.5,
      topP: 0.9,
      topK: 40,
      minP: 0.05,
      seed: 7,
      penaltyRepeat: 1.1,
      stopSequenceCount: 2,
    });
  });

  // An absent control must stay absent rather than become an explicit
  // `undefined`: a reader of this shape asks `"penaltyRepeat" in sampling`, and
  // that question answers differently for the two.
  it("leaves a key out entirely when the caller sent nothing", () => {
    const out = requestedSampling("llama_cpp", {}) as unknown as Record<string, unknown>;
    expect(out).toEqual({ stopSequenceCount: 0 });
    for (const control of CONTROLS) {
      if (control === "stopSequences") continue;
      expect(control in out).toBe(false);
    }
  });

  // 1.0 is llama.cpp's "off" and 0 is GenieX's "defer" sentinel. Neither is
  // "unset", and neither may be dropped by a falsiness check.
  it("keeps a zero and a 1.0, which are values and not absences", () => {
    const out = requestedSampling("llama_cpp", {
      temperature: 0,
      penaltyRepeat: 1.0,
      penaltyLastN: 0,
    });
    expect(out.temperature).toBe(0);
    expect(out.penaltyRepeat).toBe(1.0);
    expect(out.penaltyLastN).toBe(0);
  });

  it("counts an empty stop list as zero rather than omitting the count", () => {
    expect(requestedSampling("llama_cpp", { stopSequences: [] }).stopSequenceCount)
      .toBe(0);
  });
});
