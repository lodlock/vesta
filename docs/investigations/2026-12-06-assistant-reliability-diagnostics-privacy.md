# Investigation: assistant reliability, diagnostic coverage and privacy (2026-12-06)

**Branch:** `rebrand-lodnarb` (`.worktrees/ln`), from `75ddebd`. **Type:** investigation only.
No source code was changed, no APK was built or installed, and no device was touched. The G01
round-two corrections in `75ddebd` are untouched.

**Evidence used:**
- the owner's account of the incident on official APK **1212** (`68fb50a` (pre-rewrite `0fec2e1`)), with its
  screenshot description;
- the source at `75ddebd`;
- parser probes run through Jest against the real parser (a temporary test file, deleted
  afterwards; the inputs and outputs are below);
- a read-only inspection of the archived 1212 APK (`recovery/lodnarb-1212-official/`): the
  `aapt2` manifest dump and the R8 `mapping.txt`. The APK's SHA-256 (`1f957ed0…28e84`) was
  checked before and after and is unchanged.

The diagnostic export `lodnarb-diagnostics-2026-12-06-1817.txt` itself was **not available to
the agent**. Section 3 explains from the source why it could not contain the incident.

Where a finding is an inference rather than an observation, it says so.

---

## Summary

| # | Finding | Kind | BUGS | Goal |
|---|---|---|---|---|
| 1 | Assistant follow-ups are glued raw onto the whole original utterance. They bypass the parser's own answer reader, which thread chat uses, so a bare "7 o'clock" has no anchor and is never read as a time. | Pre-existing defect | #110 | G23 |
| 2 | The compact clock forms that dictation produces ("701 p.m.", "1230 a.m.", "1901") are not read. The utterance becomes "missing time", and the question gives no sign that something was heard but not understood. | Pre-existing defect | #111 | G23 |
| 3 | "seven oh one PM" and "7 oh 1 pm" are silently read as **19:00**, with the minutes turned into an alarm label ("oh one"): a wrong-value action, with no question asked. | Pre-existing defect (**wrong action**) | #112 | G23 |
| 4 | Open chat refuses any card without a complete, successful result: clarify, failed, error, confirm and busy cards. It stays on the card with a notice and has no navigation fallback. There is also no spoken "open chat" command. | Pre-existing design gap | #113 | G23 |
| 5 | Deterministic assistant turns produce no diagnostic record at all. Every existing trace is process-local, and the export has no assistant, navigation or scheduling section. | Pre-existing gap | #114 | G24 (M1) |
| 6 | The provider-handoff trace records every `screen_off`/`user_present` broadcast. That is the "numerous screen-off events" in the export, and they evict real entries from its 60-entry buffer. | Pre-existing defect (noise) | #115 | G24 |
| 7 | The 1212 APK ships Firebase Messaging, Firebase Installations and Google `datatransport` (the Firelog/CCT uploader), pulled in by `expo-notifications`. It has no Firebase configuration, so they are probably inert, but **no network test has established that**. | Privacy audit finding | #116 | G25 |
| 8 | Preserved APKs (1210, 1212) fail the new `verify-apk --output-metadata` check, because their manifest versionName is `0.4.0`, not `0.4.0.<build>`. | G01 follow-up defect | #117 | G01 / G05 |

Root cause of the incident in one sentence: the speech recognizer wrote "7:01 PM" as
**"701 p.m."**, which the parser cannot read (finding 2). Each spoken answer was then appended
raw to the unreadable original, where it still could not be read (findings 1 and 2). The parser
therefore asked the same question again every time, which is genuine parser behaviour, not a
lost state. Nothing was dispatched.

---

## 1. Alarm clarification loop

### 1.1 Path through the code

1. ACTION_ASSIST → the native recognizer → `useAssistStore.handle(transcript, invocationId,
   context)` (`apps/mobile/lib/store/assist-store.ts:894`).
2. `handle` builds `text = previous ? \`${previous} ${transcript}\` : transcript`, where
   `previous` is `get().clarifying` (`assist-store.ts:912-914`).
3. `processDeterministic(text, lang, undefined, owner)` (`lib/orchestrator/orchestrator.ts:777`)
   → `tryDeterministicAnswer(..., pending = null, ...)`. The assist surface **never passes a
   pending clarification** (`orchestrator.ts:680-682`, which says so in a comment).
4. `readScheduling` (`orchestrator.ts:311`): with `pending` null it parses `text` as a **new
   request**: `parseSchedulingCommand(text)`. It never calls `answerClarification`.
5. Ambiguous `missing-time` → `tryDeterministicScheduling` returns the question text
   ("What time should I set it for?", `lib/scheduling/intent-to-tool.ts:216`) →
   `{ resume: reading.text, clarification }` (`orchestrator.ts:724-737`).
6. Back in the store: `phase: "clarify"`, `clarifying: result.resume`, which is the **whole
   combined text** (`assist-store.ts:1082`). `result.clarification` (the parser's own record
   of the family and the missing slot) is **discarded**.
7. Answer → `listenAgain()` → `startAssistCapture()` → a new native invocation → back to step 1
   with `previous` set.

Thread chat does this correctly. It holds the `SchedulingClarification` per conversation
(`lib/orchestrator/pending-clarification.ts`) and completes it with `answerClarification`
(`lib/scheduling/parse.ts:2181`). That function checks that the reply holds only the asked
slot's value, refuses questions, negations and new requests, and **supplies the `at` anchor**
for a bare clock ("7am" → "… at 7am").

### 1.2 Reproduction (the real parser, `now` = 2026-12-06 18:17, English)

| Input to `parseSchedulingCommand` | Normalized | Result |
|---|---|---|
| `Set an alarm for 701 p.m.` | `set an alarm for 701 p m` | **ambiguous missing-time** |
| `Set an alarm for 701 p.m. 701 p.m.` (follow-up 1) | `set an alarm for 701 p m` (repeat collapsed) | **ambiguous missing-time** |
| `Set an alarm for 701 p.m. 701 p.m. 7 o'clock` (follow-up 2) | `set an alarm for 701 p m 7 o clock` | **ambiguous missing-time** |
| `set an alarm 7 o'clock` | `set an alarm 7 o clock` | **ambiguous missing-time** (no anchor) |
| `set an alarm for 7:01 PM` / `7:01 p.m.` / `7 01 pm` / `7.01 pm` | | resolved 19:01 |
| `set an alarm for 7 o'clock` / `seven o'clock` / `7 p.m.` / `7pm` | | resolved 19:00 |
| `set an alarm for 701pm`, `for 1901`, `for 1230 a.m.` | | **ambiguous missing-time** |
| `set an alarm for seven oh one pm` | | **resolved 19:00, label "oh one"** |
| `set an alarm for seven o one p.m.` | | **resolved 19:00, label "one p m"** |
| `set an alarm for 7 oh 1 pm` | | **resolved 19:00, label "oh 1"** |
| `set an alarm for 7:01 PM 7 o'clock` | | resolved 19:01, label "7" (a stray label) |

The same `"7 o'clock"` reply goes through `answerClarification` (thread chat's path) with the
hold `{family: alarm, reason: missing-time, resume: "set an alarm"}` and gives
`set an alarm at 7 o'clock` → **resolved**. Likewise `7:01 PM` and `7:01 p.m.` resolve, while
`701 p.m.` and `seven oh one pm` → `null` (not read as an answer).

### 1.3 Causes

- **#111, compact clock (the first failure).** `scanClock` (`parse.ts:651`) reads `HH:MM` as
  one token, or a number of 23 or less followed by optional minutes. `701` is read as the
  number 701, which is over 23, so it is skipped, and no rule splits a 3–4 digit compact
  reading into hour and minutes. **Inference:** the first utterance was transcribed as "…701
  p.m." too, since the owner's own reply was transcribed that way by the same recognizer, and
  every other form of 7:01 PM resolves.
- **#110, raw concatenation (why "7 o'clock" failed).** The follow-up is appended after
  `p m`, and the generic clock reading needs a preceding `at|by|around|for` or the start of a
  segment (`parse.ts:797-802`). `answerClarification` would have supplied the anchor.
  `clarifying` was **not** lost: if it had been, "7 o'clock" alone would have no scheduling
  family and would have gone to the model, not repeated the question.
- **Genuine ambiguity vs a parsing failure.** Both reach the user as the same
  `missing-time` question, so a reply that contained a time-shaped token the parser could not
  read is indistinguishable from no reply. The parser does distinguish
  `ambiguous-meridiem` (a real ambiguity) from `missing-time`, but it has no
  `unreadable-time` reason.
- **#112, "oh" minutes.** After the hour, `readNumber("oh")` fails, so the minutes default to
  0 and `oh one` falls through to `labelPhrase` as the alarm's label. That is a value
  substitution, which the guards exist to refuse (CLAUDE.md §6). Today it is a silent 19:00
  alarm for a 19:01 request.

### 1.4 Speech-to-text normalization

`normalizeUtterance`/`basicClean` (`lib/scheduling/normalize.ts`) handles `p.m.` → `p m`,
`3pm` → `3 pm`, `7:01` (colon between digits kept), `3.30pm` → `3 30 pm`, and `o'clock` →
`o clock`. It has no compact-digit rule and no `oh`/`o` + digit-word rule. Speech recognition
itself is native and outside the parser; the parser receives the final transcript only.

### 1.5 State, lifecycle, dispatch

- Pending state: `clarifying` (a string) survives the native re-invocation, because Answer
  keeps the phase `listening`, which is in `BUSY_PHASES`, so `endIfSettled` leaves it alone.
  The parser's structured `clarification` is dropped (step 6), which is the defect, not a lost
  string.
- Native/JS boundary: each Answer is a new invocation with a new `sessionId`. The ownership
  token rules are unaffected. Nothing in this incident points at the boundary.
- **No alarm dispatch was attempted.** Every parse was `ambiguous`, which returns prose before
  `executeToolCall`. Nothing records that, though (section 3).
- No model, Needle or FunctionGemma was involved. `processDeterministic` never reaches the
  router lane, and a clarify result never reaches `runModel`.

### 1.6 Proposed correction (not implemented)

1. **Assist follow-ups use the parser's own answer reader** (#110).
   - Keep `result.clarification` in the store next to `clarifying`.
   - Pass it as `pending` through `processDeterministic` (a new optional parameter) into
     `tryDeterministicAnswer`, exactly as thread chat does.
   - `clarifying`/`resume` stays the fallback for world-time questions, which have no
     `SchedulingClarification`.
   - When the reply is not an answer, it is treated as a new utterance, as in thread chat. One
     exception, below: a time-shaped but unreadable reply to a pending time question asks
     again, saying why. It must not fall through to the model.
2. **Read compact and spoken clocks** (#111, #112) in `scanClock`.
   - A 3–4 digit token whose last two digits are 59 or less and whose hour is 23 or less,
     accepted only when an am/pm follows or the token is anchored:
     - `701 pm` → 19:01;
     - `1230 am` → 00:30;
     - `1901` (anchored) → 19:01;
     - `701` without am/pm → 7:01, to which the existing **meridiem question** applies.
   - The existing duration check still excludes `1500 minutes`; a test pins it.
   - `oh|o` + a digit word or digit 1–9 after an hour → minutes 01–09.
   - `seven o'clock` stays as it is (`o clock` is a different two-token form).
   - Italian equivalents get tests, though dictation there produces `19:01`.
3. **Unreadable vs absent:** a new reason `unreadable-time`, used when the anchored slot holds a
   number-shaped token the parser could not read.
   - EN: "I heard ‘701 p.m.’ but couldn't read it as a time. Try ‘7:01 PM’ or ‘seven oh one
     PM’."
   - IT: the same, in Italian.
   - The heard token is echoed only in the UI string, never in a log by default (section 4).
   - Must not create authority: it is a clarification like any other.
4. **Router contract.**
   - Grounding does not call `scanClock`. It keeps its own temporal-evidence patterns,
     written to agree with `scanClock` "by construction" (`lib/scheduling/grounding.ts:95-135`).
   - Today `\b\d{1,2}\s*p\.?m\.?` does **not** match inside `701 p.m.`.
   - The fix should keep the two layers in agreement by adding the compact and `oh` forms to
     grounding too. That **widens grounding's evidence**, so it requires a
     `ROUTER_ADMISSION_POLICY_VERSION` bump (`docs/router-model-contract.md` §4b/§5b).
   - Leaving grounding alone would make the parser resolve a time that grounding refuses: the
     disagreement BUG #29 fixed. Owner decision **D-A4**: bump, which is recommended.

**Regression tests to add:**
- the parser table above, including `1500 minutes`, `for 2026` (not a clock), `701` with no
  meridiem → meridiem question, and IT equivalents;
- an **assist integration test using the real parser** (`processDeterministic` not mocked)
  for: `set an alarm` + `7 o'clock`; `set an alarm for 701 p.m.` (now resolves); an unreadable
  reply → `unreadable-time`, never the model.

Existing assist tests mock `processDeterministic` and assert only the concatenated string
(`lib/store/__tests__/assist-store.test.ts:194-232`); the one real case they cover
(`…tomorrow at four` + `pm`) is exactly the shape raw concatenation happens to handle.

---

## 2. Open chat navigation failure

### 2.1 What happened

The notice "There's nothing from this request to open in a chat yet." exists only in
`openChat` (`assist-store.ts:1225-1237`), so the owner **tapped** Open chat. No spoken "open
chat" command exists anywhere in `lib/` (searched). If spoken through Answer, it would be
appended to the pending clarification and parsed as scheduling.

`openChat` decides `writable`:
- a handoff is pending; or
- the session is this invocation's **and** (it already has a `persistedChatId`, **or** it is
  `complete` with a prompt and a response).

`complete` is set only by `completeSession`, which runs only for:
- a successful deterministic action;
- a finished deterministic answer;
- a successful confirmed action;
- a model answer.

A **clarify** card, a **failed** action (`tool_call` with `success: false`, `error`), a model
`error`, a pending **confirm** (tool) and the busy phases are all not writable. They get the
notice and the surface stays. That is by design (the comment: "no other conversation is offered
in its place"). But the design conflates *transfer eligibility* with *navigation*: when nothing
can be transferred, the user also cannot reach the app.

### 2.2 Proposed behaviour

Open chat **always navigates** into LODNARB. Only two cases still refuse:
- a stale tap (`forSessionId` mismatch, `leaving`);
- the native transfer reporting `not_owner`, where another invocation owns the Activity.

What it carries:

| Card state | What is written | Notes |
|---|---|---|
| Completed model answer | the existing conversation (unchanged) | |
| Completed deterministic action | request + receipt (unchanged) | never re-executed |
| Clarify, scheduling | request (and earlier follow-ups) + the question, as a conversation; then `holdClarification(conversationId, clarification, userMessageId)` | the next typed reply completes it through thread chat's `answerClarification`; nothing executes |
| Clarify, world time | request + the question | no hold (thread chat has no world-time hold) |
| Failed action / deterministic error / model error | request + a truthful failure message | needs a `failure` evidence field; never a success receipt, never re-run |
| Confirm (tool proposal) | request + "Not done: the action was not confirmed" | **owner decision D-A2:** the proposal is declined, not carried, so it can only be dispatched through a fresh request |
| Listening / working / thinking, or the write failed | nothing; a **new empty chat** with a one-line explanation ("The assistant request wasn't finished, so it wasn't moved here.") | ends the turn (`abandonGeneration`); the empty chat follows the conversation-row lifecycle (no zero-message row) |

**Never:**
- the previously selected conversation;
- a fabricated result;
- a repeated action.

**Preserved:**
- exact invocation ownership (`ownedToken`, `transferAssistInvocation`);
- lock-screen authentication. The lock-screen path (`lib/lockscreen/locked-turn.ts:480`) is
  separate and offers Open chat only with a record. Bringing it to the same matrix is a
  follow-up, not part of the first fix.
- profile isolation (the write goes through the existing assist-session persistence).

**Optional, owner decision D-A3:** a spoken "open chat" / "apri la chat" recognized as a surface
command *before* scheduling, only while a card is up.

**Tests:**
- extend `assist-action-history.test.tsx` and `assist-cancellation.test.ts`, which today
  assert the refusal notice, to cover every row above;
- the hold is created exactly once and only for this conversation;
- a second tap joins the first;
- a stale tap opens nothing;
- `not_owner` still fails closed.

---

## 3. Why the diagnostic export had no trace of the incident

What exists (all **process-local**, in memory, cleared by a restart):

| Record | Written by | Covers the incident? |
|---|---|---|
| `turn-trace` (`lib/orchestrator/turn-trace.ts`) | `processMessage` only (`orchestrator.ts:856`) | **No.** The assist surface calls `processDeterministic`, which is never traced. |
| `assist-trace` (`lib/assist/assist-trace.ts`) | `runModel` only | **No.** It is never written for a deterministic or clarify turn, and it is **not in the export** at all. |
| run-record, fallback, ownership, stickiness | the model execution path | No model ran. |
| provider-handoff trace (`lib/frontier-handoff/trace.ts`) | the handoff service, plus **every** `user_present`/`screen_off` broadcast (`service.ts:221-224`) | No. This is where the screen-off lines come from (#115). |
| `console.warn` | various | Goes to logcat, not the export. |

Answers to the questions asked:
- **Never emitted:** yes. No assistant invocation, transcript outcome, parse result,
  clarification transition, Open chat outcome or Done/leave is recorded anywhere.
- **Lost across a boundary:** not the cause. Nothing was emitted to lose. Even the model-turn
  records would not survive a process restart.
- **Stored but omitted:** `assist-trace` (model turns only) is stored but never exported.
- **Removed prematurely:** no.
- **Separate infrastructure:** logcat only.

**Reusable pieces:**
- the `DiagnosticsSection`/`buildReports` export with the clipboard-safe summary;
- `redactSecrets` (the required boundary);
- the bounded-ring pattern of `handoff trace` (60) and `turn-trace`;
- the migration framework (`lib/storage/database.ts`, v19 now);
- the existing evidence-table pattern (`compute_evidence`, `thinking_evidence`).

**Minimum instrumentation for a physical retest of sections 1–2** (proposed as G24-M1, built
as the first slice of the shared foundation in section 4, not as an ad-hoc log):

- **`assist.invocation`**: session id; the clarification-chain id; foreground; token present;
  launch adoption.
- **`assist.transcript`**: language, length, and a **token shape** (`WORD WORD WORD at NUM3
  MER`; digits and words classed, never the text). This content-free shape alone would have
  shown `NUM3 MER`.
- **`scheduling.parse`**: basis (new request / continuation); family; status; reason; slot;
  whether a pending clarification was passed and whether the reply was accepted as its answer.
- **`assist.clarify`**: open / answered / re-asked / abandoned.
- **`action.dispatch`**: tool, attempted yes/no, success, error code, duration.
- **`assist.open_chat`**: the card state, the matrix row taken, and the outcome
  (opened conversation / new empty chat / refused stale / not_owner / persist_failed), with
  durations.
- **`assist.end`**: how it ended (done, back, home, timeout, superseded, open chat).

Requirements:
- persisted, bounded rows (so they survive the process being killed between Done and the
  manual launch);
- an export section "Assistant interactions";
- the clear action and the default-on setting from section 4.

---

## 4. Application-wide local diagnostic logging (recommendation)

**One foundation**, `lib/diagnostics/event-log.ts`, plus one SQLite table (a numbered migration).
Every subsystem emits through it; no subsystem keeps its own disconnected log. The existing
process-local traces stay as they are; their export sections remain the detailed views.

- **Event record:**
  - `id`, `at` (epoch ms), `monotonicMs`, `processStartId`;
  - `category` (lifecycle, assistant, speech, scheduling, navigation, router, model, tool,
    permission, alarm/timer/reminder, network, privacy-policy, error);
  - `event` (a closed enum per category);
  - `outcome` (`ok | refused | failed | cancelled | skipped | unknown`), `durationMs?`;
  - correlation: `invocationId?`, `turnId?`, `actionId?`, `conversationId?`;
  - `fields`: a typed, closed per-event map of **operational metadata only** (codes, counts,
    lengths, enums, the token shape);
  - an optional `content` column, used only under the content opt-in.
- **Two levels:**
  - **Operational** (default **on** during this development stage; a user-visible switch turns
    it off).
  - **Interaction content** (transcripts, prompts, private parameters): **separate explicit
    opt-in**, off by default, with an automatic expiry (for example 24 h), and visibly marked
    in the export.
- **Never logged:** credentials, OAuth tokens, authorization codes, PKCE verifiers, API keys,
  cookies. Enforced by a type that has no field for them, **and** by `redactSecrets` on every
  string, **and** by a test that feeds known secret shapes through every emitter.
- **Retention:** a ring bounded by row count **and** age (for example 5,000 rows / 7 days,
  whichever comes first), pruned on write in the same transaction. Content rows have their own,
  shorter limit.
- **Controls** (Settings → Diagnostics):
  - logging on/off;
  - "include interaction content (expires …)";
  - "Start a reproduction recording" (sets content on with a short expiry and stamps a marker
    event);
  - Clear logs;
  - Export (filtered by time window / invocation).
- **Off means off:**
  - the emitter becomes a no-op, and nothing else in the app reads the log (a test proves the
    app behaves identically with logging off);
  - a write failure is swallowed and counted, never thrown into a user flow.
- **Network metadata:**
  - host, purpose (`model_download`, `chatgpt_plan`, `hf_metadata`), status, bytes, duration;
  - never URL query strings, headers or bodies;
  - recorded only at the existing call sites (`lib/models/hf-client.ts`,
    `lib/models/download-manager.ts`, `lib/chatgpt-plan/*`).
- **Compute evidence:** events reference the existing `compute_evidence` / run-record facts
  rather than restating a compute label. CLAUDE.md §13 still applies: absent stays absent.

**Proposed milestones (G24):**
1. **M1:** the foundation + assistant/scheduling/navigation events + export section + controls
   (section 3).
2. **M2:** lifecycle (cold/warm start, foreground/background, process start id), errors, the
   handoff trace moved onto it (fixes #115 by recording device events only while a handoff is
   held).
3. **M3:** router, model execution, tools and permissions, alarm/timer/reminder dispatch.
4. **M4:** network metadata, privacy/profile policy decisions.

---

## 5. No automatic external reporting: audit

### 5.1 Findings

**JavaScript dependencies** (`apps/mobile/package.json`): no crash reporter, analytics or
update client. No `@sentry/*`, `@react-native-firebase/*`, Bugsnag, Amplitude, Segment or
`expo-updates` (only `expo-updates-interface`, a type package, is installed).

**JS network call sites:**
- `lib/models/hf-client.ts` and `lib/models/download-manager.ts` (a model the user chose);
- `lib/chatgpt-plan/service.ts` and `plan-turn.ts` (user-authorized sign-in and chat).

No push-token request (`getExpoPushTokenAsync`/`getDevicePushTokenAsync` are not called).

**Kotlin sources** (`native/`): no networking (`java.net.URLDecoder` only, in
`SystemActionsModule`).

**APK 1212 manifest and R8 mapping** (read-only):

| Component | Present | Source (inference) | Risk |
|---|---|---|---|
| `com.google.firebase.messaging.*` (49 classes), `FirebaseMessagingService`, `FirebaseInstanceIdReceiver`, `c2dm.permission.RECEIVE` | yes | `expo-notifications` (`ExpoFirebaseMessagingService`) | FCM registration, if FirebaseApp initializes |
| `com.google.firebase.installations.*` (30) | yes | FCM dependency | contacts `firebaseinstallations.googleapis.com` when FCM registers |
| `com.google.android.datatransport.*` (130), the CCT backend, `JobInfoSchedulerService`, `AlarmManagerSchedulerBroadcastReceiver` | yes | Firebase `TransportRegistrar` | **a scheduled, deferred uploader** (Firelog), the "queue and send when connectivity returns" pattern |
| `FirebaseInitProvider` | yes | firebase-common | runs at startup |
| `google_app_id` / sender-id resources | **absent** | no `google-services.json` | FirebaseApp default init should fail, leaving the above idle (**unverified**) |
| `com.google.firebase.analytics.connector.AnalyticsConnector` | 1 interface | firebase-common | interface only; no measurement SDK (0 `measurement` classes) |
| Crashlytics / Sentry / Bugsnag / Flipper / RN devsupport | 0 classes | — | none |
| `expo.modules.updates.*` | meta-data only, `ENABLED=false`, 0 classes | prebuild defaults | inert |
| `com.android.installreferrer` (`InstallReferrerClientImpl` kept) + `BIND_GET_INSTALL_REFERRER_SERVICE` | yes | unknown | local IPC to Play; caller to identify |
| Fresco `OkHttpNetworkFetcher` | yes | React Native images | fetches only an image URL the app renders |
| LiteRT-LM (74), GenieX (88) | yes | router / NPU runtimes | closed or third-party; **network behaviour unaudited** |
| `INTERNET`, `ACCESS_NETWORK_STATE` | yes | required for user-chosen downloads | — |

**Conclusion:** no evidence of active crash reporting or analytics. **"Zero telemetry" cannot
be claimed yet**:
- an unconfigured Firebase/datatransport stack ships in the APK;
- two native runtimes are unaudited;
- no network test has been run.

### 5.2 Recommendations (G25)

1. **Remove what is not needed.** Local notifications do not need FCM. Exclude
   `firebase-messaging` (and with it Installations and datatransport) from the
   `expo-notifications` dependency through a config plugin (Gradle `exclude` plus manifest
   `tools:node="remove"` for the services, receivers and provider). Then verify that local
   reminder notifications still work. **Owner decision D-P1** (a dependency change; it needs a
   physical notification check).
2. **Guard tests:**
   - an APK manifest allowlist in `verify-apk`, which fails on any `firebase`, `datatransport`,
     `crashlytics`, `sentry` or `measurement` component, or on a new exported receiver;
   - a Jest static scan: `fetch`/`XMLHttpRequest`/`WebSocket` only in an allowlisted module
     set, and none in `lib/diagnostics/`.
3. **Network tests (physical), each run on a fresh install with no sign-in and no download:**
   1. Per-UID traffic: `adb shell dumpsys netstats detail`, before and after, for the app UID
      (or PCAPdroid, no root, filtered to the app).
   2. Run the flows: cold and warm launch; assistant alarm; a forced JS error and a forced
      native crash (dev-only hooks); a diagnostics export; airplane mode → a flow → back
      online, then wait.
   3. Expect **zero bytes** apart from a deliberate model download / ChatGPT turn, each tested
      separately and labelled.
   4. `adb shell dumpsys jobscheduler | grep com.postcog.lodnarb`: **no** datatransport or
      other upload job after the offline → online cycle.
   5. A DNS log (Private DNS to a logging resolver): no `*.googleapis.com`,
      `firebaselogging*`, `app-measurement`, `sentry.io` or `expo.dev` lookups.
4. **User-initiated reporting** (PLANNED, later): one "Report a problem" flow.
   - The destination is named before anything is composed, and whether the report is public
     (a GitHub issue) is disclosed.
   - Attaching diagnostics is optional and per category.
   - A full preview with redaction applied, plus manual removal.
   - An explicit Submit; nothing queued; nothing retried in the background.
   - This applies to every privacy profile and preset.
   - Ordinary user-authorized network operations (model downloads, ChatGPT plan, a future
     cloud model) are a separate category, recorded as network metadata, and never a
     reporting channel.

---

## 6. Future onboarding presets (recorded only)

Presets that **initialize** individually customizable settings, not modes:
- **Privacy First**;
- **Balanced/Hybrid**;
- **Functionality First**.

The user can change every setting afterwards. No preset is consent to transmit private
information, and none can enable automatic external reporting (section 5). Per-profile privacy
and isolation (G11) are preserved: a preset initializes a profile's settings and never merges
profiles. Recorded as **G26 (NOT STARTED)** and in `docs/ROADMAP.md`. Not implemented.

---

## 7. G01 follow-ups

- **Four-component versioning** is preserved unchanged. Proposed next base **0.4.1**, pending
  owner confirmation; BUILD stays the allocated versionCode.
- **Historical verification (#117):**
  - `node plugins/build-features.js verify-apk full <1212 apk> --version-code 1212 --commit
    68fb50a…` passes (exit 0);
  - with `--output-metadata <archived output-metadata.json>` it fails: `Manifest versionName
    is '0.4.0', expected '0.4.0.1212'`, and the archived file names `app-release.apk`, not
    the renamed archive copy.

  Proposed: the verifier selects the rule by the artifact's own era. An APK whose embedded
  config predates the four-component scheme is checked against the three-component rule
  (`versionName == base`), stated in the output, never silently. Only new builds are held to
  four components. An explicit `--expected-output-file` handles the archive renaming. Historical
  APKs and archives are not modified.
- **Palette:** still pending owner review (`docs/lodnarb-palette-proposal.md`); unchanged.
- **Allocator:** the `:app:compileDebugKotlin` classification limitation is recorded under
  **G05** in `DEVELOPMENT_INDEX.md` (no allocator change).

---

## 8. Goals, dependencies and sequence

**New goals** (index entries added; branches are proposals and need owner approval):
- **G23 Assistant interaction reliability:** #110–#113. Branch proposal
  `assist-clarification-reliability`.
- **G24 Local diagnostic event log:** #114, #115. M1 is the minimum instrumentation. Branch
  proposal `diagnostic-event-log`.
- **G25 No automatic external reporting:** #116, the network tests and the reporting flow.
  Branch proposals `privacy-no-auto-reporting` (audit/guards), `user-bug-report` (later).
- **G26 Onboarding presets:** NOT STARTED; depends on G11 (profiles), G24 (the logging
  setting) and G25.

**Owner decisions:**
- **D-A1, the base for G23/G24-M1.** The accepted baseline (`integration-2026-10-25`) lacks
  the rebrand. Either wait for G01 acceptance and merge, or approve cutting the branches from
  `rebrand-lodnarb` so the fixes can ride the next LODNARB APK. Recommended: cut from
  `rebrand-lodnarb` **after** the round-3 APK is built, to keep round 3 scoped.
- **D-A2:** how a pending confirm card is transferred (declined + noted is recommended).
- **D-A3:** a spoken "open chat" command.
- **D-A4:** widening grounding evidence for the new clock forms, with a
  `ROUTER_ADMISSION_POLICY_VERSION` bump (recommended).
- **D-P1:** removing FCM / Installations / datatransport from the build.
- **D-V1:** the 0.4.1 base version.

**Recommended sequence:**
1. G01 round 3 (unchanged scope; the palette decision first).
2. **G24-M1** (the foundation slice + assistant events), then **G23** in the same APK, so the
   physical retest of the alarm and Open chat fixes produces evidence.
3. **G25-M1**: the audit guards and the network tests can run on the round-3 APK at once,
   with no code. Removing FCM follows D-P1.
4. G24-M2…M4 alongside the goals they instrument.
5. G26 after G11.

The immediate reliability fixes (G23) and the minimum instrumentation (G24-M1) are small and
TypeScript-only. The broader logging foundation (G24-M2+), the reporting flow (G25-M2) and
onboarding (G26) are separate and must not delay them.
