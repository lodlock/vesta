# Assistant reliability sequence: implementation and validation report (2026-12-06)

**Branch:** `rebrand-lodnarb` (worktree `.worktrees/ln`), continued from `8070f51`, per owner
decision D-A1.

**Not done (not authorized):** APK build, installation, device change, merge, push, repository
rename, destructive cleanup and any Gradle run. No historical APK or archive was touched.
**Stopped for owner review** before the next official release.

| Commit | Scope |
|---|---|
| `e76f7e4` | G24-M1: persisted local diagnostic event log with assistant events; #114, #115 |
| `f7eabcf` | G23: dictated clock readings, parser-read follow-ups, Open chat transfer, spoken "open chat"; #110–#113; D-A2, D-A3, D-A4 |
| `65796d8` | D-V1: base version 0.4.1; era-aware historical APK verification (#117) |
| *(docs commit)* | theme architecture proposal, D-P1 findings and removal mechanism, this report, goal docs |

---

## Part 1: Implementation

### G24-M1: local diagnostic event log (`e76f7e4`)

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

### G23: assistant interaction reliability (`f7eabcf`)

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

### D-V1 and #117 (`65796d8`)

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
- run `verify-apk` with `--output-metadata` and `--output-file app-release.apk` against the
  archived 1210 and 1212 files (read-only).

**G25-M1 and theme T1**
- not started; they await owner review.

## Blockers

None for the scoped work. Everything further needs owner review or authorization:
- the official build;
- the physical retest;
- the theme decisions T-1…T-4;
- starting G25-M1;
- the merge;
- the rename.
