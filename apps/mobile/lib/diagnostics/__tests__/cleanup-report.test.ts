// The read-only cleanup report: the five questions it has to answer, and the
// one answer it must never give.
//
// It must never read a cleared JavaScript reference as native success, so the
// `JS state cleared` line is asserted to carry its own disclaimer rather than
// standing alone beside an "unconfirmed" outcome.

import { cleanupBlocks, cleanupSummaryLine } from "../cleanup-report";
import {
  cleanupReceipt,
  issueSessionSerial,
  __resetSessionSerialsForTests,
  type LoadedSessionIdentity,
} from "../../llm/cleanup-receipt";
import { releasedTeardown, failedTeardown, unprovenTeardown } from "../../llm/__tests__/teardown-fixtures";

beforeEach(() => __resetSessionSerialsForTests());

function session(over: Partial<LoadedSessionIdentity> = {}): LoadedSessionIdentity {
  return {
    serial: issueSessionSerial(), backend: "geniex_llama_cpp", modelId: "m-1",
    installationKey: "key-1", filePath: "file:///m.gguf", computeUnit: "npu",
    loadFingerprint: "geniex:npu:4096", loadedAt: 1, ...over,
  };
}
const text = (blocks: { title: string; text: string }[]) =>
  blocks.map((b) => `${b.title}\n${b.text}`).join("\n\n");

it("answers what is loaded, what the last receipt was, and whether it succeeded", () => {
  const s = session();
  const receipt = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
    completedAt: 2, jsStateCleared: true, native: releasedTeardown({ loadedModel: "local/m" }) });
  const out = text(cleanupBlocks({ live: null, receipts: [receipt], runtimeFault: null }));

  expect(out).toContain("Currently loaded: nothing");
  expect(out).toContain("Outcome: Released");
  expect(out).toContain("Authoritatively released: yes");
  expect(out).toContain("Runtime reports its session slot empty: true");
  expect(out).toContain("Step destroy-and-close-llm: ok");
  expect(out).toContain("Native loadedModel: local/m");
  expect(out).toContain("Session released: serial 1");
  expect(out).toContain("Would authorize a next attempt for that exact session: yes");
  // Still unwired, and the report says so where a reader would otherwise assume.
  expect(out).toContain("not wired to any executor");
});

it("says why an unconfirmed cleanup is unconfirmed", () => {
  const s = session();
  const receipt = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
    completedAt: 2, jsStateCleared: true, native: unprovenTeardown() });
  const out = text(cleanupBlocks({ live: null, receipts: [receipt], runtimeFault: null }));

  expect(out).toContain("Outcome: Unconfirmed");
  expect(out).toContain("Authoritatively released: NO");
  expect(out).toContain("Runtime reports its session slot empty: COULD NOT SAY");
  expect(out).toContain("Not a release because:");
  expect(out).toMatch(/could not say whether it still owns/i);
  expect(out).toContain("Would authorize a next attempt for that exact session: no");
});

it("never lets a cleared JS reference read as native success", () => {
  const s = session();
  const receipt = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
    completedAt: 2, jsStateCleared: true, native: null });
  const out = text(cleanupBlocks({ live: null, receipts: [receipt], runtimeFault: null }));

  // The line is printed, and it is printed with what it is worth.
  expect(out).toContain("JS state cleared: true — bookkeeping only, never proof of native release");
  expect(out).toContain("Authoritatively released: NO");
  expect(out).toContain("No native teardown was reported for this receipt.");
});

it("names the live session and does not let a receipt talk over it", () => {
  const s = session();
  const receipt = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
    completedAt: 2, jsStateCleared: false, native: failedTeardown() });
  const out = text(cleanupBlocks({
    live: s, receipts: [receipt], runtimeFault: "the runtime still reports a session after unload",
  }));

  expect(out).toContain("Currently loaded: serial 1 · geniex_llama_cpp · npu");
  expect(out).toContain("no receipt overrides it");
  expect(out).toContain("Outcome: Failed");
  expect(out).toContain("Native error code: NPU_DESTROY_FAILED");
  expect(out).toContain(
    "Applies to the live session: NO — this receipt names the session the engine still reports loaded",
  );
  // The fault and the proof are printed side by side and never merged.
  expect(out).toContain("Store runtime fault: the runtime still reports a session after unload");
});

it("distinguishes a stale receipt from one for the session that is gone", () => {
  const older = session();
  const newer = session();
  const stale = cleanupReceipt({ backend: older.backend, session: older, requestedAt: 1,
    completedAt: 2, jsStateCleared: true, native: releasedTeardown() });
  const out = text(cleanupBlocks({ live: newer, receipts: [stale], runtimeFault: null }));

  expect(newer.serial).toBe(older.serial + 1);
  expect(out).toContain("Applies to the live session: no (the receipt is for a different session)");
  // And it says, where the numbers are printed, that they cannot be compared
  // across a restart.
  expect(out).toContain("issued per process and are never reused");
});

it("reports no receipt as the absence of proof, not as a clean start", () => {
  const out = text(cleanupBlocks({ live: null, receipts: [], runtimeFault: null }));
  expect(out).toContain("No cleanup receipt has been produced in this process");
  expect(out).toContain("is not a clean start");
  expect(out).toContain("Store runtime fault: none");
});

it("summarizes in one line without claiming a release", () => {
  const s = session();
  const receipt = cleanupReceipt({ backend: s.backend, session: s, requestedAt: 1,
    completedAt: 2, jsStateCleared: false, native: failedTeardown() });
  expect(cleanupSummaryLine({ live: s, receipts: [receipt], runtimeFault: null }))
    .toBe("Loaded session: serial 1 · geniex_llama_cpp · npu · m-1 · file:///m.gguf; " +
      "Last cleanup: geniex_llama_cpp — failed");
  expect(cleanupSummaryLine({ live: null, receipts: [], runtimeFault: null }))
    .toContain("Last cleanup: none recorded in this process");
});
