// The gate between a teardown receipt and the fallback execution contract.
//
// The contract already required `cleanup.status === "confirmed-clean"` before a
// transition. What it had no way to check was whether that status meant
// anything: it was a string a caller supplied, and the layers below it were
// reporting a swallowed native failure as a clean slot. These tests pin the
// one route to `confirmed-clean` for an attempt that created a session, and the
// fact that fallback is still not wired to anything that executes.

import {
  attemptCleanupFromReceipt,
  fallbackTransitionDecision,
  type AttemptCleanup,
  type FailedExecutionAttempt,
  type FallbackRequest,
  type FreshAttemptEvidence,
  type ExecutionTarget,
} from "../fallback-execution-contract";
import {
  cleanupReceipt,
  issueSessionSerial,
  __resetSessionSerialsForTests,
  type LoadedSessionIdentity,
} from "../../llm/cleanup-receipt";
import {
  releasedTeardown,
  failedTeardown,
  unprovenTeardown,
} from "../../llm/__tests__/teardown-fixtures";
import { defaultFallbackProfile, type FallbackSelection } from "../fallback-profile";

beforeEach(() => __resetSessionSerialsForTests());

function session(over: Partial<LoadedSessionIdentity> = {}): LoadedSessionIdentity {
  return {
    serial: issueSessionSerial(), backend: "geniex_llama_cpp", modelId: "m-1",
    installationKey: "key-1", filePath: "file:///m.gguf", computeUnit: "npu",
    loadFingerprint: "geniex:npu:4096", loadedAt: 1, ...over,
  };
}
function released(s: LoadedSessionIdentity) {
  return cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1, completedAt: 2,
    jsStateCleared: true, native: releasedTeardown() });
}

describe("attemptCleanupFromReceipt", () => {
  it("is confirmed-clean only for an authoritative release of that exact session", () => {
    const s = session();
    const cleanup = attemptCleanupFromReceipt(released(s), s, null);
    expect(cleanup.status).toBe("confirmed-clean");
    expect(cleanup.receipt?.released).toBe(true);
    expect(cleanup.reason).toMatch(/release of that exact session/i);
  });

  it("maps a reported native error to failed, keeping the runtime's own words", () => {
    const s = session();
    const receipt = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
      completedAt: 2, jsStateCleared: false, native: failedTeardown("destroy returned 14") });
    const cleanup = attemptCleanupFromReceipt(receipt, s, null);
    expect(cleanup.status).toBe("failed");
    expect(cleanup.reason).toContain("destroy returned 14");
  });

  it("maps everything merely unprovable to unknown, not to failed", () => {
    // `failed` claims the runtime said so. These four did not say so — and
    // none of them is confirmed-clean either, which is the part that matters.
    const s = session();
    const unproven = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
      completedAt: 2, jsStateCleared: true, native: unprovenTeardown() });
    const jsOnly = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
      completedAt: 2, jsStateCleared: true, native: null });
    const stale = released(session());

    for (const receipt of [unproven, jsOnly]) {
      expect(attemptCleanupFromReceipt(receipt, s, null).status).toBe("unknown");
    }
    expect(attemptCleanupFromReceipt(null, s, null).status).toBe("unknown");
    expect(attemptCleanupFromReceipt(stale, s, null).status).toBe("unknown");
  });

  it("refuses while a session is still live, whatever the receipt says", () => {
    const s = session();
    const cleanup = attemptCleanupFromReceipt(released(s), s, session({ computeUnit: "cpu" }));
    expect(cleanup.status).toBe("unknown");
    expect(cleanup.reason).toMatch(/still loaded/i);
  });

  it("keeps cancellation distinguishable and never authorizing", () => {
    const s = session();
    const receipt = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
      completedAt: 2, jsStateCleared: true, native: releasedTeardown(), cancellation: "cancelled" });
    const cleanup = attemptCleanupFromReceipt(receipt, s, null);
    // The teardown succeeded and the receipt still says so. What it does not do
    // is authorize another attempt.
    expect(receipt.released).toBe(true);
    expect(cleanup.status).toBe("unknown");
    expect(cleanup.reason).toMatch(/cancelled; cleanup is not permission/i);
  });
});

describe("the contract gate reads the receipt-derived status", () => {
  const selection: FallbackSelection = {
    computeUnit: "npu",
    model: { id: "m-1", displayName: "M", backend: "geniex_llama_cpp", artifact: "gguf",
      filePath: "file:///m.gguf", hfRepo: null, hfFile: null, sha256: null, quant: "Q4_0",
      targetSoc: null, runtimeVersion: null, runtimeModelName: "local/m", tokenizerPath: null,
      bundleFiles: [], trust: "verified_upstream", chipsetOverride: false, createdAt: 1 },
  };
  const target: ExecutionTarget = { lane: "htp", selection };
  const request: FallbackRequest = {
    runId: "run-1", requested: target, profile: defaultFallbackProfile(),
    conversationId: "c-1", userMessageId: "u-1",
  } as FallbackRequest;
  const fresh = { runId: "run-1" } as FreshAttemptEvidence;

  function attempt(cleanup: AttemptCleanup): FailedExecutionAttempt {
    return {
      number: 1, target, fresh, output: "none", result: "failed",
      consent: { required: false, status: "not-required", reason: "requested-plan" },
      failure: { kind: "native-load-failed", reason: "load failed" },
      cleanup,
    };
  }

  it("refuses a transition on an unknown receipt-derived cleanup", () => {
    const s = session();
    const cleanup = attemptCleanupFromReceipt(null, s, null);
    const decision = fallbackTransitionDecision(request, { lane: "cpu", selection },
      [attempt(cleanup)], fresh, null, false);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toMatch(/Cleanup unconfirmed/i);
  });

  it("refuses a transition on a failed receipt-derived cleanup", () => {
    const s = session();
    const receipt = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
      completedAt: 2, jsStateCleared: false, native: failedTeardown() });
    const decision = fallbackTransitionDecision(request, { lane: "cpu", selection },
      [attempt(attemptCleanupFromReceipt(receipt, s, null))], fresh, null, false);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toMatch(/Cleanup unconfirmed/i);
  });
});

describe("fallback execution remains unwired", () => {
  it("has no production importer of the execution contract", () => {
    // The contract and this gate are decision helpers with no caller. If this
    // ever fails, something started executing fallback, which is explicitly
    // out of scope for the receipts work.
    const { execSync } = require("child_process") as typeof import("child_process");
    const hits = execSync(
      "git grep -l -E \"fallback-execution-contract\" -- \"apps/mobile\" || true",
      { cwd: process.cwd(), encoding: "utf8" },
    )
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      // Its own file and its own tests are not callers.
      .filter((f) => !f.includes("__tests__") && !f.endsWith("fallback-execution-contract.ts"));
    expect(hits).toEqual([]);
  });

  it("exposes no unsafe override on the cleanup gate", () => {
    const api = require("../../llm/cleanup-receipt") as Record<string, unknown>;
    // Point 7 of the task: an authoritative released receipt is required, and
    // no override exists yet. Named explicitly so adding one is a deliberate
    // change to this assertion rather than a quiet new export.
    for (const name of Object.keys(api)) {
      expect(name).not.toMatch(/override|force|unsafe|bypass/i);
    }
  });
});
