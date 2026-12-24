# Assistant reliability sequence: implementation and validation report (2026-12-06)

**Branch:** `rebrand-lodnarb` (worktree `.worktrees/ln`), continued from `bd09008`, per owner
decision D-A1.

**Not done (not authorized):** APK build, installation, device change, merge, push, repository
rename, destructive cleanup and any Gradle run. No historical APK or archive was touched.
**Stopped for owner review** before the next official release.

| Commit | Scope |
|---|---|
| `814ac13` | G24-M1: persisted local diagnostic event log with assistant events; #114, #115 |
| `84f7ad9` | G23: dictated clock readings, parser-read follow-ups, Open chat transfer, spoken "open chat"; #110–#113; D-A2, D-A3, D-A4 |
| `aea9302` | D-V1: base version 0.4.1; era-aware historical APK verification (#117) |
| `b7c6a99` | theme architecture proposal, D-P1 findings and removal mechanism, this report, goal docs |
| *(follow-up docs commit, Part 3)* | owner review follow-up: theme decisions, historical APK verification, the 1212 continuity finding and its regression tests, G25-M1 migration requirements, update-discovery plan, round-3 checklist |
| `b5bceab` | Part 4: #118 truthful refusal wording and LODNARB attribution; #119 audit; execution-policy plan |
| `b9be586` (branch `scheduling-intent-admission`) | Part 5: #119 fix, scheduling intent admission (E-1); #120 recorded |
| *(Part 6 commit, same branch)* | Part 6: #120 fix, polite requests; reported speech; #121 recorded; optional action suggestions planned (§10 of the execution-policy plan) |

---

## Part 1: Implementation

### G24-M1: local diagnostic event log (`814ac13`)

**Storage**
- `lib/diagnostics/event-log.ts`, stored in migration 20, `diagnostic_events`.
- Events are queued synchronously and flushed in batched transactions.
- Retention: 5,000 rows or 7 days. Process start is recorded as a lifecycle event.

**What is recorded** (`lib/assist/assist-events.ts`, emitted from `assist-store`)
- invocations, with whether a native owner token is present;
- a content-free transcript shape;
- the deterministic layer and the scheduling parse summary;
- clarification transitions;
- confirmation transitions;
- every dispatch, with tool, outcome, error code, source and action id;
- model routing;
- Open chat (trigger, card phase, row, result);
- native finish and transfer outcomes;
- how the interaction ended.

Events are correlated by process, invocation, clarification chain and action ids.

**Privacy**
- Structured fields only.
- Credential-named keys are dropped, and every string passes `redactSecrets`.
- Spoken words are stored only under the separate 24-hour content opt-in, and only for events
  emitted while it is live. Turning the opt-in off blanks all stored content.
- Nothing is transmitted.

**Controls** (Diagnostics → Event log)
- Logging on/off, on by default. Off means nothing is written after the `log_disabled` marker.
- The content opt-in, a reproduction marker, and Clear.
- The log appears in the report as "assistant interactions (event log)".

**#115**
- Device screen/user-present events are recorded in the handoff trace only while a handoff is
  `awaiting_device`.

### G23: assistant interaction reliability (`84f7ad9`)

**#111 and #112: the parser** (`lib/scheduling/parse.ts`)
- Compact clocks are read: `701 p.m.`, `1230 a.m.`, and `1901` when anchored.
- `oh`/`o` plus one digit is read as minutes, so "seven oh one PM" → 19:01 and nothing is
  labelled "oh one".
- A time-like token that cannot be read becomes the new `unreadable-time` clarification, which
  says what was heard. It is never dropped or reinterpreted.
- An impossible hour with a meridiem ("19 pm", "19:01 pm") is no longer accepted. This was a
  pre-existing defect.

**#110: follow-ups** (`assist-store`, orchestrator)
- The store keeps the parser's structured clarification and passes the raw reply to
  `processDeterministic(…, pending)`, which reads it through `answerClarification` /
  `unreadableAnswer`.
- Concatenation remains only for world time.

**#113, D-A2 and D-A3: Open chat** (`assist-store.openChat`, `lib/assist/open-chat.ts`,
`app/_layout.tsx`)
- Open chat always navigates. Each card carries what it safely can:

| Card | What Open chat carries |
|---|---|
| completed | its receipt |
| handoff | re-owned |
| clarify | request and question written; question re-held per conversation, so a typed answer completes it |
| confirm (D-A2) | card confirmation invalidated first; proposal written as a toolCall with no result and armed for a fresh confirmation in the chat |
| failed | the truthful failure, with the attempted action's failed receipt |
| unfinished or unwritable | a new empty chat with an explanation |

- The only refusals left are a stale tap, a card already leaving, and a native owner that is
  not this invocation. All of them fail closed on the card.
- **Spoken "open chat"** (`lib/assist/open-chat-command.ts`) is a whole-utterance EN/IT
  command. It is checked before any deterministic layer, adopts the live card, and takes the
  button's path. It authorizes nothing.

**D-A4**
- Grounding's temporal evidence now matches the new forms.
- `ROUTER_ADMISSION_POLICY_VERSION` 1 → 2, with the example manifest and
  `docs/router-model-contract.md` updated.

**Unchanged by design**
- deterministic-first execution;
- invocation ownership and native tokens;
- duplicate-dispatch protection (Open chat never re-runs);
- profile/conversation isolation of held clarifications.

The lock-screen Open chat path (`lib/lockscreen/locked-turn.ts`) is unchanged. It is a
recorded non-goal.

### D-V1 and #117 (`aea9302`)

- `app.json` `expo.version` is `0.4.1`. BUILD stays the allocated versionCode.
- `verify-apk` chooses the manifest-version rule by the APK's **own** embedded build number:
  - at or below `LAST_PRE_SCHEME_BUILD` = 1212, versionName = base (the original rule);
  - above it, MAJOR.MINOR.PATCH.BUILD.
- The output states the rule applied. `--output-file` names Gradle's file for a renamed archive
  copy.
- `build-release.ps1` pins `--version-rule four-component`, so a new build is never judged by
  the historical rule. Requirements for new APKs are not weakened.

### Documentation (docs commit)

- `docs/theme-architecture.md`:
  - typed semantic tokens;
  - light (mist `#EAF1EF`) and dark presets;
  - validated overrides with individual and full reset;
  - reactive resolution;
  - native access before JS;
  - draft-theme plan for the future editor;
  - a token inventory with computed contrast;
  - Android-controlled surfaces;
  - stages T1–T5;
  - decisions T-1…T-4.

  Not implemented.
- `docs/investigations/2026-12-06-d-p1-local-notifications.md`: D-P1 findings and the proposed
  G25-M1 removal mechanism. Not implemented.
- D-P1 is recorded as resolved in G25, BUGS #116, the ROADMAP, G11 (profile invariant), MCP CL2
  and the handoff.

---

## Part 2: Validation

| Check | Result |
|---|---|
| Full Jest (after all three code commits) | **357 suites, 6,719 tests, all passing** |
| `tsc --noEmit` | clean |
| ESLint on the changed files | 0 errors. Warnings are pre-existing (`orchestrator.ts` unused imports and duplicate import) plus none new |
| Control-byte scan (`\x08`) on `lib`, `app`, `components`, `plugins` | none |
| Gradle / APK | **not run** (not authorized; even `compileDebugKotlin` consumes a build number) |

**One intermittent failure seen during the D-V1 run.** "concurrent allocation › never issues one
number twice across processes and worktrees" failed once under full-suite load. It passed twice
in isolation, and the final full run passed. This is consistent with the known Windows lock
issue (BUGS #93). It is not caused by these changes.

### New and changed tests

| Area | Tests |
|---|---|
| Event log (real SQLite) | `lib/diagnostics/__tests__/event-log.test.ts` (11): restart persistence, retention, clear, off-means-off, setting persistence, content opt-in and expiry, credential exclusion, export format |
| Migration | `migrations.test.ts`: v19 → v20 creates only `diagnostic_events` |
| Assistant events | `lib/store/__tests__/assist-event-log.test.ts` (5) |
| #115 | `lib/frontier-handoff/__tests__/native-bridge.test.ts` |
| Parser forms | `lib/scheduling/__tests__/dictated-clock.test.ts`: initial requests and follow-ups for 7:01 PM, 701 p.m., 1230 a.m., 1901, seven oh one PM, 7 o'clock; genuine AM/PM ambiguity; malformed forms (1375 pm, 19:01 pm, 19 p.m., stray residue); valid labels; durations and years not misread; Italian; grounding agreement; policy v2. **Explicit regression:** "seven oh one PM" → 19:01, not 19:00 labelled "oh one" |
| Real-parser follow-up | `lib/orchestrator/__tests__/deterministic-follow-up.test.ts`: the incident utterance proposes 19:01 directly; unreadable → "7 o'clock PM" → 19:00; "seven oh one PM" answers missing-time as 19:01; a non-time reply is not stuffed into the slot |
| Open chat matrix | `lib/store/__tests__/assist-open-chat-transfer.test.ts`: raw reply and structured question passed (#110); clarify re-held once with the user-message id; D-A2 invalidation and unexecuted carry, with the card unable to confirm afterwards; `not_owner` fails closed; stale tap refused; spoken command adopts the card and is never parsed; spoken command with no card opens an empty chat |
| Open chat helpers | `lib/assist/__tests__/open-chat.test.ts` (`openAssistChat`: new empty chat with notice, proposal armed on the exact conversation, arm failure throws); `open-chat-command.test.ts` (EN/IT positives; content-like negatives such as "open chat GPT and ask…", "how do I open a chat", "don't open the chat") |
| Updated to the new behaviour | `assist-action-history` (confirm card carries unexecuted; failure written truthfully), `assist-cancellation` (generating → this turn abandoned, new empty chat), `assist-dismiss-race` (write failure → empty chat; empty chat unshowable → card stays), `assist-store`, `assist-isolation`, `assist-result-window` (call arity) |
| Policy bump | `host-envelope.test.ts` (v2), example manifest |
| D-V1 / #117 | `plugins/__tests__/build-features.test.ts`: era rule; 1212 accepted under its own rule; pre-scheme still exact; renamed copy with `--output-file`; CLI states the rule; new builds pinned to four-component, including a check that `build-release.ps1` passes the pin; `brand.test.ts` / `host-envelope.test.ts` at 0.4.1 |

### Outstanding validation (needs an owner-authorized APK)

**Physical retest**
- the incident's exact utterances ("Set an alarm for 701 p.m.", then "7 o'clock");
- "seven oh one PM";
- Open chat from the clarify, confirm, failed, done and generating cards, by tap and by voice;
- the confirm card needs a fresh confirmation in chat;
- Done/Back/Home unchanged.

**Event log**
- the event log survives an app restart on the device;
- native transfer and finish outcomes appear correlated;
- export, Clear and the opt-in behave as the unit tests show.

**#117**
- ~~run `verify-apk` against the archived 1210 and 1212 files~~ **done** (Part 3, §3.1).

**G25-M1 and theme T1**
- not started. Theme decisions are settled (§3.3); T1 waits for the owner's review of
  `docs/theme-architecture.md`. G25-M1 waits for the round-3 physical validation (§3.4).

The full physical list is `docs/reports/2026-12-06-round3-physical-checklist.md`.

## Blockers

None for the scoped work. Everything further needs owner review or authorization:
- the official build;
- the physical retest;
- the theme decisions T-1…T-4;
- starting G25-M1;
- the merge;
- the rename.

---

## Part 3: Owner review follow-up (2026-12-06)

No APK, installation, theme implementation, notification replacement, merge, push or Gradle
run. Historical artifacts were read only.

### 3.1 Historical APK verification (#117)

Run from `apps/mobile` at `b7c6a99` with the revised verifier, against the preserved official
APKs and **their original Gradle `output-metadata.json`**:

- 1210: `recovery/lodnarb-1210-official/LODNARB-1210-full-caf92cb-official.apk`, metadata
  `original-build-outputs/apk/output-metadata.json` (`versionCode` 1210, `versionName` `0.4.0`,
  `outputFile` `app-release.apk`), commit `e3ccf9ac81d283638815260be8bfef7443a1116d`.
- 1212: `recovery/lodnarb-1212-official/LODNARB-1212-full-0fec2e1-official.apk`, metadata
  `original-build-outputs/outputs/apk/release/output-metadata.json` (`versionCode` 1212,
  `versionName` `0.4.0`, `outputFile` `app-release.apk`), commit
  `68fb50a762a6dd3f6336aa0ecba1459d9aba4edb`.

| Case | Command shape | 1210 | 1212 |
|---|---|---|---|
| Historical rule, archived copy | `verify-apk full <apk> --version-code N --commit C --output-metadata M --output-file app-release.apk` (rule by era, the default) | **exit 0**: `APK features: NPU: on · Router: on · Scheduling-only: off`, `APK version: 0.4.0`, `Version rule: pre-scheme (build <= 1212), manifest versionName MAJOR.MINOR.PATCH` | **exit 0**, identical lines |
| Same, `--version-rule by-era` explicitly | | exit 0 | exit 0 |
| Gradle's original `app-release.apk` copy, no `--output-file` | | exit 0 | exit 0 |
| **New-release rule** pinned, as `build-release.ps1` does | `… --version-rule four-component` | **exit 1**: `MISMATCH: Manifest versionName is '0.4.0', expected '0.4.0.1210' (MAJOR.MINOR.PATCH.BUILD).` | **exit 1**: `… expected '0.4.0.1212' …` |
| Archived name without `--output-file` | | — | exit 1: `output-metadata.json describes app-release.apk, not LODNARB-1212-full-0fec2e1-official.apk.` |
| Wrong build number (1210 for 1212) | | — | exit 1: `build number is 1212, but this run allocated 1210.` |
| Wrong commit | | — | exit 1: `built from commit 68fb50a…, but this run built e3ccf9a…` |
| Wrong metadata (1210's for 1212) | | — | exit 1: `Manifest versionCode 1210 differs from the APK's embedded build number 1212.` |
| Wrong profile (`default`) | | — | exit 1: `Expected NPU=off; generated stamp says on.` / `Router=off` |
| Signer | `release-signing.js verify-apk <apk> --mode official` | exit 0, `CB:75:2B:5C…65:79:CB (CN=LODNARB, O=PostCog)`, pinned | exit 0, same |

Conclusion: historical three-component versions are accepted under their original rule, and
the four-component MAJOR.MINOR.PATCH.BUILD rule that new releases must meet still refuses them,
so new-APK requirements are not weakened. `build-features.test.ts`: 60/60.

**Artifacts untouched:** all 48 files under both archive folders were hashed (SHA-256) and
listed with size and modification time before and after: identical. The recorded `SHA256SUMS`
(APK, mapping) and `SHA256SUMS.original` (9 and 24 original outputs) all verify.

### 3.2 Pre-upgrade finding on 1212: deterministic → model continuity (BUGS #118)

"Set an alarm for 1001 pm" → deterministic "What time should I set it for?" → "1001 pm" →
"You didn't ask for an alarm…" attributed to Qwen3 4B.

- **Not lost context.** The clarification is persisted as an ordinary assistant message and
  replayed into the model's history; only in-memory failure bubbles are skipped; a
  two-message conversation is nowhere near the 20-message window.
- **Not a model misreading.** The sentence is LODNARB's own `unrequestedActionRefusal`. The
  model proposed `set_alarm` from that context; the guard refused because 1212's parser could
  not read "1001 pm", so no scheduling authority existed. Correct by the context-is-not-authority
  invariant.
- **Addressed by G23:** both utterances are now read by the parser (22:01, no model), and an
  unreadable time-shaped answer re-asks deterministically.
- **Remaining defects (open, not fixed):** the refusal wording is false when the user had asked
  and the parser's own question was pending; and the producer line attributes the guard's
  sentence to the model. Both are recorded in BUGS #118.
- **Regression tests:** `lib/orchestrator/__tests__/deterministic-model-transition.test.ts`
  (10, real orchestrator, assertions on the model's actual `CompletionMessage[]` input with
  synthetic thread fixtures in chat-store's stored shapes). All pass.

### 3.3 Theme decisions recorded

`docs/theme-architecture.md` §6: T-1 follow the system appearance by default with explicit
Light/Dark overrides (effective when T4 ships; light until then); T-2 white bordered assistant
bubbles; T-3 mist splash, offline integration check passed (transparent field, §4.2), physical
check at T4, ivory kept if it fails; T-4 `#36704F`. The user-overridable architecture and the
live miniature interface preview (§2.6) are kept as requirements. Not implemented.

### 3.4 G25-M1 migration requirements

`docs/investigations/2026-12-06-d-p1-local-notifications.md` §5a–§6: the replacement waits for
round-3 validation. Because expo-notifications stores pending reminders only as Java-serialized
objects in its own SharedPreferences, the migration is a bridge release (LODNARB-owned
reminder table, import while expo is present) then the swap, with explicit legacy-alarm
cancellation, idempotent re-arm, same channel ID and reboot/package-replaced recovery, so no
reminder is lost or delivered twice. The 1212 archive confirms the push stack (27 manifest
lines; Firebase Messaging, Installations and DataTransport in `sdkDependencies.txt`).

### 3.5 Distribution-aware update discovery (plan only)

ROADMAP "Distribution-aware update discovery" and `DEVELOPMENT_INDEX.md` G19-M1, cross-referenced
with G25. Not implemented.

### 3.6 Validation of this follow-up

| Check | Result |
|---|---|
| New test file | 10/10 |
| Full Jest | **358 suites, 6,729 tests, all passing** (one more suite and 10 more tests than Part 2) |
| `tsc --noEmit` | clean |
| ESLint, new test file | 0 errors; 1 `import/first` warning (the same jest.mock-before-import pattern as `unrequested-action.test.ts`) |


## Part 4: BUGS #118 correction, #119 intent-admission audit, execution-policy plan (2026-12-06)

### 4.1 #118 corrected in source

The refusal itself was correct. Its explanation and its attribution were wrong. Every
safeguard is unchanged: the same calls are refused, and grounding, confirmation, cancellation,
pending-question lifetime, profile isolation and duplicate protection are untouched.
`ROUTER_ADMISSION_POLICY_VERSION` stays at 2, because only the wording changed.

| Change | Where |
|---|---|
| The refusal sentence comes from structural rejection evidence, as a `basis`: `unanswered-question`, `other-family`, `withheld` or `no-request` (EN/IT). Genuine ambiguity and unreadable time answers are asked about deterministically before the guard. | `lib/guards/admission.ts` (`UnrequestedEvidence`, `UnrequestedBasis`); evidence built in `runTurn` |
| Dispatch failures are classified (`ToolCallResult.errorCode`): `permission_denied`, `lock_policy`, `invalid_parameters`, `ungrounded`, `inadmissible`, `time_in_past`, `unknown_tool`, `action_failed`. | `lib/orchestrator/types.ts`, `tool-dispatcher.ts`, `lib/native/reminders.ts`, `system-actions.ts` |
| The producer record carries `action.refusal {rule, basis}` and `action.failure`. Detailed rows add Refused by, Refusal reason, Refusal basis, Failure and Dispatch. | `lib/orchestrator/message-producer.ts`, `orchestrator.ts` |
| On a model message whose text is LODNARB's own, the compact and detailed line keeps the model's name and metrics and adds "Reply written by LODNARB: the model proposed …; refused (…), not dispatched". | `producerAttributionNotice`, `components/GenerationMetadataLine.tsx` |
| The turn-trace outcome records `rule/basis`, the structural reason and "not dispatched". | `orchestrator.ts` |

### 4.2 #119 intent-admission audit (open; not fixed)

The parser admits scheduling **vocabulary**, not an affirmative request to act.
- Statements open clarifications.
- Narrative and quoted utterances resolve actions; a timer starts unconfirmed.
- "an alarm" is read as 13:00.
- Calendar nouns grant the model deferred authority.
- Correction-shaped answers to a pending question are not accepted.

1212's parser (`68fb50a`) gives identical results on every audited case, so this is not a G23
regression. Pending questions do not trap the user: a topic change, a question or "never mind"
leaves nothing pending. The full table is in BUGS #119. The context-dependent case ("wake me up
in the afternoon, babe") is left to the execution policy.

### 4.3 Execution policy (plan only)

`docs/investigations/2026-12-06-execution-policy.md` covers:
- the reusable mechanisms: the lock-policy ladder, the routing-override column, the frontier
  overlay, scheduling authority, the single dispatch boundary and the producer record;
- the owner's requirements;
- the proposed four modes and five enforcement points;
- the test matrix;
- the sequence: #119, then EP1–EP6 under G11;
- decisions E-1…E-6.

### 4.4 Tests and validation

| Check | Result |
|---|---|
| New `lib/scheduling/__tests__/intent-admission-audit.test.ts` | 45 tests: 22 pass as correct behaviour; 23 `it.failing` record #119 defects |
| `deterministic-model-transition.test.ts` | 10 → 27 tests: #118 wording, producer and permission cases; pending-question flows (topic change, statement, "never mind", negated reply, valid answers); 3 `it.failing` correction-shaped answers |
| `admission.test.ts` | new wording per basis (EN/IT); no sentence says "didn't ask"; evidence never changes whether a call is refused |
| Producer format and line tests | attribution notice, refusal/failure/dispatch rows, a permission denial is not a refusal |
| `unrequested-action.test.ts` | 4 assertions updated from the old sentence to the new basis-specific sentences |
| Full Jest | **359 suites, 6,804 tests, all passing** |
| `tsc --noEmit` | clean |
| ESLint on changed files | no new errors. The one error, `import/namespace` on `reminders.ts:27` (`AndroidImportance`), is present in the committed file too |

## Part 5: #119 scheduling intent admission, fixed in source (2026-12-07)

**Owner decision E-1 (approved):** fix #119 before the next official APK.

**Branch lineage:** `scheduling-intent-admission`, created in the existing `.worktrees/ln` from
`rebrand-lodnarb` at `b5bceab`, so it carries every rebrand, G23, G24-M1 and versioning
correction. `rebrand-lodnarb` is unchanged. No new worktree, merge or push.

### 5.1 What changed

- **Intent before values.** `asksForScheduling` (`lib/scheduling/parse.ts`) decides whether the
  user is asking for a scheduling action before any value is read. A clause outside double
  quotation marks must open, after fillers and a vocative clause, in one of three frames:
  imperative ("set …", "wake me …", "imposta …", "mettilo …"), desire ("I want / need / have to
  / I'd like (to) / let's / can you …", "voglio / vorrei / puoi …", the reminding idiom), or a
  verbless nominal command ("timer 10 minutes", "7 am alarm", "meeting with Bob tomorrow").
  It reads shape, not a list of narrative verbs; no model is involved.
- **Quotations** never make a request and never add a family; a quoted alarm label still works.
- **"an alarm"** is no longer 13:00: a segment-opening article is not an hour.
- **Declines are clean:** `none` with no `deferred`, so no clarification is opened and the model
  is granted no scheduling authority (calendar nouns in statements included).
- **Correction-shaped answers** ("Actually, make it 8 PM", "make it 8 PM", "actually 8 pm",
  "8 pm instead", "I mean 8 pm") complete a pending duration/time question when the last
  correction segment is only the value. Applies on thread chat and the assistant surface.
- **Router lane:** a routed scheduling proposal on an utterance the gate rejects is not
  dispatched; it escalates to the model route (producer record `escalation: not_requested`).
  The model route was already bounded by parser authority, so all three paths now apply the
  same intent test.
- **Unchanged:** grounding, confirmation policy, cancellation, the one-turn per-conversation
  pending state, profile isolation, duplicate protection, the G23 compact-time readings and
  #118's truthful refusal and attribution.
- **Policy version:** `ROUTER_ADMISSION_POLICY_VERSION` stays 2. Every change is a new refusal
  for routed calls; the widened answer reader acts only on the deterministic path, before the
  router lane. Recorded in `lib/guards/admission-policy.ts`; no compatibility test changes.

### 5.2 Remaining, recorded separately

- **#120 (open, pre-existing, fails closed):** "can you set an alarm for 7" is declined by the
  parser as a question, and the model's proposal is refused; nothing is set. Owner decision.
- **By design:** "hey babe wake me up at 7" with no comma is no longer deterministic; with a
  comma it is. "wake me up in the afternoon, babe" is still a command (execution policy,
  PLANNED). An unquoted "she said, set an alarm for 7" contains a request clause.

### 5.3 Tests and validation

All dispatch checks use synthetic mocks of the native modules; no real alarm, timer, reminder or
event is created.

| Check | Result |
|---|---|
| `intent-admission-audit.test.ts` | 45 → 87 tests. The 23 former `it.failing` defects are ordinary tests; added statements, stories, hypotheticals, bare nouns, whole-utterance quotations, Italian, and the requests that must stay deterministic (imperative, desire, nominal, vocative, quoted labels, reminding idiom, Italian clitics) |
| `deterministic-model-transition.test.ts` | 27 → 53 tests, confirmations **off**. The 3 former `it.failing` answers (plus 2 more) arm exactly one 20:00 alarm with no model; for 10 statements the model proposes the matching action and **no native call is made**; the exact 1212 sequence; assistant surface (`processDeterministic`): statements unhandled and undispatched, a genuine timer dispatched once, "Actually, make it 8 PM" answers its own question; #120 pinned |
| `router-layer.test.ts` | +5: routed `set_timer`/`set_alarm` on statements and quotations are not dispatched and escalate; a polite request is still dispatched by the router |
| `clarification.test.ts` | correction-shaped answers added; "make it 7 instead" moved out of the non-answer list (it pinned the old behaviour) |
| Full Jest | **359 suites, 6,885 tests, all passing** |
| `tsc --noEmit` | clean |
| ESLint on changed files | 0 errors; 6 warnings, all pre-existing (import order in the test file, unused imports in `orchestrator.ts`) |

### 5.4 Physical acceptance

Round-3 checklist §E′ is now an acceptance section (16 rows, thread chat, assistant and Italian),
no longer a record of waived defects; "the timer said 10 minutes" is now safe to say and is
itself a row. Needs one owner-authorized official APK from `scheduling-intent-admission`.

---

## Part 6: #120 polite requests, fixed in source; action suggestions planned (2026-12-07)

**Branch:** `scheduling-intent-admission`, continued from `b9be586`. No new worktree, merge, push,
APK or Gradle run.

### 6.1 Why "can you" was accepted and the request still rejected

#119's gate (`asksForScheduling`) listed "can/could/would/will you" as a request shape, but
`parseSchedulingCommand` called `isQuestion` **before** the gate: a "?" anywhere, or a first word
in `QUESTION_OPENERS` (which includes can/could/would/will), returned `none` first. The polite
shape therefore only ever reached the router lane. The model route had no parser authority for
it, so a model's `set_alarm` was refused (#118 wording) and nothing was set.

### 6.2 What changed

- **Polite frame** (`POLITE_OPENERS`, EN/IT), separate from the desire openers. Admitted only
  with an action verb after the opener, and not for a capability question (bare plural family,
  no value), a hypothetical marker, or reported speech.
- **Read as the command it stands for:** the opener and "?" are removed and the unchanged
  pipeline parses the rest, so negation, remote-device and message-content refusals,
  quotations, compound requests, compact time, clarification and confirmation all apply as for
  the imperative. The "?" decides nothing for a polite request (speech recognition adds and drops
  it).
- **Reported speech:** a clause ending in a reporting verb makes the next clause someone else's
  words, with or without the comma; the user restating ("I said, …") is excluded. This also
  closes #119's recorded gap ('she said, set an alarm for 7' without quotation marks).
- Italian infinitives are polite-frame verbs and are not alarm labels.
- **Router lane:** the same gate, now stricter (capability, hypothetical, reported speech
  escalate as `not_requested`). `ROUTER_ADMISSION_POLICY_VERSION` stays 2; note added to
  `lib/guards/admission-policy.ts`.
- **Unchanged:** #119 protections, compact-time readings, #118 attribution, grounding,
  confirmation, cancellation, duplicate protection, profile isolation.

### 6.3 Recorded, not fixed

- **#121 (pre-existing):** a label can absorb the opening words ("hey, set an alarm for 7" →
  "hey"; "I want to…" → "i want"). Cosmetic; polite requests are not affected.
- **#120 limits by design:** "are you able to…", "would you mind setting…", an imperative with a
  "?", a comma-less leading vocative, Italian "mi puoi svegliare" (no trigger).

### 6.4 Optional action suggestions (PLANNED)

Recorded as §10 of `docs/investigations/2026-12-06-execution-policy.md`: a dismissible chip
("Set an actual alarm?") under a conversational reply when the mode suppressed a request the
parser recognized. Display creates no pending state and costs no model call; a tap is explicit
invocation on the origin text, bound to conversation, profile, turn and policy epoch, inert when
stale. New decision **E-7** (defaults: on in `conversation_first`, off by default in `fiction`,
forced off in `conversation_only`); proposed as **EP4b**, after EP4. Not implemented.

### 6.5 Tests and validation

Synthetic mocks only; no real alarm, timer, reminder or event.

| Check | Result |
|---|---|
| `intent-admission-audit.test.ts` | 87 → 125. 13 polite forms (EN/IT, with/without "?", quoted label, compact time) parse exactly as the imperative; 21 non-requests (capability, non-action verb, hypothetical, reported speech with and without comma, quotation, negation); 3 self-restatements; remote-device/message still declined |
| `deterministic-model-transition.test.ts` | 53 → 73, confirmations off. The #120 pin replaced: 6 polite requests dispatch exactly one alarm/timer with no model; quoted label; Italian with no invented label; "can you set an alarm?" → time question → one alarm; "Can you set an alarm for 1001 pm?" → 22:01; unreadable "715" still asks; 10 non-requests where the model's proposal is refused and **no native call** is made; assistant surface |
| `router-layer.test.ts` | 29 → 33. A polite request never reaches the router and dispatches once; capability, hypothetical and reported-speech proposals are not dispatched |
| Full Jest | **359 suites, 6,947 tests, all passing** |
| `tsc --noEmit` | clean |
| ESLint on changed files | 0 errors; 2 warnings, pre-existing (import order in a test file) |

### 6.6 Physical acceptance

Round-3 checklist **§E″** (14 rows: typed with and without "?", voice, clarification, compact
time, quoted label, capability, hypothetical, reported speech, negation, assistant, Italian).
Needs one owner-authorized official APK from `scheduling-intent-admission` at or after the Part 6
commit.
