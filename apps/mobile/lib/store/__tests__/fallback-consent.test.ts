// The consent gate: a promise the dialog answers.
//
// Three properties, each of which is a way the turn could otherwise hang:
// a second request while one is pending is declined rather than queued, a
// cancel settles whatever is parked, and a surface that cannot draw the dialog
// declines immediately instead of waiting for an answer that will never come.

import {
  fallbackConsentVisibleIn,
  requestFallbackConsent,
  useFallbackConsentStore,
} from "../fallback-consent-store";
import type { FallbackConsentProposal } from "../../llm/fallback-executor";

const proposal = (runId = "run-1", conversationId: string | null = "conv-A"): FallbackConsentProposal => ({
  runId,
  conversationId,
  primary: { modelName: "Qwen3 4B (NPU)", lane: "qairt", laneLabel: "QAIRT / NPU" },
  fallback: {
    modelName: "Qwen3-4B HiFi",
    lane: "htp",
    laneLabel: "llama / HTP NPU",
    capability: "CONFIRMED",
    capabilityLabel: "Confirmed on this device",
    capabilityReason: "Successful pinned HTP0 generation for this exact installation.",
    thinking: "No thinking mode",
    warnings: [],
  },
  reason: "Qwen3 4B (NPU) failed before producing any output: no tokens",
});

beforeEach(() => {
  useFallbackConsentStore.getState().cancel();
});

it("parks the proposal and resolves with the user's answer", async () => {
  const pending = requestFallbackConsent(proposal(), true);
  expect(useFallbackConsentStore.getState().pending).toMatchObject({ runId: "run-1" });

  useFallbackConsentStore.getState().resolve(true);
  await expect(pending).resolves.toBe(true);
  expect(useFallbackConsentStore.getState().pending).toBeNull();
});

it("declines a second request rather than queueing a dialog nobody is waiting for", async () => {
  const first = requestFallbackConsent(proposal("run-1"), true);
  await expect(requestFallbackConsent(proposal("run-2"), true)).resolves.toBe(false);
  // The first is still the one on screen, and still waiting.
  expect(useFallbackConsentStore.getState().pending).toMatchObject({ runId: "run-1" });
  useFallbackConsentStore.getState().resolve(false);
  await expect(first).resolves.toBe(false);
});

it("treats a cancel as a decline, so Stop can settle a parked confirmation", async () => {
  const pending = requestFallbackConsent(proposal(), true);
  useFallbackConsentStore.getState().cancel();
  await expect(pending).resolves.toBe(false);
  expect(useFallbackConsentStore.getState().pending).toBeNull();
});

it("is a no-op to cancel when nothing is pending", () => {
  expect(() => useFallbackConsentStore.getState().cancel()).not.toThrow();
  expect(useFallbackConsentStore.getState().pending).toBeNull();
});

it("declines immediately on a surface that cannot ask, and shows no dialog", async () => {
  await expect(requestFallbackConsent(proposal(), false)).resolves.toBe(false);
  expect(useFallbackConsentStore.getState().pending).toBeNull();
});

it("passes a named thread choice through unchanged, for the run it was aimed at", async () => {
  const pending = requestFallbackConsent(proposal("run-7"), true);
  // A tap for another run is dropped and the proposal stays parked.
  useFallbackConsentStore.getState().resolve({ granted: true, choice: "suggested" }, "run-other");
  expect(useFallbackConsentStore.getState().pending).toMatchObject({ runId: "run-7" });
  const answer = { granted: true as const, choice: "alternate" as const, key: "hifi/geniex_llama_cpp/gpu" };
  useFallbackConsentStore.getState().resolve(answer, "run-7");
  await expect(pending).resolves.toEqual(answer);
});

// ── Conversation authority ────────────────────────────────────────────────
//
// A granted choice becomes the asking conversation's thread model, so the
// question belongs to that conversation: drawn only there, declined by a Stop
// only from there, and never resolved by navigating away.

describe("the confirmation belongs to the conversation whose turn asked", () => {
  it("is visible only in that conversation; null on either side is never a wildcard", () => {
    expect(fallbackConsentVisibleIn(proposal("r", "conv-A"), "conv-A")).toBe(true);
    expect(fallbackConsentVisibleIn(proposal("r", "conv-A"), "conv-B")).toBe(false);
    expect(fallbackConsentVisibleIn(proposal("r", "conv-A"), null)).toBe(false);
    expect(fallbackConsentVisibleIn(proposal("r", null), "conv-A")).toBe(false);
    expect(fallbackConsentVisibleIn(null, "conv-A")).toBe(false);
  });

  it("a Stop pressed in ANOTHER conversation does not decline it", async () => {
    let settled = false;
    const pending = requestFallbackConsent(proposal("run-A", "conv-A"), true).then((v) => {
      settled = true;
      return v;
    });
    useFallbackConsentStore.getState().stop({ conversationId: "conv-B" });
    useFallbackConsentStore.getState().stop({ conversationId: null });
    await Promise.resolve();
    expect(settled).toBe(false);
    // Still parked, still A's, ready to be drawn again when A is on screen.
    expect(useFallbackConsentStore.getState().pending).toMatchObject({ runId: "run-A", conversationId: "conv-A" });
    // A Stop in A itself declines it.
    useFallbackConsentStore.getState().stop({ conversationId: "conv-A" });
    await expect(pending).resolves.toBe(false);
    expect(useFallbackConsentStore.getState().pending).toBeNull();
  });
});
