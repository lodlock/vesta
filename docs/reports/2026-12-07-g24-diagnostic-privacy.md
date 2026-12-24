# G24 corrections from 0.4.1.1214: diagnostic privacy (#126), process start (#124), chat events (#125)

**Date:** 2026-12-07. **Branch:** `scheduling-intent-admission` (`.worktrees/ln`), after
`a163fcf`. **Status:** implemented in source and tested off-device. Not in an APK, and nothing
was physically verified. Scope is limited to these three corrections. The rest of the G24
backlog (M2–M4 coverage of other subsystems, network metadata, policy-decision events) is not
started.

## 1. #126: one diagnostic privacy rule

### The rule

`apps/mobile/lib/diagnostics/privacy-policy.ts` is the single authority. Every capture path
asks it, **when it captures**, whether it may keep interaction content. The check is not
made at export time.

- **Content** means what a person or a model wrote: user messages and transcripts, raw model
  output, rendered replies, tool arguments and results, and any free-text reason or error that
  can quote them.
- **Operational** data is everything else: codes, rule and basis names, classes, counts,
  lengths, transcript shapes, fingerprints, timings, ids and enums.
- Content is kept only while the existing, separate content opt-in is live. That opt-in expires
  24 h after it is set. If the settings have not yet been read in the process, no content is
  kept (fail closed).
- Kept content carries the opt-in's expiry. Readers blank it once the expiry passes. Opting out
  purges every registered diagnostic store at once.
- With *Record diagnostic events* off, no diagnostic store records anything new, including the
  process-local turn trace. The app behaves the same either way, because nothing reads a
  diagnostic store to make a decision.
- Credentials are never content. Credential-named fields are dropped and secret shapes pass
  `redactSecrets`, even under the opt-in.
- Conversation history is not a diagnostic store. Opting out, expiry and Clear never touch
  `messages` or `conversations`.
- Nothing is transmitted.

### Audit of capture and export paths

| Store / path | Before | Now |
|---|---|---|
| Persistent event log (`diagnostic_events`) | content only under the opt-in; **dispatch `error` free text stored as a field** | error text moved to `content` (opt-in only); fields carry `errorCode` and `errorLength` |
| Legacy turn trace (`lib/orchestrator/turn-trace.ts`) | user text, raw output and rendered reply (600 chars each), plus tool outcomes with guard reasons (which quote contact names) and dispatch errors, **always** | content decided once per turn at `beginTurn`, stamped with the opt-in expiry, blanked on expiry or opt-out; outcome codes kept and free-text `detail` gated; a raw-argument fingerprint fallback is withheld; no record at all with logging off |
| Turn-trace report (`turn-trace-report.ts`) | printed the previews verbatim | prints kept words, or an unquoted `[withheld: N chars; content recording off]` marker |
| Orchestrator tool outcomes | `refused … : <reason>`, `dispatched: failed — <error>`, `read tool failed: <error>`, `withheld …: <reason>` | an operational outcome (rule or code) plus a separate gated detail |
| Assistant events (`assist-events.ts`) | `deterministic.response` holds the response type, not text (no change needed); dispatch `error` as a field | as above |
| Chat events (new, #125) | none | built to the rule from the start |
| Handoff trace (`frontier-handoff/trace.ts`) | ids, codes, lengths; errors redacted | unchanged; it holds no content |
| Assistant timing trace (`assist-trace.ts`) | timings and counters | unchanged; it holds no content |
| Run record, fallback attempt log, generation progress, engine ownership, current model | model and runtime identifiers, metrics, runtime error text | unchanged. These are execution state the app reads to make decisions, not diagnostic logging. They hold no user or model text, and their runtime errors already pass `redactSecrets` |
| Diagnostics export, copy and share (`app/diagnostics.tsx`, `deliver.ts`, `clipboard-safe.ts`) | assembled the sections above | unchanged. They read only the stores above, so they carry what the stores hold |
| Message generation metadata and producer records | stored with the message | conversation data, not diagnostics; unchanged |

Diagnostics → Event log now says what the content switch covers (*what you say, model output
and action details*) and that chat history is not affected.

## 2. #124: process start

`startEventLog()` (`event-log.ts`) runs from `chat-store` `init`, which is on every app start.
It reads the settings and writes `lifecycle.process_start` straight away. That no longer waits
for another event or an export. `flushEventLog` now also writes a pending start when the queue
is otherwise empty, so an export taken right after a restart (`readEvents` → flush) includes
the new process's start before any other event. The start is written once per process.

The start carries `startedAt`, which is when this JS runtime loaded the log module, plus
`lateByMs`, `enabledLater` and the content state.

- Logging off at launch: nothing is written.
- Logging switched on later in the same process: the start is written then, with
  `enabledLater: true` and the real `startedAt`. It does not claim the process began at that
  moment.

## 3. #125: ordinary thread chat

`apps/mobile/lib/store/chat-events.ts` writes to the same persisted store, under the same
retention and privacy rule. It reads the turn's own records, the orchestrator's producer record
and the generation metadata the executor filed, and re-derives nothing. It adds no inference
and no network activity. It is emitted from `chat-store` only, so assistant turns (which have
their own events) are not recorded twice.

| Event | Fields (operational) |
|---|---|
| `chat.turn_start` | length, transcript shape, language, routing profile (`global` / `thread_override` / `chatgpt_plan`), retry; the words as `content` (opt-in only) |
| `chat.deterministic` | handled, layer |
| `chat.router` | backend, engine, host code, outcome, proposed tool, admitted, refusal, escalation; duration |
| `chat.model` | the backend and model id that actually generated (from generation metadata, never the selection), stop reason, token counts; duration |
| `action.proposal` | tool, status (`awaiting_confirmation` / `executed` / `failed` / `refused` / `held_by_lock`), proposer (deterministic / router / local or remote model), refusal rule and basis (never the reason text) |
| `chat.confirm` | `proposed` / `approved` / `declined` / `invalidated`, with the reason (user, new message, navigation, conversation left) and whether the proposal was transferred from the assistant |
| `action.dispatch` | tool, phase (`in_turn` / `confirmed`), attempted, success, error code, error length; duration; the error text as `content` |
| `chat.turn_end` | response type (or `threw`), visible source, failure class, stale; turn duration |

Correlation: `conversationId`, a per-process turn id (`c<n>`, stored as `invocationId`) and an
action id (`ca<n>`) shared by the proposal, its confirmation and its dispatch. Per-chat
assistant profiles are PLANNED (G11). Until they exist, the routing profile is the thread's
profile identity.

## Validation

Off-device only. No device or APK was involved.

- `npx tsc --noEmit`: clean.
- `npx eslint` on the changed files: 0 errors. The 4 warnings were already in `orchestrator.ts`
  (duplicate import, unused imports).
- Full Jest: **361 suites, 6966 tests passing**, after two expected test updates (below).
- New tests:
  - `lib/diagnostics/__tests__/diagnostic-privacy.test.ts` (9 tests, real SQLite). Synthetic
    identifiable canaries are planted in the user text, raw output, rendered reply, guard
    detail, tool error and a bearer secret. Every export block the Diagnostics screen assembles
    is then read (turn trace summary and full, event log summary and full, handoff trace). The
    tests cover:
    - opt-in off: no canary in any export or any store, while lengths, shapes, rule codes and
      error codes remain;
    - fail closed before the settings are known;
    - the raw-argument fingerprint fallback;
    - opt-in on: words kept, secrets still redacted, credential fields dropped;
    - opt-out purges every store;
    - expiry blanks every store;
    - an opt-in does not pick up earlier speech;
    - logging off: no new records anywhere;
    - Clear empties every diagnostic store and leaves `messages` and `conversations`
      untouched.
  - `lib/diagnostics/__tests__/event-log.test.ts`, 2 new #124 tests: restart → `startEventLog`
    with nothing else → the new start is written; idempotent; logging off at launch then on →
    a start flagged `enabledLater` with the real `startedAt`.
  - `lib/store/__tests__/chat-event-log.test.ts` (8 tests), driving the real chat store:
    - a model answer: start → deterministic skipped → router → model → end, one turn id;
    - a deterministic proposal → confirm → dispatch sharing one action id;
    - a guard refusal recorded as rule and basis, with nothing dispatched;
    - a decline caused by a new message;
    - a card dropped by navigation (`invalidated`);
    - a failed in-turn dispatch, with the error code as a field and the text only as content;
    - an orchestrator failure class;
    - a throw outside the orchestrator.
- Updated tests:
  - the restart test now expects the new process's start (#124);
  - the assistant dispatch test expects `errorCode`/`errorLength` and the error text as
    `content`;
  - `turn-trace.test.ts` and `engine-ownership-turns.test.ts` assert trace text, so they run
    under a test opt-in (`__setEventLogSettingsForTests`);
  - the report fixture carries `contentUntil`/`userTextLength`.
- #118–#120 safeguards: the admission, scheduling and router suites pass unchanged.
  `ROUTER_ADMISSION_POLICY_VERSION` is unchanged at 2 because no guard changed. No prompt or
  router digest changed: the orchestrator edits only affect diagnostic strings.

## Physical acceptance (round 3, next APK)

See checklist section F′ in `docs/reports/2026-12-06-round3-physical-checklist.md`.
