// The consent gate: a promise the dialog answers.
//
// Three properties, each of which is a way the turn could otherwise hang:
// a second request while one is pending is declined rather than queued, a
// cancel settles whatever is parked, and a surface that cannot draw the dialog
// declines immediately instead of waiting for an answer that will never come.

import {
  requestFallbackConsent,
  useFallbackConsentStore,
} from "../fallback-consent-store";
import type { FallbackConsentProposal } from "../../llm/fallback-executor";

const proposal = (runId = "run-1"): FallbackConsentProposal => ({
  runId,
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
