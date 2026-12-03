# Lock-screen assistant and lock policy

Status: **physically validated on build 1099** (2026-10-29: locked timer/alarm, redacted and
protected flows, held ChatGPT handoff launched once after unlock, no MainActivity exposure).
**Open chat** from the panel (§3a) is implemented since 1099 and not yet built. An assistant invocation
while the keyguard shows runs LODNARB's ordinary pipeline headlessly and presents the outcome on a
small lock-screen surface. The lock policy, resolved at dispatch from LODNARB's own capability
table, decides what may run and what may be shown.

Code: `native/android/.../LodnarbVoiceActivity.kt` (surface), `LodnarbLockAssist.kt` (headless
start + outcome routing), `lib/lockscreen/locked-turn.ts` (the turn), `lib/lockscreen/policy.ts`
(policy), `lib/lockscreen/continuation.ts` + `provenance.ts` (Open chat),
`lib/orchestrator/tool-dispatcher.ts` (the gate), Settings → Lock screen.

## 1. What the device showed (OnePlus, 2026-10-29)

From `ActivityTaskManager` during a locked invocation:

- SystemUI started `ACTION_ASSIST` → `LodnarbVoiceActivity` with `isKeyguardLocked=true` and
  `result code=0`.
- `LodnarbVoiceActivity` started FUTO `RecognizeActivity`, which was **displayed** over the
  keyguard.
- When recognition finished, `LodnarbVoiceActivity` was made visible and immediately hidden: it
  was not allowed over the keyguard.
- `MainActivity` was started and stayed invisible, with focus remaining on the keyguard
  (`NotificationShade`).

So Android delivers the invocation while locked, and the recognizer works on the lock screen.
The failure was LODNARB's own windows. Build 1098 also handed the transcript to a warm JS runtime
while locked, so the turn ran invisibly behind the keyguard.

## 2. Runtime path

```text
ACTION_ASSIST (keyguard showing)
  → LodnarbVoiceActivity (setShowWhenLocked, assistant invocations only) → system recognizer
  → transcript held in the activity; lock-screen panel shown ("…", Cancel)
  → LodnarbLockAssist.startTurn: headless JS task "LodnarbLockedAssist" in the app's own React
    runtime (ReactHost.start() if it is not up; HeadlessJsTaskContext). No MainActivity, no
    service, no manifest entry, no permission.
  → lib/lockscreen/headless.ts: minimal boot (language, handoff device observers)
  → locked-turn.ts: claim the invocation, then
       processDeterministic(…, lockGate)         abandonment / provider / scheduling / time
       processMessage([], { assistMode, lockScreen: lockGate })   router → one-shot model
       every dispatch → dispatchToolCall(…, lockGate): lock policy FIRST, then validation,
                        grounding, admission
  → presentLockedOutcome → LodnarbLockAssist → the panel (only for its own invocation)
```

Nothing new decides anything: the parser, router, model, dispatcher, guards and handoff
executor are the ordinary ones. The JS turn only chooses which lock-safe outcome to present.

**Claim.** JS claims the invocation (`claimLockedTurn`) before it does anything. If the
runtime does not claim within 15 s (cold start failure, an older bundle), the panel falls back
to `require_unlock`. Claim and fallback are one synchronized decision, so a slow turn can never
run after the surface has handed the transcript to the unlock path (which would run it twice).

**The panel** shows the recognized utterance, one status line and buttons. It has no
navigation. The app is started only (a) from a `requestDismissKeyguard` success callback,
(b) when the unlock broadcast arrives while a deferred handoff is on screen and the keyguard is
confirmed gone, or (c) on JS's `opened` answer to Open chat, which is itself sent only from a
dismissal success callback (§3a). `MainActivity` is never allowed over the keyguard.

## 3. What each policy does at runtime

| Policy | Runtime behaviour on the lock-screen surface |
|---|---|
| `allow_locked` | runs; the result is shown and spoken |
| `allow_locked_redacted` | runs; the panel shows a fixed status line ("Done.", "Your answer is ready. Unlock to read it."). **Unlock to read** dismisses the keyguard, then JS re-reads the keyguard itself before it reveals the result |
| `defer_until_unlock` | provider handoffs: the handoff executor holds the request (`awaiting_device`); the panel says it will continue after unlock. **Unlock now** → keyguard dismissal → LODNARB opened plainly → the executor's foreground re-evaluation re-reads keyguard, catalog, policy and freshness, and launches once. **Done** keeps it held; **Cancel request** cancels it |
| `require_unlock` | nothing runs. The panel asks for the user's unlock; on success the ORIGINAL transcript is delivered to the app as an ordinary unlocked invocation and processed from the start; a cancelled or failed unlock discards it |

## 3a. Open chat — continuing a lock-screen turn

JS marks an outcome `continuable` when the turn has something already produced to continue: a
finished answer or tool result, a withheld one, a held provider request, or an unanswered
provider question. The panel then offers **Open chat**:

```text
Open chat → requestDismissKeyguard (cancelled → the panel stays; nothing written)
  → JS open_chat: re-reads the keyguard (still locked → the panel's outcome is re-sent)
  → the turn is detached (a racing Done/Back is stale and cancels nothing)
  → writeLockedTurn: a NEW conversation with the ORIGINAL utterance and the ALREADY-PRODUCED
    result (assist-session writer), timestamped when the turn ran, with messages.turn_origin
  → a provider request moves to it: transferHandoffToChat → registry.reassign (same id,
    state, payload, createdAt; now also for a held, confirmed request in awaiting_device)
  → requestConversationOpen(id) (in memory; same JS runtime) → "opened"
  → the panel starts MainActivity plainly; _layout opens that conversation after init or on
    the next "active"
```

- **No re-run.** No model call, no tool dispatch, no new provider request. A timer that was
  set is written with its receipt, not set again. The redacted answer written is the full one,
  never the status line (the unlock has already happened).
- **Provenance** (`Message.turnOrigin`, migration 17): `origin = lockscreen_assist`, invocation
  id, `invokedAt`/`completedAt` (the message timestamps) and `continuedAt`, capability and lock
  policy, `executedWhileLocked` (from the keyguard reading at turn start; `null` = not
  recorded; `false` for a provider request), `alreadyProduced: true`, and the producer: model
  (the run is the message's `generation`), deterministic, tool + receipt (dispatched
  parameters, success, time), or handoff (pending id, status). A sibling of `content`; never in
  a prompt. No `toolCall` payload is written.
- **The unlocked assistant overlay's Open chat** (`lib/store/assist-store.ts`) uses the same
  writer with `origin = assist_overlay`: no lock fields (no lock policy applied), the same
  producer shapes. Unlike this panel it also stores the dispatched call and its result as the
  message's `toolCall`/`toolResult` and the deterministic `producer` record, the way thread
  chat stores a deterministic receipt. Nothing is re-run.
- **Handoffs.** A held request keeps its freshness and is decided once on LODNARB's foreground,
  now as a chat request (so reconfirmation is possible and its result is filed in that
  conversation). An unanswered question shows its card in the conversation and only the chat
  can answer it. If the write fails, a question is declined (as the overlay does); a held,
  confirmed request keeps its lock-screen owner and still continues once.
- **Not offered** for `require_unlock` (that path already redelivers the utterance), tool
  confirmations, cancelled or failed turns.
- Reloading the conversation `init` has just restored does not abandon its own open question.

A scheduling or world-time **clarification** is answered in the unlocked assistant: it
escalates to `require_unlock` with the question shown. A **confirmation** for an action that
may run locked (e.g. an alarm with "confirm actions" on) is asked on the panel only under
`allow_locked`; under `allow_locked_redacted` it escalates, since a hidden-detail confirmation
is not informed.

**General questions** are one-shot: empty history, and `ProcessOptions.lockScreen` keeps
memories and knowledge files out of the prompt (and ignores any history passed). Private
context is kept out of the prompt, not filtered out of the answer; there is no post-hoc privacy
classification. Nothing is persisted to chat history from the lock screen unless the user
taps Open chat (§3a). If the model proposes
a tool, the tool's own lock policy applies (`lockAdmission`) — before admission, contact
resolution, a confirmation card or a read — so a private tool escalates to `require_unlock`
and never runs under the general-question allowance.

## 4. Policy (`lib/lockscreen/policy.ts`)

| Capability | Default | Floor (hard) | Implemented choices |
|---|---|---|---|
| `timers_alarms` (`set_timer`, `set_alarm`) | allow_locked | allow_locked | allow, redacted, require unlock |
| `general_questions` (`get_time`, `general_chat`, world time, model prose) | allow_locked_redacted | allow_locked | allow, redacted, require unlock |

The `general_questions` default (redacted) is a product default, not a runtime limit: 1099
showed "Your answer is ready. Unlock to read it." for arithmetic and small talk exactly as
specified. Settings → Lock screen offers **Allow** (shown and spoken while locked) and the
tests cover all three choices. Whether the shipped default moves to `allow_locked` is an open
product decision.
| `provider_handoff` (external app launch) | defer_until_unlock | defer_until_unlock | defer, require unlock |
| `private_actions` (every other tool, including future ones) | require_unlock | require_unlock | require unlock |
| `lodnarb_app` (chats, settings, memories) | require_unlock | require_unlock | require unlock |

- **Resolution is LODNARB's.** `lockAdmission(tool, gate)` classifies the tool from LODNARB's own
  table; anything not listed is `private_actions`. Model output cannot choose or name a policy.
- **User overrides** live in config key `lockscreen_policy_overrides`. Settings offers only
  implemented choices at or above the floor; writing anything else is refused. Resolution
  clamps to the floor, then raises an unimplemented stored choice to the next stricter
  implemented one. Unknown or unreadable entries are dropped (back to the default).
- **No deferred device actions.** A timer set minutes late is a different timer, so
  `defer_until_unlock` is not offered for timers/alarms or questions.
- **External launches.** The handoff executor takes its lock rule from the `provider_handoff`
  floor, and the native launcher refuses a launch while the keyguard shows. A stricter user
  choice (`require_unlock`) means no pending request is even created while locked. Confirmation
  policy is separate: a provider that needs confirmation asks on the panel; a yes there means
  "hold it", and unlocking is never a confirmation.

## 5. Unlock detection

- `isKeyguardLocked()` is the authority at decision time (native and, through
  `getHandoffDeviceState`, JS).
- Unlock-required flows use the `requestDismissKeyguard` callback.
- Held handoffs are re-evaluated when LODNARB comes to the foreground.
- `USER_PRESENT` is a hint only. On this device SystemUI sends it with `deferralPolicy=2`
  (held until the receiving process is active) and `deliveryGroupPolicy=1` (latest only), so a
  cached LODNARB process does not get it at unlock. While the panel is visible the process is
  active, so the panel's own receiver does get it.
- `addKeyguardLockedStateListener` needs `SUBSCRIBE_TO_KEYGUARD_LOCKED_STATE`. It is not
  requested, and nothing here needs it.

## 6. Known limits (to check on device)

- A locked turn that reaches the model loads it with the panel up; a cold load takes as long
  as it does unlocked.
- **Unlock now** for a deferred handoff opens LODNARB briefly before the provider's app.
- Open chat on a held handoff opens the conversation; the provider then launches on that
  foreground (as with Unlock now).
- Simple arithmetic ("what's 5 times 10 minus 3") goes to the model; a deterministic calculator
  is a roadmap item.
- The headless runtime in bridgeless RN 0.83 is the path RN's own `HeadlessJsTaskService` uses;
  it has not run on a device yet.
