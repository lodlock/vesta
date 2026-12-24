# Explicit frontier provider handoff

Status: **implemented, including the native launcher and keyguard signal; awaiting physical
validation.** No physical build has run it yet. In particular, the package-pinned ChatGPT Voice
VIEW is untested on a device (only the unpinned form was observed).

Code: `apps/mobile/lib/frontier-handoff/`. It consumes the catalog
(`docs/frontier-provider-catalog.md`) only through the resolver.

## 1. What this is, and is not

| Kept apart | |
|---|---|
| **explicit provider selection ≠ automatic frontier escalation** | Only an utterance in which the user names the provider ("Ask ChatGPT …") enters this path. "Explain quantum mechanics" stays on the local/model route. Automatic escalation is PLANNED and separate. |
| **consumer-app handoff ≠ API/BYOK** | LODNARB hands text (or a voice-mode link) to an installed app. No HTTP call, no key, no response. |
| **handoff success ≠ provider answer** | `launched` means LODNARB handed the request over. It does not mean the provider answered, accepted the prompt, or that the user is signed in. |
| **transport fact ≠ user confirmation policy** | Perplexity's `submission: auto_submit` is shown in the confirmation. It never forces or skips one. The effective `requireConfirmation` policy decides. |
| **locked external request → LODNARB owns pending state** | A lock-sensitive request is never dispatched while locked. LODNARB holds it and decides on unlock. |

## 2. Pipeline

```text
user utterance
  → abandonment (wins)
  → explicit-provider layer   (lib/orchestrator: tryDeterministicAnswer, before scheduling)
      cheap verb gate (no catalog read for ordinary turns)
      → parse against the EFFECTIVE catalog (command.ts)
      → select transport (plan.ts)
      → plan a package-pinned intent (plan.ts)
      → launcher available?            (no → handoff_unavailable)
      → effective requireConfirmation  (yes → hold: awaiting_confirmation)
      → revalidate (catalog, policy, origin)
      → keyguard showing?              (yes → hold: awaiting_device; unknown → refuse)
      → LODNARB foreground-eligible?     (no → hold: awaiting_device; never a forced launch)
      → native launch (one claim, one dispatch; native re-checks keyguard + foreground)
  → scheduling → world time → router → model   (only if the layer stepped aside)
```

A layer answer is a finished deterministic `text` response carrying `handoff { status,
pendingId, awaitingConfirmation }`. It never sets `resume` and never becomes a clarification.

## 3. Grammar (`command.ts`)

Anchored at the start of the utterance, case-insensitive:

```text
Ask <provider> <request>        Chiedi a <provider> <request>
Ask <provider>: <request>       Chiedi a <provider>: <request>
Ask <provider>. <request>       (also ","; dictation punctuates this way)
Open|Launch <provider> Voice    Apri|Avvia <provider> Voice
```

A `.` or `,` counts as a separator only when a space or the end follows it, so
"Ask chatgpt.com …" is not read as ChatGPT. This form was added after build 1097: speech-to-text
produced "Ask chatgpt. This is a LODNARB handoff test.", which the parser had treated as an
ordinary message.

- Provider names are the effective catalog's ids and effective aliases, normalized as the
  catalog normalizes them. There is no second provider-name table.
- The request is the user's text with only the command syntax removed. Outer whitespace is
  trimmed. Nothing else changes (for example, "to" in "Ask Gemini to summarize" stays).
- An **unknown name is not a provider command**. "Ask Bob about dinner" continues down the
  ordinary pipeline. There is no fuzzy matching.
- `empty_payload`: a bare "Ask Claude" is refused, and no request is invented.
- `ambiguous_provider`: one name matches more than one provider, so it is refused.
- `ambiguous_split`: one provider matches under names of different lengths ("claude" and "claude
  ai" in "Ask Claude AI safety …"). It is refused unless a colon marks where the request starts,
  because guessing would edit the request.
- `invalid_provider`: a shadowed or unreadable user record answers to its id. It is refused
  with its error.
- Naming is not eligibility. A disabled provider or transport still parses, and the executor
  refuses it with the reason.

## 4. Transport selection and target identity (`plan.ts`)

Capabilities: `text_handoff` (served by `consumer_app_text`) and `voice_handoff` (served by
`consumer_app_voice`). The kind table is `TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY` in the catalog
types.

Selection never uses array or row order:

1. A provider-level block (`provider_disabled`, `override_unreadable`) refuses.
2. Candidates are the transports of a serving kind. If there are none, the result is
   `no_transport_for_capability`.
3. Only eligible candidates count. If there are none, the result is `transport_disabled`.
4. The catalog's `preferredTransports[capability]` is used when it is eligible.
5. Otherwise the single eligible candidate is used.
6. Otherwise the result is `ambiguous_transport`. The first candidate is never picked.

`preferredTransports` is the one catalog extension this milestone made (see the catalog doc). A
user steers selection by disabling a transport, which is an ordinary override.

**Every handoff intent is package-pinned.** The target package is:

1. the transport's effective `packageName`, when known;
2. otherwise the provider's effective `androidPackage`, when known;
3. otherwise the handoff is refused as `target_not_configured`.

LODNARB never sends a broad share intent hoping the right app wins. It never derives a package
from a label and never searches installed apps. In the shipped catalog only ChatGPT has an
established package. Claude, Gemini, Perplexity, Grok and DeepSeek resolve as
`target_not_configured` until a package is configured.

Four facts stay separate in diagnostics:

- **configured**: the plan has a target;
- **preflight**: `resolvable`, or `unknown` when `resolveActivity` returned null, since package
  visibility can hide an installed app. `unknown` never blocks;
- **launch attempted**;
- **accepted by Android** (`started`), versus `activity_not_found` → `app_unavailable` and
  `security_exception` → `launch_rejected`.

Package visibility is never a prerequisite. LODNARB declares no `<queries>` for providers and no
`QUERY_ALL_PACKAGES`. An explicit-package `startActivity()` does not need the target to be
visible. The generated manifest still carries the Expo template's own `<queries>` (VIEW +
BROWSABLE + https), which this path neither adds nor relies on.

## 5. The intent (`HandoffIntent`)

The intent is a closed shape: `action` (SEND / PROCESS_TEXT / VIEW, also checked against the
per-kind table), a pinned `packageName`, `mimeType` (`text/plain` or null), `textExtra`
(`EXTRA_TEXT` for SEND, `EXTRA_PROCESS_TEXT` for PROCESS_TEXT) and `dataUri`. A VIEW URI must be
a fixed `https:` link with no `{prompt}` template and no credentials. The shape has no
component, flags, arbitrary extras or broadcasts. The planner re-checks what catalog validation
already checked, so a malformed row cannot widen what gets launched. HTTP/API kinds never
reach this path.

**ChatGPT Voice** is the `app_voice` transport, not a special provider. It is a VIEW of
`https://chatgpt.com/voice`, pinned to the provider's verified package `com.openai.chatgpt`
(the route has no package of its own recorded). It carries no prompt. LODNARB does not inject
audio, scrape UI or claim to receive the reply. There is **no unpinned fallback**. If the pinned
VIEW fails, the result is `app_unavailable` or `launch_failed`, never a browser. Physical testing
observed only the unpinned form, so the pinned one is PENDING physical validation.

## 6. Confirmation

The transport's **effective** `requireConfirmation` decides, with no provider exceptions. The
shipped default is `true`, and a user override (`disabled`) is honoured, Perplexity included.
The global `confirm_destructive_actions` setting is about device actions and is not consulted.

The confirmation names:

- the provider;
- that the request leaves the device and LODNARB won't receive the answer;
- fact-driven notes: `auto_submit` → "submits it immediately"; `prompt: appended` → "adds it to
  unsent text"; `account: required` → "requires you to be signed in".

A reconfirmation also quotes the request (truncated). The first confirmation sits directly
under the user's own message, so it does not duplicate the text.

Both surfaces show the first confirmation, and neither goes through `executeToolCall`:

- **Chat** uses the bubble's Confirm/Cancel row, via a `pendingHandoff` pointer in `chat-store`.
- **The assistant overlay** uses its own confirm step, via a `handoffPending` pointer in
  `assist-store`.
  - The request is owned by that one invocation (`assist-session:<id>`).
  - A new invocation, Open Chat, Back/Done or dismissal cancels it.
  - A launch closes the overlay without speaking, because the provider's app is taking the
    screen (and, for Voice, the microphone).
  - Refusals and holds stay on screen and are spoken.

Only a later prompt needs chat: a reconfirmation after unlock, or a confirmation policy that
was switched on while the request was held. On the assistant surface those cases expire or are
refused instead.

**Where the user controls it.** There is one setting per provider transport, so ChatGPT text and
ChatGPT Voice are independent:

- Settings → Frontier providers → *Ask before handoff*: Default / On / Off for shipped
  providers, On / Off for user-created ones (their record has no default to inherit).
- **"Send and don't ask again for this handoff"**, on the chat card and in the overlay, sends
  this request and writes that same policy (`requireConfirmation = disabled` for this transport;
  the record itself for a user-created provider). There is no second preference and no global
  switch, and the `auto_submit` fact is unaffected.

**Assistant-overlay lifecycle** (physical findings on build 1098):

- *Foreground arrival.* An invocation brings a backgrounded LODNARB to the front. That `active`
  transition used to reach `endIfSettled`, which treated the confirm step as settled and
  dismissed it within milliseconds, revealing the chat underneath. `endIfSettled("active")` now
  leaves a confirm step alone; going to the background still ends it (and declines it). This
  also fixes the same latent issue for tool confirmations.
- *Timeout.* A confirm step is a human wait, not model work. It gets the overlay's inactivity
  window (`LONG_ANSWER_IDLE_MS`, 120 s). After that the request is declined, nothing is
  dispatched, and the overlay leaves. Chat confirmations have no timeout beyond the 10-minute
  freshness expiry.
- *Open chat.* Open chat writes the request and LODNARB's question as a **new** conversation and
  re-owns the **same** pending record to it (`reassign`, owner-checked). Its id, state and
  payload are unchanged, so it still dispatches at most once. Opening that conversation shows
  the card again (`openHandoffQuestionFor`). If the hand-over fails, the request is declined
  rather than left without an owner. The lock-screen surface's Open chat uses the same
  transfer, and `reassign` also accepts a held, confirmed request (`awaiting_device`): it moves
  with its `createdAt`, so its freshness is unchanged and it is still decided once on the next
  foreground (`docs/lockscreen-policy.md` §3a).
- *Generalized (branch `assistant-overlay-dismiss-race`, not yet device-validated).* The same
  race ended finished deterministic turns: a timer settles before the invocation's own
  `active` (warm path) or the clock app's pause on `ACTION_SET_TIMER`, and the bare unmount
  showed the full app on the previously selected chat. `lib/store/assist-store.ts` now records
  per-session foreground ownership: the invocation's own arrival (`handle(..., { foreground })`)
  never ends its card, whatever the phase, and a running completion sequence or Open chat owns
  ending its turn. Every exit (Done, Back, timeout, Cancel on a confirmation) finishes the
  Activity; the leave backstop invokes the platform default Back (task moved back, or the
  assistant-created root finished) and never reveals the navigator. Open chat shows only the
  invocation's own conversation, proven selected, or fails closed on the card.
  *Result window (same branch, not yet device-validated).* A completed result card — a completed
  action (`phase: "done"`) or a short model answer (`phase: "answer"`), not failed — stays up through all of its speech and then for a user-set window — Settings →
  Assistant → "Keep results on screen", 5/8/10/15/30/60 s, default 10, config key
  `assist_result_dismiss_seconds` (`lib/assist/result-dismiss.ts`; unset or invalid reads as
  10). The window is armed once, from the later of: speech ended (done, stopped, error, no
  engine, switched off, or the speech ceiling) and the card presented (`AssistOverlay` reports
  its commit via `resultPresented`, and the invocation's own Activity arrival is not still
  pending). It shares the auto-finish slot, so Done, Back, Open chat and a newer invocation
  cancel it; for an action the completion sequence keeps owning the turn through it. Scrolling a
  short answer restarts its window. A long answer (> 420 chars, needs scrolling) keeps its own
  120 s inactivity window restarted on scroll, longer than any choice: a timed window would take
  it away mid-read. Confirm steps (120 s inactivity) and clarify/fallback/unlock/handoff screens
  are unchanged. The card shows "Auto-dismiss in Ns" only while that window is armed: the store
  publishes the armed timer's own deadline (`resultDeadline`, set by `startResultTimer`, cleared
  with the auto-finish slot), and the overlay displays it — one re-render per displayed second,
  never dismissing anything itself, a stable accessibility label and no live region. Open chat
  taps carry the card's session id; a tap on a replaced or departing card opens nothing.
  *Native invocation ownership (same branch, not yet compiled by Gradle or device-validated).*
  TypeScript alone cannot attribute an Activity instance to an invocation, nor tell Home from
  LODNARB's own launches (RN `AppState` is `background` on any `onHostPause`). So each invocation
  now carries an opaque owner token (`LodnarbAssistInvocations.kt`, state machine in
  `AssistInvocationCore.kt`) in its MainActivity intent; hooks the config plugin injects into
  the generated MainActivity (`onCreate`, `onNewIntent`, `onUserLeaveHint`,
  `onSaveInstanceState`, `onDestroy`) bind each instance to a live invocation or dismiss it
  before it is shown. Exits close by token (`finishAssistInvocation`: an assistant-created
  instance is finished, one that has hosted the full app is moved back, an instance owned by a
  newer invocation or the user's own launch is left alone); Open chat transfers the instance to
  the app (`transferAssistInvocation`) as its last step, or fails closed; a newly mounted root
  adopts its Activity through `getAssistLaunch` instead of treating "no pending invocation" as
  an icon launch. That answer is explicit: `app` (the only verified ordinary entry, and it
  still never ends the live invocation whose arrival is still to come), `assistant` / `pending`
  (bound to a live invocation, already handed to JS / still unread — the root then reads it),
  `ended` (dismissed or over), `unknown` (the instance is gone and was not dismissed; nothing is
  ended or closed) and `none` (no arrival in this process: the legacy gate). A recreation
  restores the instance's own saved identity — its token and whether it hosted the full app —
  rather than its launch intent (RN never calls `setIntent` on `onNewIntent`); the saved token
  is re-validated against the live registry, so after process death no card is restored (an
  app-hosting instance moves back, an assistant-only one finishes) and only a fresh Recents
  reopen (a history flag the saved state did not already carry) or a saved full-app state shows
  the app. `onUserLeaveHint` is forwarded as a token-scoped event and ends a settled card
  at once; LODNARB's own `setTimer`/`setAlarm`/recognizer intents carry
  `FLAG_ACTIVITY_NO_USER_ACTION`, so they raise none. The absence of a hint proves nothing and
  is never acted on. Without a token (an older native build) the previous TypeScript-only path
  is kept.

This confirmation is not the future local→frontier escalation consent (PLANNED).

## 7. Pending requests (`pending.ts`, `executor.ts`)

Records live in process memory only. A restart cancels every pending request, and nothing
launches after a restart. The request text is held in memory only until the record reaches a
terminal state. The persisted copy is the user's own message, which is referenced by id.

```text
PendingHandoff { id, origin { surface, conversationId, messageId }, providerId, providerName,
                 transportId, capability, payload (memory only), payloadChars, targetKey,
                 createdAt, updatedAt, state, confirmation (required|waived|accepted),
                 cancelRequested, promptMessageId }

awaiting_confirmation ─yes→ validating ─usable→ launching → launched | failed
        │                      │  └─keyguard / not foreground→ awaiting_device
        │                      └─refusal→ refused / cancelled
        └─no / left conversation / ≥10 min→ cancelled / expired
awaiting_device ─hint + usable: fresh→ validating …
                ─hint + usable: 5–10 min→ awaiting_reconfirmation ─yes→ validating …
                ─≥10 min→ expired
```

- **Usable** means the keyguard is not showing (`isKeyguardLocked() == false`) **and** LODNARB is
  foreground-eligible: its React activity is resumed (native `LifecycleEventListener`) and
  `AppState` is `active`. AppState is used for visibility only, never as a lock signal.
- **Re-evaluation triggers** are hints, not authority: the native `ACTION_USER_PRESENT` event,
  and an AppState transition to `active`. On each trigger `reevaluateHeld` re-reads the keyguard
  and foreground state. If either says no, nothing happens and records stay held (or expire by
  age). If both say yes, each held record is decided once by age.
- **Freshness** (`DEFAULT_FRESHNESS_POLICY`, a parameter rather than scattered constants;
  user-configurable windows are PLANNED). Age is measured from the request:
  - under 5 min: completes;
  - 5–10 min: asks again ("Do you still want me to send this request?");
  - 10 min or more: expired, and reported.

  A clock that runs backwards counts as `reconfirm`, never `fresh`.
- **Duplicate prevention:** a synchronous state transition claims a record (`validating`, then
  `launching`), so two confirms or two device events dispatch at most once.
- **Cancel means cancel.** A held record is cancelled outright. A claimed record gets
  `cancelRequested`, which is checked before launch. `launching` is too late, and the result
  says `not_pending`.
- **Ownership:** confirm and cancel must come from the same `{surface, conversationId}`.
  Otherwise the result is `not_owner` and nothing changes. Leaving or deleting a conversation
  cancels its questions that are waiting for the user. A request that was already confirmed and
  is only held for the device is not cancelled by navigation.
- **Revalidation immediately before every dispatch:** the catalog is re-read; the provider is
  checked by id (removed → `changed_while_pending`, disabled → `provider_disabled`); the same
  transport by id is required (disabled → `transport_disabled`, never re-selected); the
  re-planned target must equal the original (`changed_while_pending`); the origin message must
  still exist (`origin_invalid`). If confirmation was waived and policy now requires it, the
  user is asked.
- **Unlock hint:** on the OnePlus test device (builds 1097 and 1098) `screen_off` arrived and
  `user_present` never did. The foreground transition is therefore the re-evaluation trigger that
  has been observed to work; `user_present` is treated as an optional hint (recorded in the local project handoff).
- **Lock policy:** an external launch is the `provider_handoff` lock capability, whose floor is
  `defer_until_unlock` (`docs/lockscreen-policy.md`). No catalog `lockScreenEligible` override
  can permit a launch while the keyguard shows. An `unknown` keyguard state is refused
  (`lock_state_unavailable`) and never read as unlocked. From the lock-screen surface the
  request is owned by `lock-assist:<invocation>`; it is held there and continues on LODNARB's next
  foreground after unlock, and a stricter user choice (`require_unlock`) creates no pending
  request while locked (`docs/lockscreen-policy.md` §3).

## 8. Native bridge

Files: `native/android/.../LodnarbProviderHandoff.kt` (closed request shape, keyguard read,
launch and error translation) and `SystemActionsModule.kt` (methods, lifecycle, receiver). The
TS wrapper is `lib/native/provider-handoff.ts`, and the wire mapping is
`lib/frontier-handoff/native-request.ts`. No config-plugin or manifest change was needed:
`with-system-actions` already copies every Kotlin file in that directory.

| API | Contract |
|---|---|
| `launchProviderHandoff({ kind, packageName, mimeType, text, uri })` | `kind` ∈ `send` / `process_text` / `view` → `ACTION_SEND` / `ACTION_PROCESS_TEXT` / `ACTION_VIEW`. No action string is accepted. Unknown keys or non-string values → `invalid_request`. `setPackage(packageName)` is mandatory: no chooser, no component, no unpinned path. The intent carries `FLAG_ACTIVITY_NEW_TASK` so the provider opens in its own task. Send/process_text require `text/plain` and non-blank text (`EXTRA_TEXT` / `EXTRA_PROCESS_TEXT`). View requires an `https` URI with a host and no user info. Re-checks `isKeyguardLocked()` (→ `keyguard_locked` / `keyguard_unknown`) and that LODNARB's activity is resumed (→ `not_foreground`). Then it calls `startActivity` from that Activity. Resolves `{ status, preflight?, errorClass?, message? }`, status ∈ `started`, `activity_not_found`, `security_exception`, `invalid_request`, `keyguard_locked`, `keyguard_unknown`, `not_foreground`, `launch_failed`. It never throws. |
| `getHandoffDeviceState()` | `{ keyguard: "locked" \| "unlocked" \| "unknown", foreground: boolean }`. |
| event `lodnarbHandoffDevice` | `"user_present"` / `"screen_off"`, from a receiver registered on the application context while the process lives (`RECEIVER_NOT_EXPORTED` on API 33+; not in the manifest). It only emits. It never starts an activity. |

A background activity start is never attempted: the launch requires LODNARB's own resumed
activity. Android's background-activity-launch refusal is therefore not expected on this path.
If it occurs it is not reported as an exception, so it cannot be observed separately.
`started` means Android accepted the start. It does not mean the provider received, submitted
or answered anything.

## 9. Diagnostics (`trace.ts`)

Diagnostics keep a process-local ring of events. The exported Diagnostics report includes it as
the "provider handoffs" section. Events:

- `command_parsed` (syntax, capability, payload length);
- `transport_selected` (rule, preference origin, action, catalog version);
- `confirmation_requested` / `_waived` / `_accepted` (policy value, origin, override);
- `lock_blocked`, `foreground_blocked`, `foreground_eligibility`, `lock_state_unavailable`;
- `device_event` (`user_present` / `screen_off`) and `device_reevaluation` (trigger, keyguard,
  foreground, held count);
- `freshness`, `expired`, `cancelled`, `revalidation_refused`;
- `dispatch_attempted` (action, pinned package, package source/origin, payload length,
  keyguard, foreground);
- `launch_result` (configured, preflight, native status, accepted, `errorClass`, redacted error,
  `responseChannel`).

The request text is never recorded. Native error strings go through `redactSecrets`.

## 10. Authority

Handoff is a LODNARB capability reached only from the deterministic layer for a user utterance.
It is **not** in `MVP_TOOLS`, the dispatcher, the model tool prompt or the router's tool surface.
A model-proposed `provider_handoff` call is an unknown tool. Only the orchestrator's layer and
the chat store import the service, and a test enforces that. The handoff modules import no
dispatcher, tool registry, router, guards or native bridge.

## 11. Not in this milestone (PLANNED)

- physical validation (including the pinned ChatGPT Voice VIEW);
- a settings UI for package overrides of shipped transports (the store/patch already supports
  `packageName` / `androidPackage`);
- user-configurable freshness windows;
- `deep_link` text handoff (`{prompt}` URIs);
- automatic frontier escalation and its consent gate;
- API/BYOK.
