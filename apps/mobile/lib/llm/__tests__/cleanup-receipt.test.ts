// Authoritative teardown receipts: what counts as proof, and what does not.
//
// The defect this file locks down was a chain of three silences, each of which
// turned a failed native teardown into an apparent success:
//
//   1. `LodnarbNpuModule.releaseLlm()` caught a failed `destroy()`/`close()`,
//      logged it at WARN, and nulled `llm` anyway.
//   2. both GenieX backends cleared `loadedRef` in a `finally`.
//   3. `llm-engine.releaseAll()` wrapped each backend unload in `.catch(() => {})`.
//
// So the assertions here are mostly NEGATIVE: a layer that says nothing must
// not be read as a layer that said yes. The positive cases exist to prove the
// gate is not simply closed.

import {
  cleanupAuthorization,
  cleanupReceipt,
  deriveCleanup,
  describeSession,
  issueSessionSerial,
  parseNativeTeardown,
  receiptAppliesToSession,
  unattemptedTeardown,
  __resetSessionSerialsForTests,
  type LoadedSessionIdentity,
  type NativeTeardownReport,
} from "../cleanup-receipt";
import { releasedTeardown, failedTeardown, unprovenTeardown } from "./teardown-fixtures";

beforeEach(() => {
  __resetSessionSerialsForTests();
});

function session(over: Partial<LoadedSessionIdentity> = {}): LoadedSessionIdentity {
  return {
    serial: issueSessionSerial(),
    backend: "geniex_llama_cpp",
    modelId: "188f5b6f-2579-4321-ad41-e315059beb4c",
    installationKey: "key-1",
    filePath: "file:///data/geniex/hifi/model.gguf",
    computeUnit: "npu",
    loadFingerprint: "geniex:npu:4096",
    loadedAt: 1_700_000_000_000,
    ...over,
  };
}

describe("authoritative release", () => {
  it("is the native ownership answer, for every compute mode", () => {
    // QAIRT, then GenieX HTP/GPU/CPU/hybrid, then ordinary llama.cpp CPU. Each
    // lane reports through its own path, and a release is a release in all of
    // them — the point of enumerating them is that none is special-cased into
    // passing on weaker evidence than the others.
    const lanes: { backend: LoadedSessionIdentity["backend"];
      unit: LoadedSessionIdentity["computeUnit"]; proof: NativeTeardownReport["proof"] }[] = [
      { backend: "qualcomm_npu", unit: "npu", proof: "native-ownership" },
      { backend: "geniex_llama_cpp", unit: "npu", proof: "native-ownership" },
      { backend: "geniex_llama_cpp", unit: "gpu", proof: "native-ownership" },
      { backend: "geniex_llama_cpp", unit: "cpu", proof: "native-ownership" },
      { backend: "geniex_llama_cpp", unit: "hybrid", proof: "native-ownership" },
      { backend: "llama_cpp", unit: "cpu", proof: "runtime-release" },
    ];
    for (const lane of lanes) {
      const s = session({ backend: lane.backend, computeUnit: lane.unit });
      const receipt = cleanupReceipt({
        backend: lane.backend,
        session: s,
        requestedAt: 1,
        completedAt: 2,
        jsStateCleared: true,
        native: { ...releasedTeardown(), proof: lane.proof },
      });
      expect(receipt.outcome).toBe("released");
      expect(receipt.released).toBe(true);
      expect(receipt.reasons).toEqual([]);
      expect(receipt.computeUnit).toBe(lane.unit);
      // The receipt names the session it is about, not merely the model: a
      // reader has to be able to tell this teardown from the next one's.
      expect(receipt.session).toBe(s);
    }
  });

  it("refuses a native error even when the slot is reported empty", () => {
    // The precise shape of the swallowed failure: `destroy()` threw, and the
    // reference was nulled anyway, so the slot looked empty. An error outranks
    // an empty-slot claim that arrived beside it.
    const receipt = cleanupReceipt({
      backend: "qualcomm_npu",
      session: session({ backend: "qualcomm_npu" }),
      requestedAt: 1,
      completedAt: 2,
      jsStateCleared: true,
      native: { ...failedTeardown("QairtLlm::destroy returned 14"), ownershipEmpty: true },
    });
    expect(receipt.outcome).toBe("failed");
    expect(receipt.released).toBe(false);
    expect(receipt.reasons.join(" ")).toContain("NPU_DESTROY_FAILED");
    expect(receipt.reasons.join(" ")).toContain("QairtLlm::destroy returned 14");
  });

  it("reports a failed native unload as failed, never as success", () => {
    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp",
      session: session(),
      requestedAt: 1,
      completedAt: 2,
      // The honest companion of a failed teardown: nothing was cleared either.
      jsStateCleared: false,
      native: failedTeardown(),
    });
    expect(receipt.outcome).toBe("failed");
    expect(receipt.released).toBe(false);
    expect(receipt.reasons.some((r) => r.includes("destroy-and-close-llm"))).toBe(true);
  });
});

describe("clearing JS state is not native success", () => {
  it("does not release on a cleared reference with no native report", () => {
    // Exactly what `releaseAll()` used to achieve after `.catch(() => {})`:
    // every marker nulled, nothing known about the allocation.
    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp",
      session: session(),
      requestedAt: 1,
      completedAt: 2,
      jsStateCleared: true,
      native: null,
    });
    expect(receipt.outcome).toBe("unconfirmed");
    expect(receipt.released).toBe(false);
    expect(receipt.reasons.join(" ")).toMatch(/No native teardown result/i);
  });

  it("does not release when the runtime could not answer for its slot", () => {
    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp",
      session: session(),
      requestedAt: 1,
      completedAt: 2,
      jsStateCleared: true,
      native: unprovenTeardown(),
    });
    expect(receipt.outcome).toBe("unconfirmed");
    expect(receipt.reasons.join(" ")).toMatch(/could not say whether it still owns/i);
    expect(receipt.reasons.join(" ")).toMatch(/no attestation/i);
  });

  it("does not release when the runtime let go but this process did not", () => {
    // The inverse asymmetry, asserted so the rule reads both ways: native
    // proof is necessary and is not sufficient on its own either, because an
    // engine still pointing at the session keeps describing it as loaded.
    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp",
      session: session(),
      requestedAt: 1,
      completedAt: 2,
      jsStateCleared: false,
      native: releasedTeardown(),
    });
    expect(receipt.outcome).toBe("unconfirmed");
    expect(receipt.released).toBe(false);
    expect(receipt.reasons.join(" ")).toMatch(/still holds state for that session/i);
  });

  it("treats an absent bridge as unconfirmed, not as a release", () => {
    const receipt = cleanupReceipt({
      backend: "qualcomm_npu",
      session: session({ backend: "qualcomm_npu" }),
      requestedAt: 1,
      completedAt: 2,
      jsStateCleared: true,
      native: unattemptedTeardown("No Qualcomm GenieX runtime in this build."),
    });
    expect(receipt.outcome).toBe("unconfirmed");
    expect(receipt.reasons.join(" ")).toMatch(/No teardown was attempted/i);
  });
});

describe("already-unloaded is represented honestly", () => {
  it("is its own outcome and is not a release", () => {
    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp",
      session: null,
      requestedAt: 1,
      completedAt: 2,
      jsStateCleared: true,
      native: null,
    });
    expect(receipt.outcome).toBe("nothing-loaded");
    expect(receipt.released).toBe(false);
    expect(receipt.session).toBeNull();
    expect(receipt.computeUnit).toBeNull();
  });

  it("does not turn an empty slot into proof that an earlier failure succeeded", () => {
    // The sequence that made this rule necessary: a teardown fails, something
    // clears the markers, and the NEXT unload finds nothing loaded. If
    // `nothing-loaded` were a success, that second call would launder the
    // first failure into permission to load again.
    const live = session();
    const failed = cleanupReceipt({
      backend: "geniex_llama_cpp", session: live, requestedAt: 1, completedAt: 2,
      jsStateCleared: false, native: failedTeardown(),
    });
    expect(failed.released).toBe(false);

    const second = cleanupReceipt({
      backend: "geniex_llama_cpp", session: null, requestedAt: 3, completedAt: 4,
      jsStateCleared: true, native: null,
    });
    expect(second.released).toBe(false);
    // And it cannot authorize the session the first receipt failed on, because
    // it names no session at all.
    expect(cleanupAuthorization(second, live, null).authorized).toBe(false);
    expect(cleanupAuthorization(second, live, null).reason).toMatch(/different session/i);
  });

  it("is safe to repeat: a second release of the same session is idempotent and unchanged", () => {
    const live = session();
    const first = cleanupReceipt({
      backend: "geniex_llama_cpp", session: live, requestedAt: 1, completedAt: 2,
      jsStateCleared: true, native: releasedTeardown(),
    });
    const repeat = cleanupReceipt({
      backend: "geniex_llama_cpp", session: null, requestedAt: 3, completedAt: 4,
      jsStateCleared: true, native: null,
    });
    // Repeating the call is harmless and produces a different, weaker answer.
    // The FIRST receipt remains the proof; the repeat never upgrades or
    // downgrades it, which is what makes retaining the ledger worthwhile.
    expect(first.released).toBe(true);
    expect(repeat.outcome).toBe("nothing-loaded");
    expect(cleanupAuthorization(first, live, null).authorized).toBe(true);
    expect(cleanupAuthorization(repeat, live, null).authorized).toBe(false);
  });
});

describe("stale receipts authorize nothing", () => {
  it("rejects a receipt for a previous session with identical identity", () => {
    // Same model, same path, same compute unit, same fingerprint — reloaded
    // after the first teardown. Every field repeats; only the serial does not.
    const common = {
      backend: "geniex_llama_cpp" as const,
      modelId: "m-1",
      installationKey: "key-1",
      filePath: "file:///m.gguf",
      computeUnit: "npu" as const,
      loadFingerprint: "geniex:npu:4096",
      loadedAt: 1,
    };
    const first: LoadedSessionIdentity = { ...common, serial: issueSessionSerial() };
    const second: LoadedSessionIdentity = { ...common, serial: issueSessionSerial() };
    expect(second.serial).toBe(first.serial + 1);

    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp", session: first, requestedAt: 1, completedAt: 2,
      jsStateCleared: true, native: releasedTeardown(),
    });
    expect(receipt.released).toBe(true);
    expect(receiptAppliesToSession(receipt, first)).toBe(true);
    expect(receiptAppliesToSession(receipt, second)).toBe(false);

    const auth = cleanupAuthorization(receipt, second, null);
    expect(auth.authorized).toBe(false);
    expect(auth.reason).toMatch(/different session/i);
  });

  it("rejects a receipt whose serial matches but whose identity disagrees", () => {
    const s = session();
    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp", session: s, requestedAt: 1, completedAt: 2,
      jsStateCleared: true, native: releasedTeardown(),
    });
    // The issuer and the engine disagreeing about what was loaded is not a
    // state to resolve in favour of either, so the serial alone does not carry it.
    expect(receiptAppliesToSession(receipt, { ...s, computeUnit: "cpu" })).toBe(false);
    expect(receiptAppliesToSession(receipt, { ...s, filePath: "file:///other.gguf" })).toBe(false);
    expect(receiptAppliesToSession(receipt, { ...s, installationKey: "key-2" })).toBe(false);
  });

  it("refuses while anything is still loaded, whatever the receipt says", () => {
    const s = session();
    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp", session: s, requestedAt: 1, completedAt: 2,
      jsStateCleared: true, native: releasedTeardown(),
    });
    const other = session({ computeUnit: "cpu" });
    const auth = cleanupAuthorization(receipt, s, other);
    expect(auth.authorized).toBe(false);
    expect(auth.reason).toMatch(/still loaded/i);
  });

  it("refuses with no receipt at all, rather than assuming a clean start", () => {
    const s = session();
    expect(cleanupAuthorization(null, s, null).authorized).toBe(false);
    expect(cleanupAuthorization(null, s, null).reason).toMatch(/No cleanup receipt/i);
    // And refuses when no session was named as needing release: a pre-load
    // refusal has to prove no session was created, which a receipt cannot.
    expect(cleanupAuthorization(null, null, null).authorized).toBe(false);
  });
});

describe("cancellation stays distinguishable", () => {
  it("records the latch without degrading an honest release", () => {
    const s = session();
    const receipt = cleanupReceipt({
      backend: "geniex_llama_cpp", session: s, requestedAt: 1, completedAt: 2,
      jsStateCleared: true, native: releasedTeardown(), cancellation: "cancelled",
    });
    // The resources WERE released, and the receipt says so. Cancellation is a
    // separate fact and is not laundered into a teardown failure.
    expect(receipt.outcome).toBe("released");
    expect(receipt.released).toBe(true);
    expect(receipt.cancellation).toBe("cancelled");
    // It is enforced at the gate instead: cleanup is not permission to continue.
    const auth = cleanupAuthorization(receipt, s, null);
    expect(auth.authorized).toBe(false);
    expect(auth.reason).toMatch(/cancelled; cleanup is not permission/i);
  });

  it("defaults to no cancellation rather than inferring one", () => {
    const receipt = cleanupReceipt({
      backend: "llama_cpp", session: session({ backend: "llama_cpp", computeUnit: "cpu" }),
      requestedAt: 1, completedAt: 2, jsStateCleared: true,
      native: { ...releasedTeardown(), proof: "runtime-release" },
    });
    expect(receipt.cancellation).toBe("none");
    expect(cleanupAuthorization(receipt, receipt.session!, null).authorized).toBe(true);
  });
});

describe("serials and native parsing", () => {
  it("issues monotonic serials and never reuses one", () => {
    const seen = [issueSessionSerial(), issueSessionSerial(), issueSessionSerial()];
    expect(seen).toEqual([1, 2, 3]);
    expect(new Set(seen).size).toBe(3);
  });

  it("reads a native map strictly, declining what it cannot read", () => {
    const parsed = parseNativeTeardown({
      attempted: true,
      proof: "native-ownership",
      ownershipEmpty: true,
      steps: [
        { step: "destroy-and-close-llm", ok: true, detail: null },
        { ok: true },                       // no step name: dropped
        "not an object",                    // dropped
      ],
      errorCode: null,
      errorMessage: null,
      details: { loadedModel: "ai-hub/Qwen3", hadSession: true, dropped: { nested: 1 } },
    });
    expect(parsed.attempted).toBe(true);
    expect(parsed.ownershipEmpty).toBe(true);
    expect(parsed.steps).toEqual([{ step: "destroy-and-close-llm", ok: true, detail: null }]);
    expect(parsed.details).toEqual({ loadedModel: "ai-hub/Qwen3", hadSession: true });
  });

  it("reads an unparseable or truthy-but-not-true ownership answer as unknown", () => {
    // A bridge that returned a string, a number or nothing has told us nothing
    // about the allocation. Only a real boolean `true` is `true`.
    for (const value of ["true", 1, undefined, null, {}]) {
      expect(parseNativeTeardown({ attempted: true, ownershipEmpty: value }).ownershipEmpty)
        .not.toBe(true);
    }
    expect(parseNativeTeardown(undefined).attempted).toBe(false);
    expect(parseNativeTeardown("nope").proof).toBe("none");
    // An unrecognised proof string is not promoted to a stronger one.
    expect(parseNativeTeardown({ attempted: true, proof: "vibes" }).proof).toBe("none");
  });

  it("derives the same answer as the constructor, with no hidden state", () => {
    const input = {
      backend: "geniex_llama_cpp" as const, session: session(), requestedAt: 1,
      completedAt: 2, jsStateCleared: true, native: releasedTeardown(),
    };
    expect(deriveCleanup(input).released).toBe(true);
    expect(cleanupReceipt(input).released).toBe(true);
  });

  it("describes a session by identity, and nothing by judgement", () => {
    const text = describeSession(session({ computeUnit: "hybrid" }));
    expect(text).toContain("serial 1");
    expect(text).toContain("geniex_llama_cpp");
    expect(text).toContain("hybrid");
    expect(describeSession(null)).toBe("none");
  });
});
