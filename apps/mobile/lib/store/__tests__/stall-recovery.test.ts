/**
 * The parked promise a stall-recovery prompt answers.
 *
 * Four properties, and three of them are refusals:
 *
 *   one winner per instance   a second tap, a double tap, or a Stop landing at
 *                             the same moment resolves nothing
 *   dismissal resolves nothing the prompt survives navigation, because the
 *                             native call it is about is still in flight
 *   a stale tap is dropped    AND leaves the pending prompt alone, which is
 *                             what stops a late tap parking a turn forever
 *   Stop means option A       the one external resolution, honoured as the
 *                             choice it actually is
 */

import { useStallRecoveryStore, requestStallRecovery } from "../stall-recovery-store";
import {
  stallRecoveryVisibleIn,
  type StallRecoveryPrompt,
} from "../../llm/stall-recovery";

function prompt(over: Partial<StallRecoveryPrompt> = {}): StallRecoveryPrompt {
  return {
    promptId: "run-1-stall-1",
    runId: "run-1",
    turnId: "chat-7-abc",
    surface: "chat",
    conversationId: "conv-1",
    sessionSerial: 2,
    attemptNumber: 2,
    intervalNumber: 1,
    modelName: "Qwen3-4B HiFi",
    laneLabel: "llama / HTP NPU",
    primaryModelName: "Qwen3-4B QAIRT",
    primaryLaneLabel: "QAIRT / NPU",
    generationStartedAt: 1_000,
    intervalStartedAt: 1_000,
    openedAt: 181_000,
    waitedThisIntervalMs: 180_000,
    totalWaitedMs: 180_000,
    tokensObserved: 0,
    progress: "lane-dispatch for 180.0s",
    waitCount: 0,
    explicitRecoveryHops: 0,
    nextCandidate: null,
    nextCandidateRefusal: "No lane below llama / HTP NPU has a selected fallback choice.",
    ...over,
  };
}

beforeEach(() => {
  // The store holds its resolver outside zustand state, so a pending prompt is
  // drained rather than reset: resolving it is what releases the resolver.
  const pending = useStallRecoveryStore.getState().pending;
  if (pending) useStallRecoveryStore.getState().respond("stop", pending.promptId);
});

it("parks a prompt and resolves it with the identity of the prompt that was drawn", async () => {
  const p = prompt();
  const answer = useStallRecoveryStore.getState().request(p);
  expect(useStallRecoveryStore.getState().pending).toEqual(p);

  useStallRecoveryStore.getState().respond("next-fallback", p.promptId);
  await expect(answer).resolves.toEqual({
    promptId: p.promptId,
    runId: p.runId,
    turnId: p.turnId,
    surface: p.surface,
    conversationId: p.conversationId,
    sessionSerial: p.sessionSerial,
    attemptNumber: p.attemptNumber,
    intervalNumber: p.intervalNumber,
    choice: "next-fallback",
  });
  expect(useStallRecoveryStore.getState().pending).toBeNull();
});

it("lets exactly ONE action win for a prompt instance", async () => {
  const p = prompt();
  const answer = useStallRecoveryStore.getState().request(p);
  useStallRecoveryStore.getState().respond("wait", p.promptId);
  // A double tap, a stale render, a Stop arriving in the same frame.
  useStallRecoveryStore.getState().respond("stop-and-unload", p.promptId);
  useStallRecoveryStore.getState().stop({ conversationId: p.conversationId });
  useStallRecoveryStore.getState().invalidate(p.promptId, "first-output");
  await expect(answer).resolves.toMatchObject({ choice: "wait" });
});

it("drops a tap for an instance that is no longer pending, and keeps the pending one", async () => {
  const first = prompt();
  const firstAnswer = useStallRecoveryStore.getState().request(first);
  useStallRecoveryStore.getState().respond("wait", first.promptId);
  await expect(firstAnswer).resolves.toMatchObject({ choice: "wait" });

  // The re-armed interval opens a new instance, and a late tap on the old one
  // arrives. It must not answer this question — and must not clear it either,
  // because somebody is waiting on it.
  const second = prompt({ promptId: "run-1-stall-2", intervalNumber: 2 });
  const secondAnswer = useStallRecoveryStore.getState().request(second);
  useStallRecoveryStore.getState().respond("next-fallback", first.promptId);
  expect(useStallRecoveryStore.getState().pending).toEqual(second);

  useStallRecoveryStore.getState().respond("stop", second.promptId);
  await expect(secondAnswer).resolves.toMatchObject({
    promptId: "run-1-stall-2",
    intervalNumber: 2,
    choice: "stop",
  });
});

it("cannot be answered by a tap aimed at another RUN's prompt", async () => {
  const mine = prompt();
  const answer = useStallRecoveryStore.getState().request(mine);
  // A resolver handed a value for a different run. The store drops it by
  // prompt id, and the executor would refuse it again by every other field —
  // see `stallRecoveryResponseMatches`.
  useStallRecoveryStore.getState().respond("stop-and-unload", "run-2-stall-1");
  expect(useStallRecoveryStore.getState().pending).toEqual(mine);
  useStallRecoveryStore.getState().respond("wait", mine.promptId);
  await expect(answer).resolves.toMatchObject({ runId: "run-1", choice: "wait" });
});

it("survives navigation: nothing clears a pending prompt but an answer", async () => {
  const p = prompt();
  const answer = useStallRecoveryStore.getState().request(p);
  // "Leaving the conversation" is the dialog unmounting, which touches no
  // store state at all — so the only thing to assert is that the state is
  // still exactly what it was, and that the prompt is drawn again when the
  // owning conversation comes back.
  expect(stallRecoveryVisibleIn(useStallRecoveryStore.getState().pending, "conv-2")).toBe(false);
  expect(useStallRecoveryStore.getState().pending).toEqual(p);
  expect(stallRecoveryVisibleIn(useStallRecoveryStore.getState().pending, "conv-1")).toBe(true);

  useStallRecoveryStore.getState().respond("stop", p.promptId);
  await expect(answer).resolves.toMatchObject({ choice: "stop" });
});

it("reads the chat Stop button as option A, which is what the gesture means", async () => {
  const p = prompt();
  const answer = useStallRecoveryStore.getState().request(p);
  useStallRecoveryStore.getState().stop({ conversationId: "conv-1" });
  await expect(answer).resolves.toMatchObject({ choice: "stop" });
  expect(useStallRecoveryStore.getState().pending).toBeNull();
});

it("does nothing when Stop arrives and no prompt is open", () => {
  expect(() =>
    useStallRecoveryStore.getState().stop({ conversationId: "conv-1" }),
  ).not.toThrow();
  expect(useStallRecoveryStore.getState().pending).toBeNull();
});

// ── A Stop belongs to the thread it was pressed in ───────────────────────

it("refuses a Stop pressed in ANOTHER conversation, and leaves the prompt open", async () => {
  const p = prompt();
  const answer = useStallRecoveryStore.getState().request(p);
  // The user is looking at conv-2. They never saw this question, and option A
  // is a consequential answer to it (`docs/BUGS.md` #71).
  useStallRecoveryStore.getState().stop({ conversationId: "conv-2" });
  expect(useStallRecoveryStore.getState().pending).toEqual(p);
  // And a Stop with no conversation at all is not a wildcard.
  useStallRecoveryStore.getState().stop({ conversationId: null });
  expect(useStallRecoveryStore.getState().pending).toEqual(p);

  // Back in its own thread, the same gesture resolves it.
  useStallRecoveryStore.getState().stop({ conversationId: "conv-1" });
  await expect(answer).resolves.toMatchObject({ choice: "stop" });
});

// ── Withdrawing a question that stopped applying ─────────────────────────

it("resolves a withdrawn prompt with NOTHING, which is not one of the four answers", async () => {
  const p = prompt();
  const answer = useStallRecoveryStore.getState().request(p);
  useStallRecoveryStore.getState().invalidate(p.promptId, "settled-resolved");
  await expect(answer).resolves.toBeNull();
  expect(useStallRecoveryStore.getState().pending).toBeNull();
  expect(useStallRecoveryStore.getState().lastInvalidation).toMatchObject({
    promptId: p.promptId,
    reason: "settled-resolved",
  });
});

it("drops a tap that arrives after a withdrawal", async () => {
  const p = prompt();
  const answer = useStallRecoveryStore.getState().request(p);
  useStallRecoveryStore.getState().invalidate(p.promptId, "first-output");
  // The user's finger was already moving. One winner per instance.
  useStallRecoveryStore.getState().respond("next-fallback", p.promptId);
  useStallRecoveryStore.getState().stop({ conversationId: "conv-1" });
  await expect(answer).resolves.toBeNull();
});

it("withdrawing an instance that is not pending leaves the pending one alone", async () => {
  const p = prompt();
  const answer = useStallRecoveryStore.getState().request(p);
  useStallRecoveryStore.getState().invalidate("run-1-stall-99", "first-output");
  expect(useStallRecoveryStore.getState().pending).toEqual(p);
  useStallRecoveryStore.getState().respond("wait", p.promptId);
  await expect(answer).resolves.toMatchObject({ choice: "wait" });
});

it("stops a second request rather than queueing a dialog nobody is waiting for", async () => {
  const first = prompt();
  const held = useStallRecoveryStore.getState().request(first);
  const second = prompt({ promptId: "other", runId: "run-2", intervalNumber: 9 });
  // Two simultaneous stalled generations cannot exist: one engine, one owner,
  // one in-flight call. If it ever happens, stopping the newcomer is safe and
  // the prompt already on screen is left alone.
  await expect(useStallRecoveryStore.getState().request(second)).resolves.toMatchObject({
    promptId: "other",
    runId: "run-2",
    choice: "stop",
  });
  expect(useStallRecoveryStore.getState().pending).toEqual(first);
  useStallRecoveryStore.getState().respond("stop", first.promptId);
  await held;
});

it("stops immediately on a surface that cannot draw the prompt", async () => {
  const p = prompt({ surface: "assist", conversationId: null });
  // The behaviour the threshold had before it became a question, so a
  // non-interactive surface is unchanged by this feature — and nothing is
  // parked for a dialog that will never be drawn.
  await expect(requestStallRecovery(p, false)).resolves.toMatchObject({ choice: "stop" });
  expect(useStallRecoveryStore.getState().pending).toBeNull();
});

it("parks on an interactive surface, through the same entry point", async () => {
  const p = prompt();
  const answer = requestStallRecovery(p, true);
  expect(useStallRecoveryStore.getState().pending).toEqual(p);
  useStallRecoveryStore.getState().respond("wait", p.promptId);
  await expect(answer).resolves.toMatchObject({ choice: "wait" });
});
