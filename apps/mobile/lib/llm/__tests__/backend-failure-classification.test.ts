// What a real backend failure is classified as, from the evidence it carries.
//
// Every input below is a REPRESENTATIVE REAL SHAPE, not a convenient one:
//
//   • a React Native promise rejection is built the way the bridge builds one
//     — an `Error` with the reject code on `.code` — and every code used is
//     asserted, further down, to exist as a throw site in
//     `native/android-npu/LodnarbNpuModule.kt`;
//   • a llama.rn failure is a BARE STRING, because `cpp/jsi/JSIUtils.cpp`
//     rejects with `jsi::String::createFromUtf8(rt, e.what())` and not with an
//     Error — and every literal used is asserted to exist in the pinned
//     llama.rn sources.
//
// So these tests do not require a corrupted model, a device, or a backend that
// has been persuaded to fail. They require the error shapes to be what the two
// runtimes actually produce, which is a thing a test can check.

import fs from "fs";
import path from "path";
import {
  CLASSIFIED_GENIEX_CODES,
  CLASSIFIED_LLAMA_RN_MESSAGES,
  adapterRefusal,
  classifyBackendFailure,
  readNativeFailure,
  type FailureOperation,
  type NativeFailureEvidence,
} from "../backend-failure-classification";
import { fallbackFailureDecision } from "../../models/fallback-execution-contract";
import type { FallbackFailureClass } from "../../models/fallback-execution-contract";
import type { ModelBackendId } from "../../models/types";

const root = path.resolve(__dirname, "../../..");

/** A promise rejection as React Native delivers one to JavaScript. */
function rejection(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function classify(
  backend: ModelBackendId,
  operation: FailureOperation,
  thrown: unknown,
) {
  return classifyBackendFailure(readNativeFailure(thrown, { backend, operation }));
}

/** Eligibility for a zero-output failure of this class, from the contract. */
function eligibleWithZeroOutput(kind: FallbackFailureClass): boolean {
  return fallbackFailureDecision({ kind, reason: "r" }, "none").allowed;
}

describe("reading a thrown value", () => {
  it("keeps a bridge rejection's code and labels the shape", () => {
    const evidence = readNativeFailure(
      rejection("NPU_LOAD_FAILED", "qwen3::makePipeline failed"),
      { backend: "qualcomm_npu", operation: "load" },
    );
    expect(evidence).toEqual<NativeFailureEvidence>({
      backend: "qualcomm_npu",
      operation: "load",
      nativeCode: "NPU_LOAD_FAILED",
      message: "qwen3::makePipeline failed",
      shape: "rejection-with-code",
    });
  });

  it("labels a bare string, which is the only thing llama.rn's JSI layer throws", () => {
    expect(
      readNativeFailure("Context is full", { backend: "llama_cpp", operation: "generate" }),
    ).toMatchObject({ nativeCode: null, message: "Context is full", shape: "string" });
  });

  it("keeps an Error with no code apart from one with a code", () => {
    expect(
      readNativeFailure(new Error("plain"), { backend: "llama_cpp", operation: "load" }).shape,
    ).toBe("error");
    // A blank or whitespace code is not a code: it would match no row and
    // would make `nativeCode` print as an empty string in diagnostics.
    expect(
      readNativeFailure(rejection("   ", "blank"), {
        backend: "qualcomm_npu",
        operation: "load",
      }).nativeCode,
    ).toBeNull();
  });

  it("never throws on a value that is not an error at all", () => {
    for (const thrown of [undefined, null, 42, { nope: true }]) {
      const evidence = readNativeFailure(thrown, {
        backend: "qualcomm_npu",
        operation: "generate",
      });
      expect(evidence.shape).toBe("other");
      expect(classifyBackendFailure(evidence).recognised).toBe(false);
    }
  });
});

// ── The GenieX matrix ────────────────────────────────────────────────────

interface Row {
  code: string;
  operation: FailureOperation;
  message?: string;
  kind: FallbackFailureClass;
  eligible: boolean;
  recognised: boolean;
}

/**
 * Every GenieX code a generation attempt can reach, with its verdict.
 *
 * `eligible` is what the CONTRACT says for that class with confirmed zero
 * output — asserted against `fallbackFailureDecision` rather than written down
 * twice, so this table cannot claim an eligibility the contract does not give.
 */
const GENIEX_MATRIX: Row[] = [
  // Whole-lane faults: the runtime or the plugin is not there.
  { code: "NPU_UNAVAILABLE", operation: "load", kind: "backend-unavailable", eligible: true, recognised: true },
  { code: "NPU_LLAMA_CPP_PLUGIN_MISSING", operation: "load", kind: "backend-unavailable", eligible: true, recognised: true },
  // Payload and compatibility.
  { code: "NPU_MODEL_MISSING", operation: "load", kind: "native-load-failed", eligible: true, recognised: true },
  { code: "NPU_WRONG_RUNTIME", operation: "load", kind: "compatibility-refused", eligible: true, recognised: true },
  { code: "NPU_LOAD_FAILED", operation: "load", kind: "native-load-failed", eligible: true, recognised: true },
  { code: "NPU_LLAMA_CPP_LOAD_FAILED", operation: "load", kind: "native-load-failed", eligible: true, recognised: true },
  // Recognised AND terminal: the shared wrapper is still held, and every lane
  // creates its session through that one wrapper.
  { code: "NPU_CLEANUP_FAILED", operation: "load", kind: "unknown", eligible: false, recognised: true },
  // Generation.
  { code: "NPU_NOT_LOADED", operation: "generate", kind: "backend-unavailable", eligible: true, recognised: true },
  { code: "NPU_TEMPLATE_FAILED", operation: "generate", kind: "request-invalid", eligible: false, recognised: true },
  {
    code: "NPU_GENERATE_FAILED",
    operation: "generate",
    message: "LLM generate failed: Text generation failed",
    kind: "generation-failed-before-output",
    eligible: true,
    recognised: true,
  },
  // The same code, refined by the SDK's own prefill-refusal sentence.
  {
    code: "NPU_GENERATE_FAILED",
    operation: "generate",
    message: "LLM generate failed: Input prompt too long",
    kind: "request-invalid",
    eligible: false,
    recognised: true,
  },
  // And by the mid-decode one, where a partial answer exists by definition.
  {
    code: "NPU_GENERATE_FAILED",
    operation: "generate",
    message: "LLM generate failed: Context length exceeded",
    kind: "generation-failed-after-output",
    eligible: false,
    recognised: true,
  },
  // Recognised AND terminal: the session still holds unaccounted tokens.
  { code: "NPU_RESET_FAILED", operation: "session-reset", kind: "unknown", eligible: false, recognised: true },
];

describe.each(["qualcomm_npu", "geniex_llama_cpp"] as const)(
  "the GenieX code vocabulary on %s",
  (backend) => {
    it.each(GENIEX_MATRIX)(
      "$code during $operation → $kind (eligible: $eligible)",
      ({ code, operation, message, kind, eligible, recognised }) => {
        const result = classify(backend, operation, rejection(code, message ?? "native said so"));
        expect(result.kind).toBe(kind);
        expect(result.recognised).toBe(recognised);
        expect(result.source).toBe("native-code");
        expect(result.nativeCode).toBe(code);
        expect(result.rationale.length).toBeGreaterThan(20);
        // The table's `eligible` column is the contract's answer, not a second
        // opinion about it.
        expect(eligibleWithZeroOutput(result.kind)).toBe(eligible);
      },
    );
  },
);

describe("what the GenieX table refuses to do", () => {
  it("does not carry a load row's class onto an operation it was never seen on", () => {
    // `NPU_MODEL_MISSING` from a generate call is a shape this build has no
    // account of, so it is unrecognised rather than given the load verdict.
    const result = classify("qualcomm_npu", "generate", rejection("NPU_MODEL_MISSING", "gone"));
    expect(result).toMatchObject({ kind: "unknown", recognised: false, source: "unrecognised" });
  });

  it("classifies nothing from a message when no code was carried", () => {
    // The exact sentence that refines NPU_GENERATE_FAILED, arriving with no
    // code at all. A classifier that read messages generally would call this
    // `request-invalid`; this one leaves it unrecognised.
    const result = classify(
      "qualcomm_npu",
      "generate",
      new Error("LLM generate failed: Input prompt too long"),
    );
    expect(result).toMatchObject({ kind: "unknown", recognised: false });
  });

  it("leaves an unknown code unrecognised, and says so in the rationale", () => {
    const result = classify(
      "geniex_llama_cpp",
      "generate",
      rejection("NPU_SOMETHING_NEW", "a future SDK"),
    );
    expect(result).toMatchObject({ kind: "unknown", recognised: false, source: "unrecognised" });
    expect(result.rationale).toContain("NPU_SOMETHING_NEW");
    expect(result.nativeCode).toBe("NPU_SOMETHING_NEW");
  });

  it("never classifies a model-hub code, which no generation attempt can reach", () => {
    for (const code of [
      "NPU_PULL_FAILED",
      "NPU_PULL_CANCELED",
      "NPU_IMPORT_FAILED",
      "NPU_BUNDLE_FAILED",
      "NPU_REMOVE_FAILED",
      "NPU_CHIPSET_FAILED",
    ]) {
      expect(CLASSIFIED_GENIEX_CODES).not.toContain(code);
      expect(classify("qualcomm_npu", "load", rejection(code, "hub")).recognised).toBe(false);
    }
  });
});

// ── The llama.rn matrix ──────────────────────────────────────────────────

const LLAMA_RN_MATRIX: {
  message: string;
  operation: FailureOperation;
  kind: FallbackFailureClass;
  eligible: boolean;
}[] = [
  { message: "Failed to load model", operation: "load", kind: "native-load-failed", eligible: true },
  { message: "Context limit reached", operation: "load", kind: "unknown", eligible: false },
  { message: "Context not found", operation: "generate", kind: "unknown", eligible: false },
  { message: "Context was released", operation: "generate", kind: "unknown", eligible: false },
  { message: "Context is busy", operation: "generate", kind: "unknown", eligible: false },
  { message: "Completion not initialized", operation: "generate", kind: "unknown", eligible: false },
  { message: "Failed to initialize sampling", operation: "generate", kind: "unknown", eligible: false },
  { message: "Context is full", operation: "generate", kind: "request-invalid", eligible: false },
  { message: "Prompt is required", operation: "generate", kind: "request-invalid", eligible: false },
];

describe("the llama.rn literal vocabulary", () => {
  it.each(LLAMA_RN_MATRIX)(
    '"$message" during $operation → $kind (eligible: $eligible)',
    ({ message, operation, kind, eligible }) => {
      // Thrown as a bare string, which is what the JSI layer rejects with.
      const result = classify("llama_cpp", operation, message);
      expect(result.kind).toBe(kind);
      expect(result.recognised).toBe(true);
      expect(result.source).toBe("pinned-runtime-message");
      expect(eligibleWithZeroOutput(result.kind)).toBe(eligible);
    },
  );

  it("matches the whole value, never a substring of a longer message", () => {
    // RNLlamaJSI.cpp:1018 forwards an arbitrary prompt-loading error through
    // `e.what()`. A message that merely MENTIONS a known literal must not
    // inherit its class — the eligible `native-load-failed` row is the one
    // that would be worst to acquire this way.
    for (const message of [
      "Failed to load model info",
      "tokenizer: Failed to load model",
      "Context is full because the media prompt was too large",
      "  Context is full",
    ]) {
      expect(classify("llama_cpp", "generate", message).recognised).toBe(false);
      expect(classify("llama_cpp", "load", message).recognised).toBe(false);
    }
  });

  it("is case-sensitive, because the literals are", () => {
    expect(classify("llama_cpp", "load", "failed to load model").recognised).toBe(false);
  });

  it("does not apply a llama.rn literal to a GenieX lane, or the reverse", () => {
    expect(classify("qualcomm_npu", "generate", "Context is full").recognised).toBe(false);
    expect(
      classify("llama_cpp", "generate", rejection("NPU_GENERATE_FAILED", "x")).recognised,
    ).toBe(false);
  });

  it("ignores a code if llama.rn ever grows one, rather than guessing from it", () => {
    // Defensive: this lane is classified by literal. A future llama.rn that
    // rejected with a code would arrive unrecognised, which is terminal and
    // visible, rather than being matched against the GenieX table.
    expect(
      classify("llama_cpp", "load", rejection("EUNSPECIFIED", "Failed to load model")).kind,
    ).toBe("native-load-failed");
  });
});

// ── Classes this layer must never produce ────────────────────────────────

describe("classes no evidence in this build supports", () => {
  const everyInput: { backend: ModelBackendId; operation: FailureOperation; thrown: unknown }[] = [
    ...CLASSIFIED_GENIEX_CODES.flatMap((code) =>
      (["load", "generate", "session-reset"] as FailureOperation[]).flatMap((operation) =>
        (["qualcomm_npu", "geniex_llama_cpp"] as ModelBackendId[]).map((backend) => ({
          backend,
          operation,
          thrown: rejection(code, "native said so"),
        })),
      ),
    ),
    ...CLASSIFIED_LLAMA_RN_MESSAGES.flatMap((message) =>
      (["load", "generate", "session-reset"] as FailureOperation[]).map((operation) => ({
        backend: "llama_cpp" as ModelBackendId,
        operation,
        thrown: message,
      })),
    ),
  ];

  it.each([
    // No backend reports memory pressure or an OOM code, so nothing may claim
    // one. llama.rn's "Context limit reached" is an exact resource signal and
    // is deliberately NOT relabelled as this.
    "resource-exhausted",
    // The compute alias is validated in Kotlin before the FFI, and a device
    // that cannot honour an admitted alias reports nothing.
    "compute-unavailable",
    // Cancellation RESOLVES on all three lanes; it never arrives as a failure.
    "user-cancelled",
    // Output quality is not a backend failure.
    "malformed-output",
    // A guard refusal never reaches a backend adapter.
    "policy-guard-refused",
  ] as FallbackFailureClass[])("never produces %s", (forbidden) => {
    for (const input of everyInput) {
      expect(classifyBackendFailure(readNativeFailure(input.thrown, input))).not.toMatchObject({
        kind: forbidden,
      });
    }
  });

  it("produces at least one eligible class, or the whole layer is decorative", () => {
    const kinds = new Set(
      everyInput.map((input) => classifyBackendFailure(readNativeFailure(input.thrown, input)).kind),
    );
    expect([...kinds].some((kind) => eligibleWithZeroOutput(kind))).toBe(true);
  });
});

describe("an adapter's own refusal", () => {
  it("is marked as a refusal, with the class the adapter stated", () => {
    expect(adapterRefusal("compatibility-refused", "the lane refused it")).toEqual({
      kind: "compatibility-refused",
      source: "adapter-refusal",
      recognised: true,
      rationale: "the lane refused it",
      nativeCode: null,
    });
  });
});

// ── The native sources these tables are read from ────────────────────────
//
// The brief's requirement is that known native messages be documented AND
// tested. These two tests are the "tested" half: they read the actual sources
// the tables were built from, so a code that is renamed in Kotlin or a literal
// reworded by a llama.rn upgrade fails here instead of silently becoming
// unrecognised on a device.

describe("every classified signal exists in the source it was read from", () => {
  it("names only reject codes that LodnarbNpuModule actually throws", () => {
    const kotlin = fs.readFileSync(
      path.join(root, "native/android-npu/LodnarbNpuModule.kt"),
      "utf8",
    );
    expect(CLASSIFIED_GENIEX_CODES.length).toBeGreaterThan(0);
    for (const code of CLASSIFIED_GENIEX_CODES) {
      expect(kotlin).toContain(`"${code}"`);
    }
  });

  it("names only literals the pinned llama.rn throws", () => {
    // Read from node_modules on purpose: the claim being checked is about the
    // PINNED dependency's own source, which is the only thing that makes exact
    // message matching sound for a runtime that carries no codes.
    const sources = [
      "node_modules/llama.rn/cpp/jsi/RNLlamaJSI.cpp",
      "node_modules/llama.rn/src/index.ts",
    ].map((file) => fs.readFileSync(path.join(root, file), "utf8"));
    expect(CLASSIFIED_LLAMA_RN_MESSAGES.length).toBeGreaterThan(0);
    for (const message of CLASSIFIED_LLAMA_RN_MESSAGES) {
      // Either quote style: the C++ throws use double quotes, the one literal
      // thrown from llama.rn's own JS layer ("Prompt is required") uses single.
      const quoted = [`"${message}"`, `'${message}'`];
      expect(
        sources.some((source) => quoted.some((form) => source.includes(form))),
      ).toBe(true);
    }
  });

  it("stays pure: no clock, no I/O, no lazy require", () => {
    const source = fs.readFileSync(
      path.join(root, "lib/llm/backend-failure-classification.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/\b(?:fetch|setTimeout|setInterval|require)\s*\(|Date\.now\(|Math\.random\(/);
    const valueImports = [...source.matchAll(/^import (?!type\b)[\s\S]*?from "([^"]+)";/gm)];
    // `npu-errors` is a pure table module, and importing its two context
    // predicates is what keeps those two sentences defined once.
    expect(valueImports.map((m) => m[1])).toEqual(["../models/npu-errors"]);
  });
});
