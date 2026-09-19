// Telling the two QAIRT context failures apart, from the only evidence there is.
//
// The numeric code never reaches JavaScript. `llm_bridge_jni.cpp` throws
// `"LLM generate failed: %s"` with `geniex_get_error_message(code)` and nothing
// else, so Kotlin receives a sentence; the `ErrorCode[-200103](…)` form is a
// log formatter, not part of the exception. Matching the sentence is sound
// because these strings are a fixed switch in the SDK's own `error.cpp`, not
// runtime-assembled prose.
//
// The distinction matters because the two failures want opposite handling:
// one is recoverable by resetting and retrying, the other has already produced
// a partial answer and resetting helps only the next turn.

import {
  isPromptTooLong,
  isContextLengthExceeded,
  describeContextFailure,
  PROMPT_TOO_LONG_RC,
  CONTEXT_LENGTH_RC,
} from "../npu-errors";

describe("prompt-too-long classification", () => {
  it("recognises the SDK's own wording, as the JNI throws it", () => {
    expect(
      isPromptTooLong(new Error("LLM generate failed: Input prompt too long")),
    ).toBe(true);
  });

  it("is case-insensitive, since the banner and the log differ in case", () => {
    expect(isPromptTooLong(new Error("input prompt too long"))).toBe(true);
  });

  it("accepts a bare string, which is what a rejected bridge promise carries", () => {
    expect(isPromptTooLong("LLM generate failed: Input prompt too long")).toBe(
      true,
    );
  });

  it("does not fire on the mid-decode failure, which needs different handling", () => {
    expect(
      isPromptTooLong(new Error("LLM generate failed: Context length exceeded")),
    ).toBe(false);
  });

  it("does not fire on an unrelated generation failure", () => {
    expect(
      isPromptTooLong(new Error("LLM generate failed: Text generation failed")),
    ).toBe(false);
  });

  it("survives a null or undefined error without throwing", () => {
    expect(isPromptTooLong(null)).toBe(false);
    expect(isPromptTooLong(undefined)).toBe(false);
  });
});

describe("context-length classification", () => {
  it("recognises the mid-decode failure", () => {
    expect(
      isContextLengthExceeded(
        new Error("LLM generate failed: Context length exceeded"),
      ),
    ).toBe(true);
  });

  it("does not fire on the prefill refusal", () => {
    expect(
      isContextLengthExceeded(new Error("Input prompt too long")),
    ).toBe(false);
  });
});

describe("the codes themselves", () => {
  it("records the values from geniex.h at the pinned version", () => {
    // Verified against GenieX v0.6.1's sdk/include/geniex.h. -200102 does not
    // exist in that enum; the context-length code is in the tokenization
    // block, not the generation one, which is exactly the sort of thing a
    // constant should stop a reader from having to remember.
    expect(PROMPT_TOO_LONG_RC).toBe(-200103);
    expect(CONTEXT_LENGTH_RC).toBe(-200004);
  });
});

describe("describeContextFailure", () => {
  it("tells the user what will happen next, not just what broke", () => {
    const message = describeContextFailure(new Error("Input prompt too long"));

    expect(message).toMatch(/context window/i);
    // The recovery is automatic; saying so is the difference between a bug
    // report and a shrug.
    expect(message).toMatch(/retrying|trimmed/i);
  });

  it("says the reply may be cut short when the wall was hit mid-answer", () => {
    const message = describeContextFailure(
      new Error("Context length exceeded"),
    );

    expect(message).toMatch(/cut short/i);
  });

  it("returns null for anything else, rather than guessing", () => {
    expect(describeContextFailure(new Error("Model loading failed"))).toBeNull();
  });
});
