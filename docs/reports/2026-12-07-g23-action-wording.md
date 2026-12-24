# G23 follow-up: truthful action lifecycle wording (#123) and readable metadata (#122)

**Date:** 2026-12-07. **Branch:** `scheduling-intent-admission` (`.worktrees/ln`), the commit
after `2f9979e` (pre-rewrite `e97a539`) (G24). **Not in any APK.** Found on 0.4.1.1214 (round 3, run 1). Acceptance:
round-3 checklist §E‴.

## 1. Problem

- **#123:** a card still awaiting confirmation read "Alarm set for 20:00 today". The
  deterministic intent produced one `message` for both the proposal and the completed result.
  On the model path the card showed the model's own `message` ("Done!") beside a proposal. An
  executed deterministic or model action that **failed** still showed the success sentence, and
  the result's reason appeared only in the badge.
- **#122:** `GenerationMetadataLine` capped every summary line with `numberOfLines` 1–2, so a
  refusal attribution or a deterministic action status could end in "…". The accessibility
  label was a fixed "Show turn details", so a screen reader never heard the outcome.

## 2. What changed

### One vocabulary: `apps/mobile/lib/orchestrator/action-wording.ts` (new)

- **States:** `ActionLifecycle` = proposed, awaiting_confirmation, dispatched, completed,
  failed, refused, cancelled.
- **Sentences:** `ActionWording` holds the five sentences for one call:
  - `pending`, a question;
  - `completed`;
  - `failed`;
  - `cancelled`, "nothing was done";
  - `successState`: `completed` when the action itself happened (alarm, timer, reminder), or
    `dispatched` when it was handed to another app (calendar editor, dialer, SMS composer,
    maps).
- **Coverage:** wording is built from the call's own arguments for alarm, timer, reminder,
  event, call, SMS and navigation, in EN and IT. Any other tool gets a generic "Proposed: … .
  Confirm?" form.
- **Outcome:** `outcomeText(wording, result, lang)` words the outcome **only from a result**:
  - completed only on `success`;
  - a dispatched action shows the receipt from the app it was handed to;
  - a failure or lock hold gives the failed sentence plus the result's own reason;
  - a decline (`error: "declined"`) gives the cancelled sentence.
- **Deterministic text unchanged:** `lib/scheduling/intent-to-tool.ts` now builds its sentences
  from this module. The `message` it returns (the completed sentence) is byte-identical to
  before, and it adds `wording`.

### Where it is used

| Path | Pending | After |
|---|---|---|
| Deterministic (`orchestrator.ts` `tryDeterministicScheduling`) | `wording.pending` | `outcomeText` over the actual result (a failure no longer reads as set) |
| Router lane | from the call's arguments (was the registry description) | `outcomeText` |
| Model path | LODNARB's `wording.pending`; the model's "Done!" is **not** used | worded actions: `outcomeText`. `general_chat` and other unworded tools keep the model's message when they succeed |
| Thread chat (`chat-store`, `ChatBubble`) | stored content = the question; `wording` is kept in the stored `toolCall` JSON | the bubble shows `outcomeText` of the stored result, or "Sending to the device…" while a confirmed dispatch runs (`dispatchingMessageId`) |
| Assistant (`assist-store`) | `res.message` = pending | decline: `wording.cancelled` (was the English-only "Cancelled."); confirm: `outcomeText`, also what is spoken and written on Open chat |
| Transfer (Open chat, `assist-session`) | the proposal's `toolCall` carries `wording`, so the chat's own confirmation words the outcome the same way | executed actions carry `wording` too |
| Metadata (`message-producer.ts`) | "awaiting confirmation" | the same `LIFECYCLE_LABELS`: completed / dispatched (handed to the app) / failed / refused / cancelled; nothing was done. "After confirmation" and "Dispatch" rows follow what became of the proposal. The compact line also shows the outcome instead of a stale "awaiting" |

- **Badge:** ✓ only for completed or dispatched; ✗ for failed or refused; "· cancelled" for a
  decline or a dropped card (which was previously ✗, an error).
- **Stored text:** a proposal's stored `content` stays the question it asked. The bubble only
  *displays* the outcome in its place.
- **Prompts and KV:** the history replay reads `msg.content` and only `call.tool` from the
  `toolCall` JSON, so the extra `wording` field changes no prompt. The only prompt-visible
  change: a newly stored model proposal's content is LODNARB's question rather than the model's
  "Done!". That is per message and does not touch the system prompt or older messages.
- **Guards unchanged:** confirmation, admission, grounding and lock policy are untouched. The
  wording is produced after the existing decisions and never feeds back into them. There is no
  `ROUTER_ADMISSION_POLICY_VERSION` change, no router prompt or tool surface change, and no
  migration (the JSON column already holds free-form JSON).
- **Old messages:** a proposal stored before this change has no `wording`. It renders exactly as
  before, and nothing is inferred for it.

### #122: `components/GenerationMetadataLine.tsx`

- **Bounded lines:** only the **model name** and a model's **performance metrics** keep
  `numberOfLines={1}`.
- **Wrapping lines:** these wrap with no line cap at any width and font scale:
  - a deterministic or routed turn's status line (`metadata-action-status`, the line that *is*
    the outcome);
  - fallback, fallback-session, thread-routing, attribution (refusals) and model-mismatch
    notices.
- **Accessibility:**
  - the summary button's `accessibilityLabel` is the whole summary, untruncated;
  - show/hide moved to `accessibilityHint`;
  - `accessibilityState.expanded` is set.
- **Font scaling:** no line disables font scaling or caps its multiplier.
- **`actionState` prop:** replaces the boolean `confirmedSuccess`. It is the message's lifecycle
  from its stored result.

## 3. Tests (new or changed)

- **`lib/orchestrator/__tests__/action-wording.test.ts` (new, 11 tests):**
  - pending asks, completed claims (EN and IT);
  - every worded tool has a question form;
  - an unknown tool is never "Done!";
  - outcome only from the result: failure with its reason, decline, lock hold refused, no
    result, a hand-off receipt;
  - Italian failure and cancellation.
- **`components/__tests__/action-lifecycle-presentation.test.tsx` (new, 12 tests):**
  - card states, all with real `ChatBubble` rendering: awaiting, dispatching, completed,
    failed, declined, dropped;
  - Italian, a hand-off receipt, legacy messages;
  - #122: a long refusal attribution wraps; only the model name and metrics are bounded; no
    font-scaling opt-out; the screen reader hears the full summary; a deterministic status line
    wraps.
- **`structured-output-pipeline.test.ts` (+3):**
  - a model that says "Done!" over a failed dispatch shows "…was not set. <reason>";
  - a confirm-gated proposal asks "Set an alarm for 07:30?";
  - Italian.
- **`deterministic-model-transition.test.ts`:** a deterministic reminder whose dispatch fails
  reads "The reminder … was not set. Notifications are turned off".
- **`router-layer.test.ts`:** routed wording in EN and IT, plus a new test that a failed routed
  dispatch is never claimed as done.
- **`assist-action-history.test.tsx` (+3):**
  - a decline says "Cancelled: no timer was set.";
  - a confirmed failure says "not set" with its reason, in the card and on Open chat;
  - completed only after a successful dispatch;
  - the transfer keeps `wording`.
- **`chat-event-log.test.ts` (+2):** `wording` is stored in the toolCall; the message is
  "dispatching" between Confirm and the result; a decline never enters dispatching.
- **Vocabulary updates:** `message-producer-format.test.ts`, `message-producer-line.test.tsx`,
  `intent-to-tool.test.ts` (timer shape uses `toMatchObject`).

## 4. Validation

- **Jest:** 363 suites, 7000 tests, all passing on the final run.
  - On one earlier full run, `plugins/__tests__/build-number.test.ts` "concurrent allocation"
    failed under load and passed when re-run on its own.
  - That matches the known Windows lock-file issue (BUGS #93). This change does not touch the
    allocator.
- **TypeScript:** `tsc --noEmit` is clean.
- **ESLint:**
  - the changed files have 0 errors;
  - the remaining warnings in `orchestrator.ts` and `app/index.tsx` were already there;
  - the 26 errors repo-wide are in files this change does not touch.
- **Not run:** no APK, no device run.
  - Narrow width and large text are covered structurally: no line cap and no font-scaling
    opt-out on essential lines.
  - Physical acceptance is checklist §E‴.

## 5. Limits and notes

- **#128:** the visible completed sentence for an alarm now comes from `alarmWording`, whose
  caveat makes the next-occurrence check. So a same-day alarm's visible text no longer carries
  the false "not <date>" caveat. However:
  - `setAlarm` in `lib/native/system-actions.ts` still appends the caveat unconditionally to the
    stored `toolResult.message`;
  - the check is against the proposal's clock, not the confirmation's (the "elapsed between
    proposal and confirmation" case).
  - #128 therefore stays open under G14 with #26b.
- **Open chat transfer:** the conversation loads, then the proposal is armed in the same async
  continuation. At most one render could show the card as unanswered ("Cancelled: …") before
  it is armed. Not observed, and not tested physically.
- **Metadata language:** metadata labels stay English (a debug surface), as before. The bubble
  and card wording is EN/IT.
- **Lock screen:** the lock-screen path (`lib/lockscreen/locked-turn.ts`) is unchanged; it
  stays a G23 non-goal.
