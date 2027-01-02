# Vesta — Bug / Investigation Backlog

_Last updated: 2026-10-12_

Status key: **Confirmed** = reproduced on device; **Likely** = evidence points strongly to it but root cause is not yet proven; **Needs audit** = observed behavior needs code/log inspection; **Parked** = intentionally deferred.

## Prompt / context behavior

### 1. Unrelated prompts get hijacked by injected time context
**Status:** Addressed by conditional time-context routing — ordinary-message annotation removal confirmed on device

Examples include `This is a new msg`, `This is a new message.`, and `This is the message.` Multiple models answered about the current time/date even though the user did not ask about time. Reasoning-capable models explicitly focused on `[Time context: ...]` before or instead of the actual message.

**Desired:** Time should only become salient when the turn actually needs current date/time information.

**Change:** the `[Time context: ...]` line is now prepended only to a message that contains a time, a date or a duration (`needsTimeContext` → `hasTemporalEvidence`, `lib/scheduling/grounding.ts`). Everything else reaches the model as the user's own words. The prompt rules no longer claim every message opens with one, no longer send the model to "the MOST RECENT" one, and the line no longer carries the device time zone. Safe because the deterministic layers answer nearly everything temporal before the model runs; `get_time` covers the rest. Locked by `__tests__/time-context-routing.test.ts`, `prompt-builder.test.ts` and `history-stability.test.ts`.

**Device validation:** ordinary non-temporal messages now reach the model without the `[Time context: ...]` preamble. This removes the unconditional clock salience that was reproduced before the change. It is **not** established as the fix for #3 — see that entry.

### 2. Small models are over-steered by broad memory injection
**Status:** Confirmed

A Qwen3 0.6B response to `This is a new message.` incorporated unrelated stored memories such as Moby Dick, capybaras, and comparative animal sizes.

**Desired:** Only relevant memories should be injected for a turn, clearly framed as background context.

### 3. Qwen3 1.7B on the NPU enters a severe reasoning/tool loop
**Status:** Confirmed — **persists after time-context gating**

Device validation (2026-09-21): with the conditional gate in place, `This is a new message.` reaches the model with **no time-context annotation at all**, and Qwen3 1.7B on the NPU still enters a severe reasoning/tool loop, re-processing action-vs-chat/tool material until generation fails.

Therefore the old unconditional time annotation was **not** the sole root cause of this loop, and #1 must not be described as having fixed it. CPU Qwen3 1.7B does not show the same pathological loop, which points at the NPU path rather than at the prompt alone.

**Desired audit:** determine whether the cause is the chat template used on the QAIRT path, NPU bundle behavior, reasoning parsing/stop-sequence handling, the tool/action rules themselves, or an interaction among them. Compare the raw completion stream for CPU 1.7B vs NPU 1.7B on the identical prompt.

### 4. Long-ish input can derail into an unrelated time answer
**Status:** Likely improved by #1 — needs device re-validation with the ORIGINAL paste

A ~1000-character pasted block that comfortably fits a 4096-token context produced a current-time answer instead of addressing the pasted text. Simple context exhaustion is therefore not the primary explanation.

**Caveat, stated honestly:** a paste gets no time context only if it contains no temporal word. `hasTemporalEvidence` is deliberately generous (it guards alarms, where a false negative refuses a real request), so a long paste that happens to mention "Monday", "tonight" or "in 5 minutes" is still annotated. If the original paste is one of those and still derails, the next lever is to skip the annotation for messages above a length threshold that carry no scheduling trigger — deliberately NOT shipped here, because it would risk stripping the date off a genuinely long scheduling request.

## Deterministic routing / multi-turn state

### 5. Deterministic clarification loses its follow-up in normal thread chat
**Status:** Confirmed

Observed sequence in an ordinary conversation:

1. `Remind me at three`
2. Vesta asks what the reminder should be about (the scheduling parser's clarification)
3. the user's next message is treated as a **new turn** and sent to the model, instead of filling `set_reminder.text` on the pending action

The resume state that exists for this (`DeterministicResult.resume`) is honored by the assist surface, not by thread chat, so the deterministic branch is abandoned mid-question and the model answers a fragment out of context.

**Desired:** conversation-scoped pending deterministic action/slot state — the thread remembers which deterministic action is awaiting which parameter, fills it from the next user message, and expires/abandons explicitly (including on an abandonment marker) rather than by being forgotten.

## Thinking / reasoning rendering

### 6. NPU-backed thinking output has intermittently leaked raw `<think>` markup
**Status:** **Cause found and fixed (2026-10-10)** for the reproducing case —
the remaining unknowns below stay open as an audit

The leak was not NPU-specific and not a stream-boundary artifact. Both the
display split (`ChatBubble.parseThinking`) and `stripThinkTags` handled a
matched pair and an orphan **close** tag, and fell through on an orphan
**open** tag — returning the whole string as content, raw markup included.
While a reply streams, an unclosed `<think>` is the state of *every* reasoning
turn until the close tag arrives, which is exactly why this reproduced
"intermittently": it depended on when the bubble was looked at, and on whether
the close tag ever arrived at all.

`lib/orchestrator/output-channels.ts` now reads an orphan open tag as reasoning
all the way to the end of the text, and both the live stream and a stored
message go through that one function (`splitReasoning`). Asserted in
`lib/orchestrator/__tests__/output-channels.test.ts` ("treats an UNCLOSED block
as reasoning all the way to the end") and in the pipeline suite.

Still open, and genuinely unknown: whether QAIRT ever OMITS the closing tag for
a completed block, whether it uses a different chat template, and whether
reasoning is reported the same way across lanes. Those need the raw-stream
comparison below. What is no longer unknown is why raw markup reached the user.

**Original report, for the record:**

CPU Qwen3 1.7B correctly renders a collapsible `Thinking` section with reasoning separated from the final answer. Earlier NPU-backed runs exposed a literal opening `<think>` tag in the assistant output, but the current device build has also shown Qwen3 1.7B NPU rendering a proper collapsible Thinking block for a single reasoning segment.

So raw-tag leakage is **not currently reproducing consistently** and should not be conflated with #7, which remains a confirmed current bug across tool boundaries.

Unknowns:
- whether affected NPU output omitted or malformed the closing `</think>` tag
- whether QAIRT uses a different chat template/output format
- whether streaming token boundaries can break parsing
- whether the same parser path is always used across CPU and NPU backends

**Desired audit:** Compare raw completion text/stream for CPU 1.7B, NPU 1.7B, and NPU 0.6B, including both a simple one-segment reasoning turn and a turn that crosses a tool boundary.

### 7. Reasoning is lost across a tool boundary
**Status:** Confirmed

When a turn reasons, calls a tool, and then resumes generation with the tool result, the reasoning produced *before* the tool call can disappear or be reset — the rendered turn keeps only what came after the tool result.

**Desired:** preserve the ordered reasoning → tool call → tool result → reasoning → answer sequence for the turn, both in what is rendered and in what is persisted, rather than treating the post-tool generation as the whole turn.


### 38. A repacked chat template made a non-thinking model read as "Thinking"
**Status:** Fixed (2026-10-08). Regression tests in
`lib/models/__tests__/thinking-capability.test.ts` ("the misclassification this
fixes") and `lib/models/__tests__/upstream-variants.test.ts`

Found by reading the new thinking UI on device. The installed
`unsloth/Qwen3-4B-Instruct-2507-GGUF` carried a **Thinking** badge, and the
detail line said the artifact's own chat template had decided it — overriding
Vesta's curated claim that the repo is non-thinking. Qwen publishes
`Qwen3-4B-Instruct-2507` as the non-thinking half of the 2507 split
(`Qwen3-4B-Thinking-2507` is the separate sibling, and the Instruct variant
generates no `<think></think>` block and takes no `enable_thinking`), so the
badge was wrong about the model.

The template was not wrong about itself. Read out of that file's own GGUF
metadata header, it is the ORIGINAL Qwen3 hybrid template with the
`enable_thinking` branch deleted: `{%- if '</think>' in content %}`,
`content.split('</think>')`, `.split('<think>')` and a `reasoning_content`
re-render, all inside the history loop for a PRIOR assistant turn — and a
generation prompt that is exactly `{{- '<|im_start|>assistant\n' }}`. Qwen's own
`Qwen/Qwen3-4B-Instruct-2507` template contains none of those strings.

So the cause was a rule, not a parse: markers whose only occurrences were a
template *stripping* reasoning out of history counted as `CONFIRMED_THINKING`,
on the reasoning that "a template only strips what its model emits". That holds
for a template somebody wrote; it does not hold for inherited plumbing.

Two changes, and the second is why the three installed representations of this
model now agree:

1. **Where a marker appears decides what it means.** The structural read asks
   whether the **generation prompt** opens a channel. A switch is still
   OPTIONAL; an opened channel is always-on; Qwen3's empty closed
   `<think>\n\n</think>` suppression branch is not an opened channel; and
   markers that only parse or re-render a prior turn come back `weak: true,
   representational: true` — recorded, shown, deciding nothing. Deliberately
   not a NEGATIVE either, because a format whose MODEL opens its own channel
   (gpt-oss harmony) looks identical from here.
2. **Exact published identity, from provenance the publisher wrote.**
   `lib/models/upstream-variants.ts` replaces the per-repo curated table, which
   could answer for neither a QAIRT bundle (no `hfRepo`) nor a repacker (repo
   name ≠ model name). It resolves a GGUF's `general.basename` /
   `general.base_model.0.repo_url`, the GenieX manager's
   `ai-hub-models/Qwen3-4B-Instruct-2507`, or an AI Hub export's own name, and
   refuses on ambiguity. `Qwen3-4B-Instruct-2507` and `Qwen3-4B-Thinking-2507`
   stay two rows with opposite answers, and nothing matches "2507" on its own.

The GGUF and both QAIRT packages of this model now read `No thinking mode` with
the publisher's page named in the detail line; the QAIRT package whose bundle
exposes no template keeps its probe error and is offered no switch, so the
identity is honoured without claiming a template was read. Qwen3 1.7B stays
`Thinking optional` on its own `enable_thinking`. See
`docs/thinking-capability.md` §3 and §3a.

## Memory extraction quality

### 8. Memory extractor saves non-user facts and conversational debris
**Status:** Confirmed

Observed bad saves include:
- `What time is it?` → Fact
- `which one works as the best pet and why` → Topic interest
- `the beginning of the book Moby Dick` → Fact
- `no, no, no` → Contact note
- corrections to the assistant → Topic interest / Contact note
- `Bellweather` from pasted/generated text → Routine

**Desired:** Add a strict first gate: is this durable, user-specific information that should be remembered at all? Only then classify it.

### 9. Pasted or quoted content can poison memory
**Status:** Confirmed

Text inside pasted/generated material can be extracted as if it were autobiographical information.

**Desired:** Treat quoted/pasted/document text as non-user-authored semantic content unless the user explicitly adopts it as a fact/preference/routine.

### 10. User correction can be misclassified as a durable memory
**Status:** Confirmed

Statements whose purpose is merely correcting the model have been stored as interests/contact notes.

**Desired:** A correction should only become memory when the correction itself contains a durable user-specific fact.

## Memory UI

### 11. Editing a lower memory was hidden by the keyboard
**Status:** Fixed in commit `d1f8dcf` — device validated

The keyboard could cover the edited card and prevent reaching Save/Cancel. The fix adds keyboard-aware reveal logic, bottom padding, scroll preservation, and tests. Physical-device re-validation confirmed the affected lower-card edit flow is usable.

## Context / history

### 12. `History trimmed: no` can be misleading after a previous trim
**Status:** Confirmed semantics issue

The flag means only that the current generation did not perform a new trim. It does not mean the conversation still contains all original history.

**Desired:** Separate `Trimmed this turn` from `Earlier history already dropped`, optionally with retained/omitted turn counts.

### 13. Exact recall of old turns is unreliable after context trimming
**Status:** Confirmed behavior / architectural limitation

The model could recall part of the first turn but failed exact positional recall such as “second sentence of turn one,” substituting recent content.

**Desired:** Exact transcript questions should use conversation-history lookup rather than model context alone.

### 14. Oversized newest user turn has no dedicated preflight UX
**Status:** Needs audit / feature-gap adjacent

Current QAIRT trimming preserves the newest user message and drops older history first. If the newest user message itself cannot fit, generation should fail rather than silently truncate it.

**Desired:** Detect before inference and explain the actual model/context limit.

## Failure handling / diagnostics

### 15. Failed generation destroys streamed partial output
**Status:** Confirmed

A long 1.7B reasoning run errored and Vesta removed all generated text, leaving only the user prompt plus an error banner. Everything the user had already watched stream in — reasoning and partial answer — was discarded.

**Desired:** Retain the partial reasoning/answer, mark the message failed/incomplete, attach whatever metrics exist, and allow retry.

### 16. `Session reused: no (first turn after load)` may misdescribe a post-error reset
**Status:** Needs audit

After a failed generation, the next turn showed `Session reused: no (first turn after load)`. The model may still have been resident while only the QAIRT/KV session was reset.

**Desired:** Distinguish first turn after model load, fresh session after error/reset, fresh session after conversation boundary, and other reset reasons.

### 17. Diagnostics can report impossible token accounting
**Status:** Confirmed / Needs audit

Observed in one turn's generation details:

```
Prompt tokens: 2808
KV cache reuse: 3024 of 2808 tokens
```

Reuse cannot exceed the prompt it is reused against, so at least one of the two numbers is not what its label says — candidates include a reuse figure that is really the runtime's `n_past` (the cache write offset, which includes previously generated tokens), a prompt figure counted after trimming, and counts taken from different points in the turn.

Recurred on build 1212 (2026-12-06): "KV cache reuse: 1575 of 1528 tokens". Planned in G02.

**Desired:** audit the definition and the label of every token figure on the diagnostics/metadata surfaces, and either report them against a common basis or name them for what the runtime actually measures. Do not clamp the display to hide the disagreement.

### 39. A GenieX llama.cpp session was never reset, so a background extraction pass kept answering for the chat
**Status:** Fixed (2026-10-09), physical re-test outstanding

On device, after a one-hop fallback and `/fallback-inject off`, an ordinary chat
turn rendered:

```json
[{"turn": 2, "category": "routine", "content": "Fallback failure injection is now disarmed."}]
```

Two further unrelated messages in the same conversation ("This is a follow-up
message", "So, how's it going?") produced the same array and the same content
again. Diagnostics at the time reported the registered active model as the QAIRT
Qwen3 4B import while the loaded backend was GenieX llama.cpp on HTP.

That array is the **memory-extraction output format**, verbatim
(`lib/orchestrator/memory-manager.ts` → `buildExtractionPrompt`: `{"turn":
<number>, "category": <one of five words>, "content": "..."}`), and `routine` is
one of the five categories.

**Cause.** Both GenieX lanes drive ONE native `LlmWrapper`, whose chat template
is incremental: after the first turn it renders only the messages following the
last assistant one and trusts the session to hold the rest. `QnnBackend` guarded
that by owning the session — it read `options.conversationId` and reset on a
mismatch — and `GenieXLlamaCppBackend` guarded it not at all:

- `generate()` never read `options.conversationId`, so no conversation boundary
  reset anything;
- the class defined no `resetSession()`, so `resetConversationSession()`'s
  `gx?.backend.resetSession?.()` was a silent no-op on that lane and the session
  boundary's reset never happened either;
- neither lane asked whether the OTHER lane last drove the wrapper, which is
  exactly what a fallback changes inside one conversation.

So the extraction pass — a standalone prompt sent with `conversationId: null`
whose instruction is "Reply with ONLY a valid JSON array" — was appended to the
live KV and never cleared, and every later ordinary message added only a tail
onto it. `runSessionBoundary` runs the drain FIRST *because* the reset that
follows is supposed to erase it; on this lane that reset did nothing.

**What was NOT the cause**, each checked rather than assumed: the response
parser is pure (`parseResponse(raw)` takes only the string; `orchestrator.ts`,
`response-parser.ts` and `prompt-builder.ts` hold no module-level mutable
state), so no parsed object, tool result or structured value is cached between
turns and none could have been replayed. The chat template comes from the
fallback TARGET's own registry row (`fallback-ports.ts` → `load`), and
`chatTemplate` is consumed only by the llama.rn lane, so the active-model /
loaded-backend mismatch selected no wrong template or parser. That mismatch is
the documented consequence of a fallback leaving `is_active` untouched; it made
the bug much harder to see and contributed nothing to causing it.

**Fix.** `lib/llm/backends/geniex-session-scope.ts` now owns the one native
session's conversation scope for BOTH lanes, with three reset rules — dirty, a
different conversation (including the `null` background pass), and a different
LANE. `GenieXLlamaCppBackend` gained `resetSession()`, the per-generation scope
check, dirty marking on cancel and on failure, and scope clearing on load and on
a confirmed release. `resetConversationSession()` returns a
`ConversationResetOutcome` instead of `void`, so a stateful lane that declares no
`resetSession` is reported as `unsupported-by-backend` and logged by
`runSessionBoundary` rather than resolving like a success.

**Diagnostics added**, because none of the above was answerable after the fact:
`lib/orchestrator/turn-trace.ts` keeps the last 8 turns' raw backend text, the
structured parse, the rendered content and the session-scope decision per
generation pass, each stamped with its turn id — so a turn that ran no
generation, a turn whose raw and rendered disagree, and a turn that re-generated
an earlier turn's bytes are three visibly different things. Shown as Diagnostics
→ *Recent turns (raw → parsed → rendered)*.

**Outstanding:** the physical re-test on a release APK. The device turns
themselves were never instrumented, so which of the two mechanisms this cause
permits — the extraction prompt sitting in the KV, or a history-window slide
desynchronising the incremental tail — actually produced those three answers is
not established from the repository. The new section distinguishes them: check
each pass's `Session:` line for one that CONTINUED when it should have reset.

## Model management / downloads

### 18. Original (CPU/GGUF) model downloader cannot resume an interrupted download
**Status:** Confirmed

Qwen3 1.7B CPU download failed repeatedly between roughly 40–80%, requiring a complete restart each time. The ninth attempt succeeded.

A resume token exists for a **user-initiated pause**, but a transfer that fails on its own does not continue from the bytes already on disk the way the GenieX hub pull does (`download-retry.ts` keeps and continues partials).

**Desired:** resumable recovery from failure on the GGUF path — continue from the partial file, with integrity verification still gating the promote step.

## Router spike (experimental, `VESTA_ENABLE_ROUTER=1`, off by default)

Found during the 2026-09-22 device validation of the Needle router-service
spike. None of these is on any production path — the spike routes nothing — but
all three are recorded because two were diagnostics that stated the opposite of
the truth, and the third was a guardrail that was not one. Full detail in
`docs/experiments/needle-router-service-spike.md` → *Device findings*.

### 22. `Router alive: no` about a router that was answering IPC
**Status:** Fixed (2026-09-22); needs a device re-read to confirm

The row read `no` while the router was bound, reporting a pid over Binder,
holding the model in memory and completing prompts. The check behind it was
`File("/proc/<pid>").exists()`, taken by the MAIN process about ANOTHER process.
Android 10+ mounts `/proc` with `hidepid=2`, so an app cannot stat another
process's entry and the call returns `false` — and `exists()` cannot distinguish
*that process is gone* from *you were not allowed to look*.

The same probe was the kill verifier, so `killRouter` was reporting a
`/proc`-confirmed death it could not have observed.

**Change:** Kotlin ships liveness EVIDENCE (binder liveness, an
`ActivityManager` lookup of this app's own processes, the `/proc` stat) and
decides nothing; `lib/router-spike/liveness.ts` resolves **alive / dead /
unknown** and names the deciding source on screen. A `/proc` miss is never
death. `killRouter` waits for a confirmed *dead* rather than *not alive*, and
reports `ERR_DEATH_UNVERIFIED` when nothing can confirm the outcome. Held by
`lib/router-spike/__tests__/liveness.test.ts`.

### 23. Bind latency of 75,926 ms measured across two unrelated events
**Status:** Fixed (2026-09-22); needs a device re-read to confirm

Reported after a crash/recovery sequence in which nothing had taken remotely 75
seconds. The client stamped a start time when it called `bindService` and
subtracted it in `onServiceConnected` — which also fires when **Android**
reconnects a still-live binding after the service process dies. The figure was
the wall-clock gap between a manual bind and a later automatic recovery.

**Change:** Kotlin records connection events with monotonic timestamps and
derives no durations; `lib/router-spike/connect.ts` pairs them. A bind latency
can only ever be *a bind we requested* → *the connection that answered it*; an
automatic reconnection is a separate `reconnectMs` measured from the
disconnection it recovered from; a failed or timed-out bind discards its stamp;
a deliberate unbind is not a death; and a connection whose cause fell off the
bounded log is reported as unattributed. Held by
`lib/router-spike/__tests__/connect.test.ts`, including the 75,926 ms sequence.

### 24. Ungrounded required arguments were not suppressed, and inconsistently so
**Status:** Fixed on Vesta's side (2026-09-22); the model behaviour is a
benchmark result, not fixed

With turn state reset before each prompt, `Set a timer.` produced an invented
`duration_seconds: 600` and `Turn off the light.` an invented
`room: "living room"` — both withheld by Needle's own gate — while
`Wake me up.` produced an invented `time: "07:00"` **and emitted it**. All three
came back at **confidence 1.00**.

Nothing on Vesta's side suppressed anything: the screen printed
`not in the prompt: time` beside the call and then displayed it as a call. A
note is not a gate, and the engine's own gate is not a safety boundary.

**Change:** `lib/router-spike/grounding.ts` is authoritative — a call is admitted
only when every required argument has evidence in the user's own words, per slot
and identically across all four tools, with a missing rule failing closed.
`screenCall(call, input)` has nowhere to pass a confidence score, deliberately.
It is a grounding check and not a correctness check: `duration_seconds: 20` for
"20 minutes" stays admitted. Held by
`lib/router-spike/__tests__/grounding.test.ts`.

**Not fixed, and not to be fixed here:** Needle converted "20 minutes" to
`duration_seconds: 20` rather than 1200 while its reasoning text said "20
minutes". That is a model semantic failure for the training corpus
(`docs/ROADMAP.md` → *Fine-tuned tool/router model*), not something to patch
with a per-tool unit rule.

### 82. FunctionGemma sequential batch: two 30 s timeouts, then a 19 s queue wait
**Status:** Needs audit. Observed on device; the causal chain is strongly supported but NOT
confirmed.

**Observed (confirmed evidence).** SDK 58 physical acceptance, build 1202 (2026-12-02,
user-reported, R8 release), on the developer Router Spike with the r2e2 `.litertlm`:
- In a sequential batch of 25, tests 5 and 6 returned `ERR_TIMEOUT` at 30,000 ms. Tests 7–25
  succeeded.
- Test 7 took 20,483 ms round trip: 1,141 ms native inference and 19,340 ms queued.
- Test 6 ("I used Tasker years ago") later succeeded on its own in 810 ms.
- Needle on the same build ran 25/25. Direct, overlapping and kill/reload checks passed for both
  engines.
- **Native log** (captured during the test, outside Vesta's own diagnostics):
  - Test 5 was "Monday is a terrible name for a cat".
  - It produced a malformed function call containing hundreds of repetitions of `general_`.
  - The request's input carried a timestamp of 14:57:40.
  - The native unreadable-output warning for it appeared at 14:58:59, about 79 s later. That is
    well past the 30 s client timeout.

**Known code fact.** `VestaRouterModule.call`, the main-process bridge, arms its timeout with
`handler.postDelayed` (`DEFAULT_CALL_TIMEOUT_MS = 30_000`). When the timeout fires, it removes
only the pending promise. The native call keeps running in `:router`, and the error message
says so ("the native call may still be running in :router").

**Inferred (consistent with the evidence, not proven).**
1. Test 5's generation ran away: it repeated a token until some native limit or the
   unreadable-output check ended it, long after the client had given up.
2. While it ran, it held `:router`'s single execution path.
3. As a result, test 6 timed out while queued behind it, and test 7 waited 19 s.

Nothing yet shows directly:
- the length of `:router`'s queue;
- which native limit ended the generation;
- where test 6 spent its 30 s.

The test 6 prompt succeeding on its own in 810 ms fits this chain but does not prove it.

**When router development resumes (do not implement during unrelated work):**
- bounded generation: an explicit max-token / stop limit for routing calls;
- repetition detection that ends a degenerate tool-call stream early;
- real cancellation of a timed-out native call, if LiteRT-LM offers one; if it does not, the
  queue must know a call is still running rather than treat the timeout as settlement
  (CLAUDE.md §10 "requested is not settled");
- queue recovery and visibility, so a caller can tell "queued behind a stuck call" from "slow";
- per-request timing and late-completion records in diagnostics (ROADMAP "Router diagnostics in
  the full diagnostic export").

Do **not** raise the timeout or add a retry as the fix.

**Build 1206 (2026-12-02, user-reported).** FunctionGemma again completed 23/25 sequential
requests on the developer Router Spike:
- the first 15 each completed in under 1,000 ms;
- two requests then timed out, and the requests after them recovered;
- only two of the successful requests took more than 1,000 ms.

No native log was captured this time. These timeouts are **not** assumed to have the same cause
as build 1202's captured malformed generation: without the corresponding evidence, the cause
is unknown.

## Tool dispatch / parameter validation

### 26. The `ISO8601` format tag admits values the two tools that use it disagree about
**Status:** Confirmed by inspection (2026-09-24). Found while deriving the
evaluation harness's temporal equivalence rules
(`apps/mobile/lib/router-eval/temporal.ts`); no user report.

`set_reminder.datetime` and `create_event.start`/`.end` both declare
`format: "ISO8601"`, and the dispatcher validates both with one rule —
`!isNaN(new Date(v).getTime())` in `FORMAT_VALIDATORS`. What happens AFTER
validation is not one rule:

| Value | `set_reminder` | `create_event` |
|---|---|---|
| `"2026-07-02T18:00:00"` | 18:00 local | 18:00 local |
| `"2026-07-02"` | admitted; `new Date` reads it as **UTC** midnight, so the notification fires at the wrong local hour | admitted by TS, then `LocalDateTime.parse` throws and `createCalendarEvent` rejects with `CREATE_EVENT_ERROR` |
| `"2026-07-02 18:00:00"` (space) | admitted; V8 parses it | admitted by TS, rejected natively for the same reason |
| `"2026-02-30T18:00:00"` | admitted, and silently **rolls over** to March 2 | same rollover |

The last row is the asymmetry worth noticing on its own: the `YYYY-MM-DD`
validator uses `isValidYMD`, which was written specifically to reject an
impossible day because `new Date()` would roll it over. The `ISO8601` validator
is `new Date()`, so on a datetime argument the same impossible day is accepted
and silently becomes a different date.

Not reachable from the deterministic path, which emits
`YYYY-MM-DDTHH:MM:SS` local through `intent-to-tool.ts`'s `localIso`. It is
reachable from the model path and from the routing lane, which is where values
Vesta did not construct arrive.

**Desired:** one strict rule for `ISO8601` — a padded local
`YYYY-MM-DDTHH:MM(:SS)?`, optionally with an explicit offset — validated before
either tool sees it, so a value that reaches the native module is one both tools
mean the same thing by. The evaluation harness already treats exactly that set as
canonical and refuses the rest, and
`lib/router-eval/__tests__/dispatch-agreement.test.ts` records the current
divergence rather than hiding it.

## Build tooling

### 25. A prebuild without `VESTA_ENABLE_NPU=1` leaves the NPU bridge behind
**Status:** **Fixed** (build-provenance-hardening, 2026-10-25) — the NPU dangerous
mod now removes the `native/android-npu/*.kt` files it would copy when the flag is
off, and `verify-tree` reports `NPU stamp says off, but the generated tree still
has VestaNpuModule.kt.` for any tree in this shape. Original report below.

**Originally:** Confirmed (2026-09-22)

`npx expo prebuild --platform android` (no `--clean`) over a tree that was
previously prebuilt with `VESTA_ENABLE_NPU=1` removes the
`com.qualcomm.qti:geniex-android` dependency but leaves the copied
`VestaNpuModule.kt` in `android/app/src/main/java/com/cosmico/vesta/`. The
Kotlin compile then fails with ~226 unresolved references against the AAR that
is no longer on the classpath.

`plugins/with-system-actions.js` is symmetrical about the gradle property and
the dependency line, and explicitly says so, but the file copy has no
corresponding removal branch — unlike `plugins/with-needle-router.js`, which
removes its Kotlin, AIDL and C++ sources when the flag is off.

**Workarounds:** `--clean`, or set the flag. **Desired:** remove the copied
`native/android-npu/*.kt` from the generated tree when the flag is absent, for
the same reason the dependency line is removed.

### 81. Release APKs from one commit silently lacked the Qualcomm bridge
**Status:** **Fixed in tooling** (build-provenance-hardening, 2026-10-25) —
generated-feature provenance + `scripts/build-release.ps1`. Needs one clean
prebuild after merge before any APK carries the new stamps.

Several valid-looking release APKs built from the same commit had no Qualcomm
native support. `android/` is generated and gitignored; an earlier `expo
prebuild` had run without `VESTA_ENABLE_NPU=1` / `VESTA_ENABLE_ROUTER=1`; setting
the flags afterwards, before `gradlew assembleRelease`, regenerated nothing — the
flags are consumed at PREBUILD — and Gradle packaged the crippled tree
successfully. The Build card carried only SHA and build number, so the APKs were
indistinguishable from full builds. (Fresh-vs-stale Gradle daemon was a red
herring.) A clean prebuild with the flags present restored the bridge.

**Fix:** each feature plugin stamps the value it APPLIED into the generated
`android/gradle.properties` (`vesta.features.npu|router|schedulingOnly`);
build provenance reads the stamps from the tree — never the shell — into the APK
(`extra.buildProvenance.features`, schema 2); Diagnostics shows *Built with NPU /
Router / Scheduling-only* as on / off / **not recorded** (legacy is never off); a
Gradle configuration block prints the stamps on every build and fails only under
an explicit `-PvestaExpectedProfile`; `scripts/build-release.ps1 -Profile full`
runs clean prebuild → verify tree → assemble → verify tree + APK, and stops on the
first mismatch with the exact field. See CLAUDE.md → *Build provenance*.

**Hardened after adversarial review (same branch):** (1) the script leaked the
profile's `VESTA_*` values into the caller's PowerShell session on every outcome
(`$env:` is process-wide) — now snapshot/restored exactly in `finally`, no `exit`
inside the protected body; (2) declining Expo's dirty-tree prompt makes
`prebuild --clean` exit 0 WITHOUT regenerating, which let an old stamped tree be
packaged — now every prebuild gets a run token written into `gradle.properties`
by the provenance plugin and `verify-tree --run` requires it; (3) verification
now checks every output each plugin writes (minSdk/ABI/legacy packaging, every
router file and the `:router` service, the plain `READ_CONTACTS` declaration), in
both directions; (4) the APK must carry this run's build number and HEAD's
commit. Remaining, by nature: a tree generated before this change has no Gradle
validation block, so raw `gradlew -PvestaExpectedProfile=…` on it is ignored.

## Routed scheduling (router protocol 3)

Both found while reconciling the router's protocol-3 temporal design against Vesta's
own scheduling semantics (`docs/router-temporal-rules.md`). Neither is on a default
build's path — the routing lane needs `VESTA_ENABLE_ROUTER=1` and no router model ships
with the app — and both are recorded because each is a real behaviour difference
between two paths that answer near-identical sentences.

### 26. A routed alarm carries no next-occurrence caveat
**Status:** Confirmed by inspection (2026-09-25)

Android's `AlarmClock.ACTION_SET_ALARM` cannot schedule a date; it always arms the
next occurrence of the time. The **deterministic** path says so: `intent-to-tool.ts`'s
`alarmCaveat` appends *"(Android arms the next occurrence of this time, not
2026-10-02.)"* whenever the day it resolved is not the day Android will use.

The **routed** path cannot. `tryRoutedToolCall` builds its message from Vesta's own
tool registry (`toolDescription`), deliberately — a ~100–300M classifier is not asked
to author the sentence a user reads before approving an action — and a generic tool
description has nowhere to put a caveat about a specific day.

So "an alarm for 7am on Friday", asked on a Monday, arms tomorrow's 07:00 and says
nothing about it. The deterministic path would warn; the routed path is silent, and so
is the chat-model path, which has never had the caveat either.

**Not fixed by refusing.** Escalating those to the chat model produces the same alarm
with the same silence and costs a model call, so the temporal screen deliberately does
not refuse on this. **Desired:** a caveat the routed and model paths can both carry,
which means moving `alarmCaveat` out of `intent-to-tool.ts` and giving the dispatcher
somewhere to attach an advisory to a successful result.

### 27. A nonexistent local time is shifted forward, by accident rather than by design
**Status:** Confirmed (2026-09-25), measured on `America/New_York` under V8

`atTime` is `setHours` on a local `Date`, so a wall-clock time that does not exist on
a spring-forward day is moved forward by the gap. Measured: 02:30 on 2026-03-08 becomes
**03:30**, and the alarm Vesta emits is `03:30` — not the 02:30 the user said, and not
a refusal.

That is ECMAScript's own local-time behaviour, not a policy written anywhere. The
repeated-time case needs no decision, because the values Vesta emits are wall clock:
01:30 on a fall-back day is `01:30` either way, and which instant it becomes is
Android's to settle. (For comparisons, V8 picks the earlier, pre-transition
occurrence.)

**Consequence for the routing lane:** the router's honest answer for such an utterance
is the wall-clock value the user said, so it and Vesta disagree and the turn escalates.
One hour per year per zone, bounded and safe.

**Desired:** a deliberate decision, stated in `docs/router-temporal-rules.md` §5 rather
than inherited from `setHours` — either keep the shift and say so, or ask, as Vesta does
for every other genuinely two-way temporal reading.

## Deterministic scheduling parser

Found by auditing the protocol-3 corpus against the production parser rather than
against the router (`lib/scheduling/parse.ts`). All four were **resolved** parses —
the deterministic layer armed a real device action, silently, on a value that was
not what the user said — and all four are fixed. They are recorded because the
regression corpus in `vesta-router` may encode the old behaviour as expected, and
because three of them share one cause worth not repeating.

### 28. Misparses found by the protocol-3 audit
**Status:** Fixed (2026-09-28). Regression tests in
`lib/scheduling/__tests__/audit-regressions.test.ts`

| Utterance | Was | Now | Cause |
|---|---|---|---|
| "1.5 hours" | **5 hours** | 90 minutes | `basicClean` stripped the decimal point, so "1 5 hours" reached the scanner and the *fractional* part was read as the whole quantity. "0.5 hours" was also five hours |
| "half a minute" | **1 minute** | 30 seconds | the idiom was hard-coded to "half an hour", so "half" fell out of the sentence and "a minute" was read as the duration |
| "ten to seven" | **10:00 / 22:00** | 06:50 | only `half`/`quarter` + `past`/`to` was a clock idiom; a plain minute count fell through to the generic reading, which took "ten" for the hour |
| "6 minutes, yes, 6 minutes" | **12 minutes** | 6 minutes | every quantity in the utterance was summed, so a speaker confirming their own number doubled it |

A second audit pass found the same cause again, in the shape the first pass had
already fixed twice — a whole number combined with a fraction, where the fraction
idiom consumed the phrase and the number fell out of the sentence:

| Utterance | Was | Now |
|---|---|---|
| "two and a half minutes" | **30 s** | 150 s |
| "two and a half hours" | **1800 s** | 9000 s |
| "two and a quarter hours" | **900 s** | 8100 s |
| "five and a half seconds" | **0.5 s** | 5.5 s |
| "a minute and a half" | **60 s** | 90 s |
| "an hour and a quarter" | **3600 s** | 4500 s |
| "due minuti e mezzo" (it) | **120 s** | 150 s |

Two shapes, one missing generalization each. `<number> and a half <unit>` was read
by nothing: the number was followed by `and` rather than a unit so it was dropped,
and `half minutes` was then read on its own — every one of these was **shorter than
asked, silently**. `<number> <unit> and a half` existed but was hard-coded to
`unit === 3600`, and knew only the word `half`. Both are now one rule over a divisor
and any unit, in both languages; a trailing fraction that names its own unit
("three minutes and a half **hour**") is still two quantities summed, which is what
keeps 33 minutes from becoming three and a half.

The first three of the original four share a cause: **a grammar rule written for one
shape and not generalized.** The decimal rule is now "a point survives only in front of a duration
unit", which keeps `3.30pm` a clock reading; the fraction rule takes a divisor and
any unit; the clock idiom takes any minute count but, unlike `half past`, requires
the anchoring preposition the generic reading already uses, so `from ten to seven`
stays a range rather than becoming 06:50.

`hasTemporalEvidence` was widened in the same change to see all three phrasings.
That predicate is shared by the prompt builder's time-context gate, the dispatcher's
guard and the router's grounding screen; a phrase the parser resolves and the screen
calls untemporal is a routed call refused for want of evidence plainly in the
sentence, and the two are supposed to agree by construction.

### 29. A spelled-out hour is not temporal evidence
**Status:** Fixed (2026-09-28). Regression tests in
`lib/scheduling/__tests__/audit-regressions.test.ts`

`hasTemporalEvidence("Wake me at seven")` was **false**, and so was
`hasTemporalEvidence("Set an alarm for 7")` — which the original report missed and
which shows the gap was never only about spelling. Two things were wrong with the one
anchored-hour pattern, `(?:before|after|at|by|until|till)\s+\d`: it accepted no
spelled-out numeral at all, and its anchor list did not include `for` or `around`,
two of `scanClock`'s own four. Either way the parser resolved the sentence and the
screen refused the value the parser itself would have produced.

The rule now mirrors `scanClock`'s anchors in both languages and accepts a digit or a
word after them — `at|by|around|for|before|after|until|till` in English,
`alle|all|le|ore|verso|dalle|entro|…` in Italian. It stays **anchored and never
bare**: "I have seven cats" and "Ho sette gatti" are untemporal.

The false-positive phrases the original entry asked to be checked were checked, and
they are now **true**: "Book a table for two" and "It only matters at one point" read
as temporal. Both are pinned by a test rather than left to chance. That is accepted as
the anchor's own generosity — `scanClock` reads the same words the same way, the
predicate decides whether the user said *anything* temporal rather than what they
meant, and a routed value admitted on this evidence still has to survive
`lib/router/temporal.ts` re-deriving it. On the **chat-model** path there is no such
second layer, which is the residual cost of the change and is recorded here rather
than left implicit.

## Routed tool calls (router protocol 3)

### 30. The optional-temporal evidence rule is weak where it matters least
**Status:** Open by construction, stated rather than discovered (2026-09-28).
Asserted by `lib/router/__tests__/optional-grounding.test.ts`

`lib/router/grounding.ts` now screens optional arguments
(`docs/router-backends.md` §2c). Two of them — `set_alarm.date` and
`create_event.end` — use `temporalEvidence`, which asks whether the user said
*anything* temporal.

On those two slots that is close to vacuous, because each tool has a **required**
temporal argument that has already satisfied it. An invented `end` on an event with
a real `start` is admitted; what the rule catches is an optional temporal argument
on a request with no temporal words at all, which would have failed on the required
argument first anyway. `create_event.end` is also the one temporal argument on the
v2 surface that `lib/router/temporal.ts` never re-derives — `temporalFields` for
that tool is `["start"]` — so nothing else is in front of it either.

**Desired:** an evidence kind that asks for a **range** ("from … to …", "until",
"till", "for an hour") rather than for any temporal expression, and a temporal
re-derivation for `end` alongside `start`. That is a new rule rather than a
tightening of this one, so it is not guessed at here.

### 31. A possessive or an elided article was not a word the grounding screen could see
**Status:** Fixed (2026-09-28). Regression tests, including six adversarial negative
controls, in `lib/router/__tests__/grounding.test.ts`

Found by the protocol-3 corpus audit, which reported 21 expectations the corpus calls
correct and `lib/router/grounding.ts` refused. Two of the three classes were one
tokenizer fact: `significantTokens` keeps an apostrophe inside a token, so

| Request | Argument | Was |
|---|---|---|
| "Drive me to Marco's place" | `destination: "Marco"` | **refused** — `marco's` and `marco` were unrelated tokens |
| "Call Marco's mobile" | `contact: "Marco"` | **refused** |
| "Take me to the doctor's" | `destination: "doctor"` | **refused** |
| "Portami all'aeroporto" | `destination: "aeroporto"` | **refused** — `all'aeroporto` was one token |
| "Chiama l'ufficio" | `contact: "ufficio"` | **refused** |

The class bites hardest on a single-word argument — `destination`, `contact` — because
overlap needs only one significant token, so a longer value usually matched on some
other word. A token carrying a clitic now contributes its base form **alongside** the
original: an English trailing `'s`/`'`, and an Italian elision across a **closed list**
of articles and prepositions (`l'`, `un'`, `all'`, `dell'`, `nell'`, `dall'`, `sull'`,
`d'`, `c'`, …). Never "split on any apostrophe", which would invent `clock` out of
`o'clock`; and the Italian **prefix is never emitted**, so `destination: "all"` still
grounds nothing.

The third class the audit reported — spelled-out hours — is #29 above, a different fix
in a different file.

## Router evaluation harness

### 32. The eval scorer filed a wrong tool as a wrong parameter
**Status:** Fixed (2026-09-28). `SCORER_VERSION` 4 → 5. Regression tests in
`lib/router-eval/__tests__/scoring.test.ts`

`lib/router-eval/score.ts` reclassifies two refusals as `wrong-parameters` rather than
`unexpected-refusal`: Vesta's temporal screen refusing a value, and the grounding
screen refusing an invented OPTIONAL argument. Both mean *the classification was right
and an argument was not*, and both comments said so — "the tool was right, every
required argument was grounded" — while neither implementation tested the first half.

So a call that named the **wrong tool** and happened to be stopped on one of its
arguments was counted as a parameter defect, and the corpus-wide wrong-tool rate read
low by exactly those cases. Both branches now compare the proposed tool with the
expected one and return `wrong-tool` when they differ.

A refusal over a **required** argument is untouched and stays `unexpected-refusal`
whichever tool was named: no complete call was ever proposed there, so the refusal is
about the request rather than about one argument of it.

Rescoring, not re-running, is enough: the change moves cases only between
`wrong-tool` and `wrong-parameters`, so a stored `cases.jsonl` is sufficient to
recompute a run under 5.

## Action admission (which action, aimed at whom)

Found by analysing router failures that every existing screen ADMITTED. Each one
is a call whose arguments are all grounded — the name, the time and the words are
in the request — and which is nevertheless not the action the user asked for. The
per-argument screens (`lib/router/grounding.ts`, `lib/scheduling/grounding.ts`)
cannot see any of them, because there is no fabricated value to find.

The layer that answers the remaining question is `lib/guards/`:
`utterance.ts` reads the request, `admission.ts` turns the reading into a refusal,
and the refusal never repairs, retargets or rewrites anything. It runs at four
points — the parser fast path, router admission (`RouterRefusalKind: "unsafe"` →
outcome `ask`), the model route before the confirm gate, and the dispatch boundary
— and it is engine-blind by construction: there is nowhere to pass a backend id,
so a second router engine cannot arrive exempt from it.

### 33. Five grounded calls Vesta should never have performed
**Status:** Fixed (2026-09-30). Rules in `lib/guards/__tests__/admission.test.ts`
and `lib/guards/__tests__/utterance.test.ts`; the parser side of
`content-mention` in `lib/scheduling/__tests__/action-scope.test.ts` (`H5`);
end-to-end in `lib/orchestrator/__tests__/action-safety.test.ts`; router verdict in
`lib/router/__tests__/admission.test.ts`

| Utterance | Grounded call | Was | Now |
|---|---|---|---|
| "Call Irene or Tommaso." | `make_call(contact: "Irene")` | **Vesta chose a person** | refused (`ambiguous-contact`) |
| "Set an alarm on my wife's phone for 6." | `set_alarm(time: "18:00")` | **a local alarm at 18:00** | refused (`other-device`) |
| "Call Bianca… actually no, just text her that I'm outside." | `make_call(contact: "Bianca")` | **the withdrawn call ran** | refused (`superseded`); the SMS still runs |
| "Let Irene know." | `send_sms(text: "Let Irene know")` | **the command was sent as the message** | refused (`fabricated-body`) |
| "Text Noemi that I set an alarm for 6." | `set_alarm(time: "18:00")` | **a local alarm at 18:00** | refused (`content-mention`) |

Every rule is narrow on purpose, and the narrowing conditions are the interesting
part — each one exists against a phrasing that must NOT be refused:

- **`ambiguous-contact`** fires only when the alternation is ADJACENT to the
  proposed contact and the other operand is not a function word. "Call Irene, or
  should I text her?" alternates between actions; a value that spans the whole
  alternation ("Irene or Tommaso") is left to contact resolution, which is the only
  thing that can prove it is a real entry — it tries an exact address-book match
  first and refuses the value as ambiguous when there is none (#35).
- **`other-device`** needs a device noun, a third-person owner AND a locative
  preposition, and it ignores a device named inside a reminder's own subject.
  "my phone", "this phone" and "your phone" are this device; "remind me to pick up
  my wife's phone" is a reminder.
- **`superseded`** needs four conditions at once — a narrow correction marker, the
  proposed action stated before it, NOT restated after it, and a different action
  after it. It uses a shorter marker list than `lib/scheduling/normalize.ts`'s
  `CORRECTIONS`, which splits on a bare "actually" and "make it" so the last stated
  VALUE wins; withdrawing an ACTION is a stronger claim and those markers make it
  far too often.
- **`content-mention`** compares coarse CLASSES (`schedule` / `communicate`), not
  families. At family granularity it would refuse "Before my meeting at 3, remind
  me to print the deck". It also compares the **outer action** rather than the
  first trigger — see *How `content-mention` decides which action is outer* below,
  which records what the first-trigger version got wrong.
- **`fabricated-body`** fires only when the request carries no content delimiter at
  all (`that`, `:`, `saying`, quotes, a reminder's `to`/`about`) and every content
  word of the body belongs to the command, the target's name or the time.

#### How `content-mention` decides which action is outer

**The first-trigger version, and what it cost (historical).** The rule shipped
comparing trigger POSITIONS: whichever class was named first in the utterance was
the request. That refuses the row in the table above correctly and is wrong in the
other direction, because a communication word can sit inside a scheduled item's own
content and still come first in the sentence. Two requests were lost to it, both
confirmed against committed `c8e67d9`:

| Utterance | Was | Now |
|---|---|---|
| "Add a call with the accountant to my calendar, Monday at 11am." | **the parser declined the turn (`none`) AND the guard refused the correct `create_event` as a content mention** — the request lost both its deterministic answer and its model answer | parser resolves `calendarEvent` titled "call accountant"; `create_event` admitted, and `make_call` for the same request still refused |
| "Thursday at 4 I have to text Kenji, set a reminder." | **the clarification was lost**: the parser had asked which 4 o'clock was meant and now declined to `none`, so the turn fell through to the model | parser asks `ambiguous-meridiem` again; `set_reminder` admitted, and `send_sms` for the same request still refused |

Neither was a safety regression — nothing wrong was armed — but both are the
project's standing asymmetry pointed the wrong way: an escalation that costs an
answer, not just latency.

**What decides it now.** Whether the request **opens** with the communication verb.
Two readings in `lib/guards/utterance.ts`:

- **`communicationLeads`** — an utterance-initial "text", "call", "tell", "scrivi"
  or "chiama" (past a courtesy opener like "please") IS the request, whatever it
  goes on to mention. While it holds, the first-trigger answer stands untouched,
  which is what keeps "Text Noemi that I set an alarm for 6." refusing the alarm.
- **`scheduledContentSpan`** — otherwise, the stretch that is an explicitly
  requested scheduling action's own content, in exactly two shapes: before a
  **calendar destination** ("…to my calendar", `nel calendario`, `in agenda`), and
  before a **trailing bare request** — a final clause that asks for a scheduling
  action and states nothing else ("…, set a reminder"), every content word of it a
  request verb, a family trigger or part of a time. A communication trigger inside
  that span is content and does not count as naming the communicate class.

The narrowings are the interesting part again, and each is asserted in both
directions:

- **A trailing clause with a subject of its own yields no span.** "Text Anna that
  I'm late and remind me to buy milk at 6pm" names two actions, neither inside the
  other: it stays compound, so the parser asks and the guard refuses the
  non-leading proposal. A genuine compound request still escalates — it is never
  silently rewritten into one of its halves.
- **A bare calendar trigger is not a destination.** "put the call in calendar"
  yields no span; the possessive or definite phrase is required, because a bare
  "calendar" says nothing about where an event's title stops.
- **The span only ever stops a trigger from counting.** It never picks a side. With
  a communication trigger surviving outside the span the first-trigger comparison
  decides as before, and when the only one is inside it the answer is `schedule`
  rather than "no opinion" — so a communicate proposal for that request is still
  refused.

**One function, two call sites.** `lib/scheduling/parse.ts` and
`lib/guards/admission.ts` both read `leadingActionClass`, so the deterministic fast
path and the admission screens cannot disagree about which action a request leads
with. That shared reading is why the first-trigger defect appeared in both places at
once — and why one change fixed both.

### 34. A confirmed action was dispatched with no provenance in thread chat
**Status:** Fixed (2026-09-30). Asserted by the confirm-gate block in
`lib/orchestrator/__tests__/action-safety.test.ts`

Found while wiring the admission screen. `chat-store.resolveConfirmation` called
`executeToolCall` with no `Grounding`, which defaults to `apiGrounding` — "the
parameters ARE the input". So for every CONFIRM-GATED tool (alarm, event, reminder,
call, SMS — the destructive ones) the dispatcher's guards had nothing to check
against: `ungroundedTemporalValue` returned null on an `api` source, and the
admission screen would have done the same. The assist surface has always passed the
utterance; thread chat did not.

`PendingConfirmation` now carries the grounding across the confirmation, and the
admission screen also runs in the model route BEFORE the confirm gate, so a
proposal Vesta will not perform is never offered for approval. A confirm dialog is
not a safety mechanism when the sentence it shows describes an action the request
did not ask for — the user taps Confirm on the description, not on the arguments.

### 35. Contact lookup chose the first of several matching people
**Status:** Fixed (2026-09-30). Regression tests in
`lib/native/__tests__/contact-resolution.test.ts`

`resolveContactNumber` took the first address-book entry whose name CONTAINED the
query, so "call Anna" in a book holding Anna Rossi and Anna Bianchi dialled
whichever the platform listed first, with a confirmation that said only "Anna".
There is nothing to undo afterwards.

It now resolves narrowest-first, because a broader step must never decide something
a narrower one could have settled:

1. **a phone number** — the value IS the number; the address book is never opened.
2. **an exact full name** — "Anna Rossi" in a book holding Anna Rossi and Anna
   Bianchi is not ambiguous; the user named one of them. This step is also the
   escape hatch for a real entry whose name contains an ordinary word like "or",
   which is why it sits above step 3.
3. **an either/or value with no exact whole-string match** → `ambiguous`, naming
   both sides. "Irene or Tommaso" is two people, and `make_call(contact: "Irene or
   Tommaso")` is what the router proposes for "Call Irene or Tommaso" — a call the
   admission screen deliberately admits, because only the address book can prove
   whether the value is one real entry (#33, `ambiguous-contact`).
4. **exactly one partial match**.
5. **a contact id**, tried only when the name search found nothing: cheaper, and
   unambiguous, because an id names exactly one row.

Anything left over — several partial matches, or several rows sharing one exact
name — is `ambiguous` too. So the result is still one of four: a number, a missing
permission, a genuine `not_found`, or `{ ok: false, reason: "ambiguous", matches }`
— but `ambiguous` is now reached two ways, by a name that matches too much and by a
value that names two people, and the message `makeCall`/`sendSms` show covers both
without claiming anything "matched" in the second case. Either way they name the
candidates and open nothing.

**Historically:** `ambiguous` was the answer this bug added — before it there were
three, and "more than one person matches" had nowhere to go. The either/or step is
the later correction: that shape used to fall through every step above and come back
`not_found`, which says the lookup failed when in fact the request named two people.

One adjacent defect was fixed in the same function: the phone-number test stripped
every non-digit before matching, so any value containing three digits became a
number (a contact id `3f2a9c14bd7e` resolved to the number `329147`). Only
formatting — spaces, brackets, hyphens, dots, slashes — is stripped now, because
what separates a number from a name is that a number has no letters in it.

### 36. A calendar word inside a reminder's subject made the turn compound
**Status:** Fixed (2026-09-30). Regression tests in
`lib/scheduling/__tests__/action-scope.test.ts`

"Remind me to book the vet at 11am." returned `compound-request`, so Vesta asked
which of two things to set first. There is one thing in that sentence: `book` is a
calendar trigger and it sits inside the reminder's own subject.

`detectFamilies` now ignores a CALENDAR trigger that occurs only inside a
reminder's `to …`/`about …`/`che …` clause, and `reminderSubject` stops trimming
those words away (without that second half the reminder resolved with the text
"vet", and "schedule the meeting" trimmed to nothing and came back as
`missing-subject`).

The exception is the calendar family's alone, deliberately. Its triggers are
ordinary verbs and nouns for things people do — book, schedule, meeting,
appointment, fissa — while `timer`, `alarm` and `sveglia` name device actions Vesta
performs. "Remind me to set a timer for ten minutes" has two real readings
("remind me in ten minutes" / "remind me to set a ten-minute timer") and stays a
`compound-request`, which asks.

### 37. `scanClock` cannot read the words "noon", "midday" or "midnight"
**Status:** Open, diagnosed (2026-09-30). Current behaviour pinned by the H4 block
in `lib/scheduling/__tests__/action-scope.test.ts`

"Friday at noon" parses as `none`; "Set an alarm Friday at noon" is
`missing-time`; and a routed call that resolved either one CORRECTLY is refused by
`lib/router/temporal.ts` as `unverifiable`, because Vesta has no reading of its own
to compare against. `scanClock` reads digits, the half/quarter idioms and an am/pm
meridiem, and has no vocabulary for the words themselves — in either language
(`mezzogiorno`, `mezzanotte`).

**This is a layer disagreement, not just a gap.** `hasTemporalEvidence` DOES know
all five words, so the grounding screen says there is a time in the request and the
parser cannot find one. That is the same shape as #28 and #29, and the two are
supposed to agree by construction.

It is a coverage gap rather than a safety defect: nothing wrong is armed, a correct
routed proposal escalates to the chat model, and the cost is one model call.

**Not fixed here, on purpose.** Adding the words to `scanClock` moves the
deterministic fast path for all four families, and "midnight" carries a real
day-boundary question the meridiem rules do not currently answer — "midnight
Friday" is Friday 00:00 or Saturday 00:00, and rule 4 already treats a bare
"twelve" as two-way ambiguous. `noon`/`midday` → 12:00 explicit is unambiguous and
could land on its own; `midnight` needs the boundary decided first.

## Model execution architecture audit — 2026-10-10

Found by reading the implementation end to end (chat submission → orchestrator →
registry → session → the three lanes → diagnostics), not by a device run. Each
entry says whether it is reproducible and what it would take.

### 40. A tool call with no `parameters` key turned a working reply into a failed turn
**Status:** Fixed (2026-10-10)

`parseResponse` returned `parsed as ParsedToolCall` guarded only by
`typeof parsed.tool === "string"`, so a model reply of `{"tool":"general_chat"}`
— no `parameters` key, which the prompt's example shows but nothing refuses —
produced a value whose REQUIRED `parameters` field was `undefined`. The first
reader in the orchestrator's order was the trace: `noteTurnParse` calls
`Object.keys(parameters)`, which throws, inside the try whose catch renders
`{ type: "error" }`. So a reply the dispatcher would have reported as "Invalid
parameters" was reported to the user as a failed turn instead — and the module
whose own stated rule is that instrumentation must never fail the turn it
describes was what failed it.

`send_sms`/`make_call` had a second crash site behind it:
`guards/admission.ts` → `ambiguousContactRefusal` reads `parameters.contact`.

**Fix.** `response-parser.asToolCall` normalizes at the one boundary all three
parse routes pass through (absent or non-object → `{}`), and `noteTurnParse`
reads defensively as its own independent guard. A non-object `parameters` is
replaced rather than spread, which also closes
`{"tool":"set_timer","parameters":"oops"}` arriving as four invented arguments.
`lib/orchestrator/__tests__/parsed-tool-call-shape.test.ts`.

### 41. A throw out of `processMessage` soft-locked the composer for the process
**Status:** Fixed (2026-10-10)

`runTurn` has its own catch, and it is what builds the structured
`{ type: "error" }` the failure bubble is rendered from — but that try opens
AFTER the deterministic layers, the router lane and the prompt build. A throw
from any of those (`parseSchedulingCommand`, `answerIfTimeQuestion`,
`buildStablePrefix`, `annotateUserMessage`) escaped `processMessage` as a
rejection, and `chat-store.sendMessage` awaited it with no catch.

The failure mode was invisible rather than loud: `isGenerating` is set before
the call and cleared only on the paths below it, so the rejection left it
`true` — and `sendMessage`'s own `if (get().isGenerating) return` then refused
every later message for the life of the process. No banner, no bubble, a
composer that looked permanently busy, and no way back but restarting the app.

**Fix.** The call is wrapped; a throw sets the banner, clears `isGenerating`
and appends nothing (a throw that escaped `runTurn` reached no executor record,
so there is nothing to attribute). `lib/store/__tests__/chat-store-turn-throw.test.ts`.

### 42. Switching or clearing the conversation mid-generation misfiles the answer
**Status:** **Fixed (2026-10-11)** — the returning answer is dropped from the
view, not the database. JS only; device re-test outstanding

`chat-store.loadConversation` and `clearConversation` have no `isGenerating`
guard, and neither does their caller: `app/index.tsx`'s header button calls
`clearConversation` unconditionally and `app/history.tsx` calls
`loadConversation` unconditionally. `sendMessage` captured `conversationId` at
the top of the turn, so when the turn returns it appends the assistant message
into whatever `s.messages` now holds — the NEW conversation's list — while
`saveMessage` writes it against the OLD conversation id.

The result is an assistant reply shown under a chat it does not belong to,
which moves to the other chat on the next reload. The native KV is NOT
corrupted: the shared GenieX scope sees `conversation-changed` and resets, so
the model's own answer is correct; it is the message's filing that is wrong.

**Repro:** send a message, tap "new chat" (or open another chat from History)
before the answer arrives.

**Desired:** either refuse the switch while `isGenerating` (the pattern
`app/documents.tsx` already uses) or drop a returning answer whose
`conversationId` is no longer the live one — the same liveness check
`assist-store.isCurrent` applies to its own session id.

**Fix — the second option, and the first was rejected.** `sendMessage` captures
a `stillLive()` predicate (`get().conversationId === conversationId`) and every
append to `s.messages` goes through it: the assistant bubble, the
`pending_tool_call` bubble and its confirm card, and the structured failure
bubble. The answer is still **persisted** against its own conversation, because
it is a real answer to a real message — only the display is dropped, and
opening that chat shows it in the right place.

Refusing the switch was rejected: navigation must not wait thirty seconds for a
generation, and a header button that silently does nothing is a worse report of
"busy" than a chat that simply does not show somebody else's answer. The
confirm card is cleared as well as withheld, because a Confirm button for a
message that is not on screen is a dispatch nobody can see the subject of.

`lib/store/__tests__/chat-store-conversation-switch.test.ts` — six cases
covering a new chat, a switch to an existing chat, the confirm card, the
failure bubble, the composer not being left busy, and the unchanged case.
Verified to fail with the predicate forced true.

### 43. The assist surface and thread chat can run turns concurrently
**Status:** **Fixed (2026-10-11)** — one engine ownership claim, taken by both
surfaces. JS only; device re-test outstanding

Nothing serializes the two surfaces. `assist-store.runModel` calls
`processMessage` while `chat-store.isGenerating` may be true; the engine lock
serializes the generations themselves, so output is not corrupted, but three
pieces of per-process state are shared and unguarded:

* `turn-trace.beginTurn` CLOSES any open turn, so an assist invocation closes
  the chat turn's trace and the chat's later passes (query follow-up,
  malformed-JSON retry) are attributed to the assist turn;
* `fallback-attempt-log` is one slot, written by whichever run finishes last;
* `assist-store.abandonGeneration` calls the global `stopGeneration()` whenever
  the assist phase is `thinking` — which stops whatever generation the engine is
  actually running, including the chat's.

The assist turn also declares `conversationId: null`, so it correctly resets the
shared GenieX session — and therefore costs the chat conversation a full
re-prefill in each direction. That part is by design and documented; the trace
and log corruption is not.

**Desired:** a single "who owns the engine" claim both surfaces take, or at
minimum a surface id on the trace and the execution log so neither can be read
as the other's.


**Fix — the first option: one claim both surfaces take.**
`lib/llm/engine-owner.ts` is the single answer to "which logical turn owns the
engine, and may this caller continue, cancel, reset or replace it". It is a
pure leaf — a counter, a slot and the functions that read them — so the engine,
the orchestrator, the stores and diagnostics all read ownership without a
cycle, and it is NOT a second lock: `withLock` still serializes the native
calls. The difference is that the lock QUEUES and ownership REFUSES, which is
the right answer for a second surface's question: running the user's assist
request after the chat's thirty seconds finish is not what they asked for.

`processMessage` acquires it at the first thing that needs the engine — not at
the top, deliberately, because the deterministic layers, the router lane and
the no-model return generate nothing, and a spoken "set a 30 second timer" must
not be refused because a chat answer is streaming. It releases in a `finally`,
so every terminal path (a rendered answer, a tool call, a confirm card, a
failure before or after output, a cancellation, a throw) gives it back exactly
once.

All three pieces of shared state the entry named are closed, two of them at the
root and one directly:

* **cancellation.** `stopGeneration` now takes a required `CancelAuthority` and
  signals nothing for a request that does not match the live owner. Assist's
  Back passes `{ surface: "assist" }`, the chat Stop passes
  `{ surface: "chat", conversationId }` (a gesture states its surface; it holds
  no claim), and the background drain passes its own `{ claim }`. The engine's
  flag is stamped with the turn it was aimed at, so `stopRequestedBy(claim)`
  replaces `userStopRequested()` as the fallback run's latch — an assist Back
  used to latch a chat turn's fallback as cancelled.
* **the turn trace.** `beginTurn` takes a surface and keeps one open turn PER
  surface, and every `noteTurn*` says which surface it is recording against. A
  surface key rather than the claim, because an assist turn may legitimately
  exist while a chat turn generates — it just may not generate.
* **`fallback-attempt-log`.** The record carries `surface` and `turnId`. With
  the claim in place two runs can no longer overlap at all, so this is what
  makes the record say whose run it was rather than leaving it to be inferred
  from a `conversationId` that is `null` for both assist and background.

One pre-emption, and only one: a `chat` or `assist` acquisition takes the
engine from a `background` owner, because the orchestrator already cancels the
extraction for exactly this reason (ORCH-1) and without it the new check would
turn a documented pre-emption into a refusal the user reads as a stuck app. It
goes only that way, and the revoked claim's own release is a no-op so it cannot
hand the engine away from the turn that took it.

The assist turn's `conversationId: null` is unchanged and still resets the
shared GenieX session, which is by design. What assist still does NOT have is a
conversation identity of its own — see #56.

`lib/llm/__tests__/engine-ownership.test.ts` (30 cases on the claim itself),
`lib/orchestrator/__tests__/engine-ownership-turns.test.ts` (10 through
`processMessage`), the per-surface trace cases in
`lib/orchestrator/__tests__/turn-trace.test.ts`, and the Stop-authority cases
in `lib/llm/__tests__/engine-cleanup.test.ts`. Each group verified to fail with
its own fix reverted.

### 44. A failed prompt-too-long RETRY leaves the QAIRT scope marked clean
**Status:** **Fixed (2026-10-10)** — JS only; device re-test outstanding

`qnn-backend.generate`'s inner catch handles `isPromptTooLong` by resetting the
session, trimming, calling `noteGenieXScopeTurn` and generating once more. If
that second `npuGenerate` throws, the throw lands in the OUTER catch, which
classifies and rethrows but does NOT call `markGenieXScopeDirty` — the mark is
only on the non-prompt-too-long branch of the inner catch. So the scope records
a clean continuation of this conversation while the session may hold a prefill
that stopped part-way, and the next turn takes the `reuse` path and renders only
a tail.

This is exactly the state the dirty flag exists for, and the one existing test
("does not loop: a second refusal propagates") asserts only the call count.

**Fix.** The mark moved to the generation's OUTER catch, which is the only place
that sees every way the body can fail, so a throw anywhere between the first
`npuGenerate` and the return marks the session dirty. One exception, and it is
narrow: a failure whose own evidence says `operation: "session-reset"` keeps the
reset's more precise reason, because no generation ran to describe
(`isSessionResetFailure` in `lib/llm/attempt-failure.ts`). The GenieX llama.cpp
lane already marked in its outer catch and now carries the identical exception,
so the two lanes mark one wrapper for the same events with the same words.

A second hole in the same path went with it: the overflow retry's
`await this.resetSession()` was unguarded, so a reset failure arrived at the
generation catch and was classified `operation: "generate"` — an ELIGIBLE
failure class, for a generation that never ran, on a wrapper nobody could
rewind. Both reset sites now go through `resetSessionOrFail`, which classifies
it as `session-reset` (recognised and terminal).

Asserted by `qnn-session-ownership.test.ts` — the existing "does not loop" case
now asserts the snapshot, plus a case that the next turn resets rather than
continuing, and one for the reset-failure class. Verified to fail with the mark
removed.

### 45. `stop()` marks the shared scope dirty on one GenieX lane and not the other
**Status:** **Fixed (2026-10-10)** — JS only; device re-test outstanding

`QnnBackend.stop()` marks the scope dirty unconditionally, on the stated
grounds that whether the runtime had already prefilled is not knowable from
there. `GenieXLlamaCppBackend.stop()` only calls `npuCancel()` and relies on the
generation resolving with `canceled: true` (or throwing) to mark it. Both lanes
drive the SAME native wrapper, so the two have different ideas about when one
shared resource is dirty — the class of divergence
`geniex-session-scope.ts` was created to end.

A cancel that resolves WITHOUT the `canceled` flag therefore leaves the GenieX
lane continuing incrementally from tokens no message array accounts for. There
is no test for `GenieXLlamaCppBackend.stop()` at all.

**Fix.** `GenieXLlamaCppBackend.stop()` marks the scope dirty, unconditionally,
on the QAIRT lane's own stated grounds: by the time it returns the runtime may
have prefilled the whole prompt and decoded part of an answer that will never be
persisted as a message, and whether it actually did is not knowable from there.

The wording is no longer per lane either. `GENIEX_DIRTY_REASONS` in
`geniex-session-scope.ts` is the canonical list of every event that makes the
shared session unsafe — cancel requested, cancelled result, generation failed,
reset failed, teardown unconfirmed, not-a-continuation — so neither lane can
invent a second sentence for one event on one wrapper. That mattered in
practice: the QAIRT lane's `stop()` reason was once the unload path's sentence,
copied, so the one line Diagnostics prints to explain a reset named an event
that had not happened.

Asserted for BOTH lanes by `geniex-session-parity.test.ts`, which is written as
`describe.each` over the two so a case cannot be added for one of them only.
Verified to fail with the mark removed.

### 46. A trimmed QAIRT turn leaves the native KV permanently short of the sent history
**Status:** **Fixed (2026-10-10)** — recorded and reported; the trim is
deliberately NOT reset. JS only; device re-test outstanding

After a prompt-too-long retry, the session holds the TRIMMED history. The next
turn's message array is the full sliding window again, the scope says `reuse`,
and the incremental template renders only the tail — so the model goes on
answering from a history Vesta believes it sent in full. Nothing records it:
`lastTurnTrimmed` is reset to `false` at the top of the next generate, so
`historyTrimmed: false` is reported for every turn after the trim while the
session is still trimmed.

The direction is safe (less context, never another conversation's), so this is
a fidelity and diagnostics defect rather than a contamination one. It is the one
remaining place where displayed history and native KV diverge.

**Fix — the first of the two options, and the reason the second was rejected.**
`historyTrimmed` and `historyTrimmedMessages` are now on the shared scope,
cumulative, set by the overflow retry and cleared only by a reset, a load or a
confirmed teardown. `lastTurnTrimmed` stays and keeps its meaning — "did THIS
turn trim", which is the only question the run record should carry — so the two
answers sit beside each other instead of one standing in for the other.

Resetting at the next boundary was considered and is wrong. The trim drops the
OLDEST messages and always keeps the final one, so the KV remains a valid
PREFIX of the array Vesta sends and the incremental render stays correct: the
array's last assistant message is the KV's last assistant message, and the
template renders exactly the new turn. Forcing a full re-render instead would
re-send an array already known not to fit, be refused, and be re-trimmed — on
every single turn, at a full re-prefill each time. So the session keeps
continuing, and the fact is reported rather than paid for.

Reported in three places: the shared `genieXScopeDiagnostics()` block on BOTH
lanes' probe cards (`History trimmed: yes (-N message(s) since the last reset)`,
with a sentence explaining the direction), the per-pass session line in the turn
trace, and the full diagnostics report. Note that `docs/BUGS.md` #12 — the
per-message `History trimmed: no` row in generation metadata being ambiguous
after an earlier trim — is a SEPARATE entry and stays open: the persisted
envelope was deliberately not changed here.

Asserted by `qnn-session-ownership.test.ts` ("keeps saying the session is
trimmed on the turns AFTER the trim", which pins `lastTurnHistoryTrimmed: false`
beside `sessionHistoryTrimmed: true`) and by the scope's own suite.

### 47. The malformed-JSON retry's output cap is a no-op on both GenieX lanes
**Status:** **Fixed (2026-10-10)** — the cap now reaches both lanes, by a reset
plus a full re-render. JS only; device re-test outstanding

The retry appends `{ role: "assistant", content: raw.slice(0, 800) }`
specifically so a runaway first attempt "can't dominate the retry context or
re-seed the same degenerate pattern". On llama.rn, which is handed the whole
array every call, it works. On both GenieX lanes the incremental template
renders only the messages AFTER the last assistant one — so the truncated copy
is never sent, and the model is still attending to the FULL bad output already
resident in the KV.

So the mitigation for the loop is absent on the two lanes where the loop was
observed (BUGS #3).

**Desired:** on a stateful lane the cap has to be a reset plus a full re-render,
or the retry has to be declared llama.rn-only. Either way it should not look
like it is working.

**Partially mitigated, 2026-10-10 — the cap itself is unchanged.** A correct
fix is the reset plus full re-render, which belongs with the session-state
parity work (#44–#46) and was deliberately not attempted here. What landed
instead is the one mitigation that holds on every lane: the per-turn ledger
(`lib/orchestrator/tool-loop.ts`) fingerprints each pass's raw output, and a
correction pass that comes back **byte-identical** stops the turn with
`identical-payload` and its own sentence rather than retrying the shape that
produced it. That catches the observed symptom without pretending the cap
works.

**Fixed 2026-10-10, as the reset.** The retry declares that its array is not a
continuation, and a stateful lane resets and renders the whole array:

- `GenerateOptions.renderFullHistory` → `BackendGenerateOptions.requireFullRender`
  → the scope's `full-render-required` rule, which fires ahead of the lane and
  conversation checks (but after `empty`, where a reset would buy nothing). The
  flag describes the ARRAY, never a backend, so llama.rn ignores it for the
  reason it always worked there: it is handed the whole array on every call.
- The orchestrator sets it from whether the cap **actually truncated**
  (`rawWasCapped`), not unconditionally. An uncapped retry's array genuinely
  does match what the session holds, and making that one re-prefill would be a
  full render bought for nothing.
- Turn ownership is preserved across it: the retry keeps the same
  `conversationId`, so the reset is a re-render of this conversation's turn and
  not a change of owner. The scope still records the conversation afterwards.
- The `identical-payload` ledger check is kept, not replaced. The reset makes
  the cap reach the model; the ledger catches the model emitting the same bytes
  regardless. They answer different questions and only the second holds on every
  lane.

Asserted by `structured-output-pipeline.test.ts` (the flag is set when capped,
absent when not, and the replayed assistant message is 800 characters) and by
`geniex-session-parity.test.ts` for both lanes (the reset happens, ownership
survives it, and the NEXT ordinary turn stays incremental). Verified to fail
with the flag removed.

### 48. `loadModel` discards the teardown receipt it just asked for
**Status:** **Fixed (2026-10-11)** — the load refuses. JS only; device re-test
outstanding

`llm-engine.loadModel` calls `await releaseAll()` and ignores the
`EngineCleanupResult`. For the two GenieX lanes this is covered one layer down —
`VestaNpuModule.releaseLlmOrReject` refuses to create a session while the
previous one still reports ownership (`NPU_CLEANUP_FAILED`) — but llama.rn has
no such guard. A `LlamaContext.release()` that rejects leaves `context`
non-null, and the very next statement overwrites it with a fresh
`initLlamaClassified` result, orphaning the old context and its
`llamaCppSession` identity. The orphan can then never be matched by a receipt,
because the only record of its serial has been overwritten.

llama.rn's own `"Context limit reached"` literal is classified as exactly this
("reaching it means Vesta leaked a context"), so the leak is already recognised
as a defect on this side — this is a path that produces one.

**Desired:** `loadModel` should refuse on a release that was not authoritatively
confirmed, with the lane's own words, rather than building a second session over
it. This is a behaviour change on an error path and wants its own commit.


**Fix.** All three `releaseAll()` calls in `loadModel` go through
`releaseForLoad(lane)`, which reads the `EngineCleanupResult` and throws when
`released` is false, naming the lanes that did not release and the session the
engine still reports. It is an **adapter refusal** with
`operation: "load"` and kind `policy-guard-refused`, not a native failure: the
native release may well have succeeded and simply failed to prove it, so there
is no code to read and what is being reported is Vesta's own rule.

The refusal is what keeps the orphan recoverable. The session that would have
been overwritten is still the one `loadedSession()` reports, so a receipt can
still be matched to it and `model-store` can still ask for another unload —
which is the state its existing `runtimeFault` banner and retry already handle.

`lib/llm/__tests__/engine-cleanup.test.ts` — the refusal, its classification,
the old session's identity surviving it, and a normal load once a release is
confirmed. Verified to fail with the check removed.

### 49. A Stop during the fallback model's load is silently dropped
**Status:** **Fixed (2026-10-11)** — one latch after the load. JS only; device
re-test outstanding

The executor's cancellation latch is consulted after the primary failure, after
cleanup, and after consent — but not between `ports.load(target, row)` and the
fallback `ports.generate`. The load is the longest wait in the run (a
multi-gigabyte session), and the engine's stop flag is CLEARED at the top of
every `generate`, so a Stop pressed during that load sets `stopRequested`, is
never observed by `latch()`, and is cleared by the generation it was meant to
prevent. The fallback then answers a turn the user cancelled.

**Desired:** one `if (latch())` after the load, before the generation. It is one
line, but it changes a user-visible outcome on the cancellation path, so it
belongs in its own commit with its own test.


**Fix.** Exactly that: `if (latch())` between `ports.load` and the fallback
generation, recording `stage: "fallback-load"`, `output: "none"` and the
cancelled terminal reason.

The target stays **loaded**. It is a legitimately built session that the next
message will use, and tearing it down here would turn a Stop into a second
multi-gigabyte load. The latch itself is also no longer process-global: it
reads `stopRequestedBy(owner)`, so another surface's Stop cannot latch this run
(see #43).

`lib/llm/__tests__/fallback-executor.test.ts` — "stops after the fallback
target's LOAD when the Stop landed during it", asserting the load happened, the
second generation did not, and the record says no bytes were produced. Verified
to fail with the latch removed.

### 50. `BackendCleanupReceipt.cancellation` is never set to `cancelled`
**Status:** Confirmed by reading / debt

`cleanupAuthorization` refuses a receipt whose `cancellation` is `"cancelled"`,
and no producer in the repository ever passes it: every `cleanupReceipt(...)`
call omits the field, so it defaults to `"none"`. The rule is enforced instead
by the executor's own latch checks around cleanup, which is adequate — but the
receipt type permits a state nothing constructs, the diagnostics line
("Cancellation in force: none") is a constant, and a reader auditing the gate
will believe a check is live that has never fired.

**Desired:** either have the teardown path stamp the latch, or delete the field
and the branch and leave the latch as the single rule.

### 51. The llama.cpp backend object's execution surface is unreachable, and would violate the conversation invariant if it were not
**Status:** Confirmed by reading / debt

`selectBackend()` has no production caller — `routeModel()` in
`backends/routing.ts` replaced it — so of `LlamaCppBackend` only `supports()`
and `getDiagnostics()` are reached, via `backendDiagnostics()`. `load()`,
`generate()`, `unload()` and `loadedSession()` are dead.

`generate()` is the one worth recording rather than just deleting: it forwards
to `llm-engine.generate` and DROPS `conversationId`. The engine routes by what
is loaded, not by which adapter asked, so wiring this up while a GenieX session
were resident would send a generation with no conversation declared onto the
shared wrapper — the exact failure `geniex-session-scope.ts` exists to prevent,
reachable through a lane named "llama.cpp".

Also: `LlamaCppBackend.id` is `"llama.cpp"` while every other backend's id is
its `ModelBackendId` (`"llama_cpp"`), which
`diagnostics/execution-plan-snapshot.ts:240` already papers over with
`b.id === "llama_cpp" || b.id === "llama.cpp"`.

**Desired:** make `conversationId` non-optional on `BackendGenerateOptions` (the
compiler then asks the question at every adapter), align the id, and either
delete the dead methods or mark the class diagnostics-only.

### 52. `loadModel` reads the config database from inside the engine's load path
**Status:** Confirmed by reading / debt

The GenieX branch of `llm-engine.loadModel` lazily `require`s
`models/geniex-compute`, which imports `storage/database`, to hydrate the
per-model compute preference. The engine is the one choke point every lane's
load passes through, and it now has a storage dependency that only one lane and
only one caller needs — the fallback executor already supplies the unit
explicitly via `options.computeUnit`, which is the shape the rest of the system
uses.

The concrete cost so far is a test: `generation-metadata-backends.test.ts`
reached `expo-sqlite` through this require and failed for 17 commits (see the
handoff's test section), leaving the GenieX lane's generation-metadata contract
unasserted.

**Desired:** have the CALLER resolve the preference and pass `computeUnit`, as
the fallback path does, so the engine reads no database.

## Structured output / thinking semantics — 2026-10-10

### 53. No anti-loop sampler control reaches either GenieX lane
**Status:** FIXED, 2026-10-11 (TS + the NPU bridge). Awaiting physical validation

`DEFAULT_GENERATE` in `lib/llm/llm-engine.ts` set `penaltyRepeat: 1.1` and
`penaltyLastN: 256`, with the comment that the engine default of 1.0 "lets
greedy/low-temp decoding degenerate into endless repetition". Those values, and
`stopSequences`, were applied **only** in llama.rn's own `completionClassified`
call. They were not part of `BackendGenerateOptions`, `NpuGenerateOptions`
(`lib/native/npu.ts`) had no field for them, and `VestaNpuModule.generate` built
`GenerationConfig { samplerConfig = SamplerConfig { temperature, topP } }` and
nothing else.

So the only intra-generation loop control in the build was structurally
unreachable on both GenieX lanes — and BUGS #3 (the severe reasoning/tool loop)
was observed on QAIRT. The per-turn ledger added for #47 cannot help here: it
cannot see inside a single `generate` call.

**What the SDK actually exposes.** Answered from the pinned version's own
source rather than guessed: `com.qualcomm.qti:geniex-android:0.6.1`, read at
the `v0.6.1` tag. `com.geniex.sdk.bean.SamplerConfig` carries
**`repetitionPenalty`** (plus `presencePenalty`, `frequencyPenalty`, `topK`,
`minP`, `seed`, grammar), `jniutils.cpp` copies every field by Kotlin name into
`geniex_SamplerConfig`, and **both** plugins read the repeat penalty off it:
`build_sampling_params` sets llama.cpp's own `common_params_sampling.penalty_repeat`
(the identical field llama.rn sets), and `apply_sampler_config` sets QAIRT's
`GenerationConfig.repetition_penalty`.

**The fix.** `penaltyRepeat` now threads
`GenerateOptions` → `BackendGenerateOptions` → `NpuGenerateOptions.repetitionPenalty`
→ `SamplerConfig.repetitionPenalty`, defaulted on the backend-routed branch so a
caller that says nothing still gets it, and sent on the QAIRT prompt-too-long
retry as well as the first attempt. `lib/llm/sampling.ts` holds the per-lane
support table with its source citations, and `RunRecord.requestedSampling` plus
the Diagnostics sampler rows report what was **sent** — never attested, because
neither plugin reports its applied sampler back. Full matrix:
`docs/NPU-BACKEND.md` §10.

**Two things deliberately NOT done, both with evidence:**

- **The repeat WINDOW stays llama.rn-only.** `geniex_SamplerConfig` has no
  last-N member at all. The llama.cpp plugin never assigns
  `s.penalty_last_n`, so llama.cpp's own default stands; the QAIRT plugin sets
  `out.penalty_last_n` only from the context bundle's `dialog.sampler` block,
  which no API reaches. Nothing is emulated out of another knob, no key is sent,
  and the Diagnostics row is absent rather than printed as "not sent".
- **`presencePenalty` / `frequencyPenalty` stay unwired.** Both plugins support
  them and llama.rn is not sent them either, so wiring them would be a new
  sampling policy rather than parity.

**Open:** whether 1.1 is enough to break the observed QAIRT loop is a device
question, not a wiring one. The wiring is what was broken; if the loop persists
with the penalty demonstrably sent, that is a separate finding about the model
and the bundle — see #3 — and the next lever is `#54` (reasoning markup replayed
into history), not a larger penalty.

### 53b. Stop sequences: audited, nothing to wire, and QAIRT would refuse them
**Status:** Audited 2026-10-11. Not a bug; recorded so it is not re-opened

Traced while fixing #53, because a missing stop sequence would be a second
reason loops differ per lane. Vesta sends **none, on any lane**:
`DEFAULT_GENERATE.stopSequences` is `[]`, no caller anywhere sets
`GenerateOptions.stopSequences`, and llama.rn is therefore passed
`stop: undefined`. There is no asymmetry to correct, because there is no
behaviour.

Wiring them would also not be a free win:

- `QairtLlm::generate` **refuses** a non-empty stop list outright with
  `GENIEX_ERROR_COMMON_PARAM_NOT_SUPPORTED`. Sending one is a failed
  generation, not a degraded feature. Since one Kotlin `generate` serves both
  GenieX lanes, any future stop support must be lane-conditional in the bridge.
- The GenieX llama.cpp plugin's matcher is
  `strcmp(token_buf, s) == 0` against **one detokenized token**, not llama.rn's
  antiprompt scan over the accumulated output. A multi-token sequence
  (`</tool_call>`) that llama.rn would catch never matches there.

Recorded in `SAMPLER_SUPPORT` (`unsupported` for QAIRT, `approximate` for the
GenieX llama.cpp lane) so the Diagnostics row says *not supported by this
runtime* rather than a bare `0`, which would read as a choice Vesta made.

### 54. Reasoning markup is replayed into model history
**Status:** Confirmed by reading. **A prompt-stability decision, not a drive-by fix**

For a prose turn, the stored assistant `content` is the raw model text with its
`<think>…</think>` markup intact (deliberately — the Thinking UI and
`observedThinkingBlock` both read it back out of stored content). The
orchestrator's history replay pushes `content` verbatim, so every later turn in
that conversation re-sends the model its own prior reasoning.

Upstream chat templates strip prior reasoning from history; Vesta sends plain
strings per message, so nothing strips it. The cost is prefix tokens on every
subsequent turn and reasoning fed back as context.

**Desired:** strip reasoning from REPLAYED assistant turns only, keeping it in
the stored message. The replay would stay a pure function of stored content, so
the KV-cache invariant holds — but it changes the prefix of every existing
conversation once, which is a deliberate prompt change and wants its own
change, measurement and entry rather than riding along with a parser fix.

### 55. `CompletionResult.reasoningContent` is plumbed and never read
**Status:** Confirmed by reading. Low severity

llama.rn reports a separated reasoning channel, and `llm-engine` carries it as
`reasoningContent` into `CompletionResult` (`""` for every backend-routed
lane). Nothing in production reads it; Vesta re-derives reasoning from the raw
text for all three lanes instead, which is the right call while two of them
report nothing.

**Desired:** either use it as a cross-check on llama.rn's split (a disagreement
with `classifyOutput` would be worth seeing) or drop the field. Left as an
unread claim it looks like a working channel separation that is not in use.

### 56. Two passes that own no conversation reused the shared GenieX session
**Status:** **Found and fixed (2026-10-10)** by the session-parity work; device
re-test outstanding

`conversationId: null` means "this pass belongs to no conversation". The scope
caught it against a STRING owner — the background-extraction case #39 was about
— and then reused the session when the previous owner was also `null`, because
`null !== null` is false and the rule was a plain inequality.

Two callers send `null`. One is memory extraction. The other is **the assist
surface**, which calls `processMessage` with no `conversationId` at all, so every
spoken turn arrives as an unowned pass. Two assist turns in a row therefore took
the `reuse` path, and that is worse than it sounds: an assist array is
`[system, user]` with **no assistant message in it**, and GenieX renders "the
messages after the last assistant one" — which, when there is none, is all of
them. So the second assist turn appended a second whole system prompt onto the
first turn's KV, and the third a third.

**Fix.** The rule is now `unowned`: **only a non-empty conversation id may
reuse the session.** `null` (no owner), `undefined` (a caller that never said)
and `""` all reset, and the distinction between them survives where it is useful
— in the sentence Diagnostics prints. It still costs nothing on an EMPTY
session, which is checked first, so the first unowned pass after a load pays no
reset.

A latent sibling went with it: `QnnBackend.generate` collapsed `undefined` onto
`null` with a `?? null` before consulting the scope, so the two lanes wrote
different owners into ONE shared scope for the same input. No production caller
sends `undefined` today (every path goes through `?? null` in the orchestrator),
so nothing observable changed — but one wrapper with two descriptions of what it
holds is the exact class of defect the scope module exists to end, and the
`?? null` is gone.

Asserted by `geniex-session-scope.test.ts` and, for both lanes, by
`geniex-session-parity.test.ts` ("resets for a SECOND unowned pass too"). The
fix also surfaced two suites whose engine-level generations declare no
conversation (`npu-routing`, `durable-compute-evidence`); both now mock
`npuResetSession`, which is what the new rule makes them need.

**Not fixed here:** the assist surface still has no conversation identity of its
own. Giving it one is turn-ownership work (#42/#43) and out of this milestone's
scope; what is fixed is that an unowned pass can no longer inherit a session.

### 57. An unconfirmed GenieX teardown left the shared scope marked clean
**Status:** **Found and fixed (2026-10-10)** by the session-parity work; device
re-test outstanding

Both lanes' `unload()` clear the shared scope only inside `if (released)`, which
is right — a session that did not let go may still hold tokens, and claiming an
empty scope would let the next generation skip the reset it needs. What neither
did was mark it DIRTY in the other branch, so a failed teardown left the scope
describing a clean continuation of the conversation it had been asked to
destroy.

That is not a theoretical reading of the native side. `VestaNpuModule.releaseLlm`
**cancels and joins the in-flight generation first** and only then calls
`destroy()`/`close()`; if the destroy throws, the wrapper is retained
deliberately (so the load guard can refuse over it) — and what it is retaining
at that point includes a cancelled generation nothing accounts for. The receipt
even reported `sessionDirty: genieXScopeSnapshot().dirty`, which was `false`.

**Fix.** Both lanes mark `teardownUnconfirmed` when the native ownership answer
is anything but empty. Asserted for both by `geniex-session-parity.test.ts`.

## Global turn / engine ownership — 2026-10-11

Found while reconstructing the execution surfaces for the ownership milestone.
Both are consequences of the same absence as #42/#43 — a process-global stop
flag with no turn attached — and both were fixed with that.

### 58. A background extraction's timeout cancelled the foreground turn it was queued behind
**Status:** **Fixed (2026-10-11)** — JS only; device re-test outstanding

`drainPendingExtractions` arms a 30 s timer and then calls `generate`, which
takes the engine lock. The timer fires on wall-clock time, not on the
generation: if the drain's `generate` is still WAITING for the lock, the
timeout's `stopGeneration()` — process-global, no turn attached — cancelled
whatever was holding it.

That is reachable, and by an ordinary gesture. `chat-store.loadConversation`
and `clearConversation` both call `runSessionBoundary()` without awaiting it
(`docs/BUGS.md` #42 is about the same two call sites), so tapping "new chat"
while an answer is generating starts a drain whose generation queues behind the
user's turn. A turn that then takes longer than 30 s — a cold QAIRT prefill on
a long conversation is in that range — was cancelled by the extraction's
watchdog, and the user saw a truncated answer with `stoppedByUser` set and
nothing to say who stopped it.

The same shape applies to `cancelExtraction()`, which the orchestrator calls at
the top of every model route: it meant "stop the extraction" and said "stop
whatever is running".

**Fix.** The drain takes a `background` engine claim, and both its timeout and
`cancelExtraction` aim at that claim rather than at the engine. A claim that
has been pre-empted — the foreground turn took the engine, which is now an
explicit and documented pre-emption rather than a race — is no longer live, so
neither cancels anything. The drain also REFUSES to start while a turn owns the
engine, and refusing costs nothing because the queue is durable: the rows are
neither cleared nor counted as a failed attempt, and the next boundary runs
them.

Asserted by `lib/orchestrator/__tests__/extraction-queue.test.ts` (the claim is
taken and released, the refusal keeps the queue intact, a pre-empted release
does not clear the foreground turn's claim) and by the Stop-authority cases in
`lib/llm/__tests__/engine-cleanup.test.ts`. Verified to fail with the refusal
removed.

### 59. A fallback consent resolver could be handed to the wrong run
**Status:** **Fixed (2026-10-11)** — JS only; device re-test outstanding

`fallback-consent-store` held one bare `settle` function. `resolve()` settled
whatever was in it, with no record of which run had parked it. A second
`request()` while one is pending already resolves false immediately, so two
dialogs cannot coexist — but a late `resolve` (the Android back gesture landing
after `cancel()` had already run, a double tap) had no run to answer and would
settle the NEXT proposal instead. That is an approval nobody gave, for a target
nobody was shown.

It is adjacent to, and narrower than, the staleness problem the ownership
milestone was actually after: a consent is only good for the engine state and
the turn it was given about. The executor now re-checks both after the wait —
`ports.ownerStillLive()` for the turn, and "nothing was loaded while the dialog
was open" for the engine, which is what catches a model activation from Manage
Models taking the free engine lock during the wait.

**Fix.** The resolver carries its `runId`, and a `resolve(granted, runId)` for
a run that is not the pending one is dropped WITHOUT clearing the pending
proposal — which still has a turn waiting on it. `cancel()` omits the id,
because "whatever is pending" is what it means. The dialog passes
`pending.runId` from the proposal it drew.

Asserted by the consent cases in `lib/llm/__tests__/fallback-executor.test.ts`
(an approval refused once the turn no longer owns the engine, and one refused
because a session appeared during the wait) and by
`lib/diagnostics/__tests__/engine-ownership.test.ts`, which pins the three
answers the screen gives for a parked confirmation.

## Fallback session stickiness — 2026-10-11

Found while reconstructing what the turns AFTER a fallback actually do. The
stickiness itself was never designed — it was the consequence of one condition
(`chat-store.ensureModelLoaded`'s `active && !isLoaded()`) — and #60 is what
that absence of a policy allowed.

### 60. A sticky fallback session could descend a second profile lane on a later turn
**Status:** **Fixed (2026-10-11)** — JS only; device re-test outstanding

The one-hop bound is structural in `fallback-executor.ts`: a straight line,
primary then at most one fallback, asserted against `FALLBACK_ATTEMPT_LIMIT`.
It is a bound per RUN, and a run reads its "primary" from the LOADED session
(`primaryExecutionTarget`) — correctly, because a fallback decided from the
registry's selected row would be a decision about a model that did not fail.

But after a successful fallback the loaded session IS the fallback, and nothing
said so. So on the next turn the executor treated the fallback as the primary,
`oneHopFallbackTarget` looked for the first profile lane BELOW it, and a failure
there descended again: `qairt → htp` on one turn, `htp → gpu` on the next, with
each run honestly recording one hop and a `FallbackExecutionRecord` that named
`htp` as the model the turn had asked for. Two lanes walked, nothing anywhere
saying two had been walked — which is the multi-hop chain this project has
deliberately not built, reached by a different route.

With `askBeforeFallback` on (the default) each step still raises its own
confirmation, so the descent is visible; with it off it is silent. Either way
the provenance is wrong: the turn's metadata names a primary that was itself a
fallback, and the only record of the first switch is a `fallbackSession` claim
the reader has to join by hand.

**Fix.** `stickyFallbackRefusal` (`lib/llm/fallback-stickiness.ts`) — a pure
predicate over the claim and the session about to be fallen back from — and a
`stickySession` port the executor consults after the eligibility screen and
BEFORE the cleanup. A session a fallback opened gets no fallback of its own:
the failure is terminal with `reason: "exhausted"`, `stage: "no-target"`, and a
detail naming the run that made the session sticky. Refused before the teardown
deliberately, so the session stays loaded and the claim stays live for
`/fallback-retry-primary` to name.

Asserted by `lib/llm/__tests__/fallback-stickiness.test.ts` (the rule) and the
three one-hop-per-session cases in `lib/llm/__tests__/fallback-executor.test.ts`
(refused, refused after being found eligible, and permitted when the claim
describes another session). Verified to fail with the refusal removed.

### Not a bug: a fallback session serves conversations it did not fall back for
**Status:** **Evaluated and accepted (2026-10-11)** — stated, not changed

Conversation A falls back; conversation B then runs on the fallback too, and so
does the spoken assist surface and background extraction. That reads like a
leak and was audited as one. It is not fixable as stated, for a physical
reason: **there is one native session.** Scoping reuse by conversation means
unloading the fallback and cold-loading the primary on the switch into B, the
reverse on the switch back, a cold prefill measured in tens of seconds each
way, and a primary load that has just been observed to fail — so the likely
end state of honouring it is a confirmation dialog on every switch and the same
fallback again.

What was wrong was that the inheritance was silent and unnamed. It now has a
scope (the session serial), a basis (`sticky-fallback`), a recorded origin
conversation that nothing compares, a Diagnostics section, and a per-turn
`GenerationMetadata.fallbackSession` on every turn in every conversation that
runs on it. See `docs/model-execution-planner.md` → *Fallback session
stickiness*.

## Physical validation of build 1080 — 2026-10-11

Four steps run against the release APK (build 1080, commit `58ae698` (pre-rewrite `76f29f4`) plus the
then-uncommitted ownership, stickiness and #53 work, so the build was dirty and
its reported SHA does not describe its behaviour). Step 3 (exact Qwen3 2507
variants, "No thinking mode") passed. The other three produced #61–#64.

### 61. A loaded fallback session was unaccounted for until a generation on it answered
**Status:** **Fixed (2026-10-11)** — JS only; device re-test outstanding

`markFallbackSession` was called by `generateWithFallback`
(`lib/llm/fallback-ports.ts`) AFTER `runGenerationWithFallback` resolved with a
`fallback` summary. So the claim existed only for a fallback that had
*answered*, and every path between a successful load and a resolved generation
left a fallback model resident with nothing claiming it:

- the fallback's own generation failed (`stage: "fallback-generate"`);
- a Stop landed while the target was loading — where the executor
  **deliberately leaves the target loaded**, so that a Stop does not cost a
  second multi-gigabyte load;
- the generation did not return at all, which is what was physically observed.

Two consequences, and the second is the serious one:

1. `lib/diagnostics/current-model.ts` reported the relation as `unexplained`
   and `nextTurnRoute` as `unexplained-session` — both marked `attention`,
   both saying "nothing accounts for it" about a session Vesta had just built
   on purpose. The device export read: *selected QAIRT primary, loaded HiFi
   fallback, no live fallback claim accounting for the resident session*.
2. `stickyFallbackRefusal` found no claim, so the **one-hop-per-session bound
   of #60 did not apply on the failure path.** A fallback whose generation
   failed left a session whose hop nobody had spent, and the next turn in that
   conversation was free to descend a second profile lane from it — #60's exact
   shape, surviving on the branch #60 did not cover.

**Fix.** The claim is written when the fallback's session is **opened**, not
when it answers. `FallbackExecutorPorts.noteFallbackSession` is a new port with
one implementation (`markFallbackSession`), called by the executor immediately
after a successful `ports.load` and again after a generation that produced
text; `generateWithFallback` no longer writes it and
`FallbackGenerationResult.stickiness` is gone with it, so the claim has one
writer instead of two.

A load cannot say that the fallback WORKS, so that is a separate field rather
than folded into the claim's existence: `FallbackSessionClaim.generated` is
`false` at the load and `true` after a generation answers. Nothing routes on it
— the session is used either way, which is the policy — and every sentence the
claim appears in reads it, so no screen says a fallback "answered" when it did
not. `fallbackModelName` stays null until a run record supplies one.

Asserted by four cases in `lib/llm/__tests__/fallback-executor.test.ts` →
*a fallback session that loaded is accounted for, whatever happens next*:
the success path's two writes with one serial, a failed fallback generation, a
Stop during the load, and a port that throws after the load. Each checks the
real `nextTurnRoute` answer (`sticky-fallback`, not `unexplained-session`) and
the real `stickyFallbackRefusal`.

### 62. The fallback execution record was invisible until the run finished
**Status:** **Fixed (2026-10-11)** — JS only; device re-test outstanding

`recordFallbackExecution` was called once per run, by `finish`. A run that was
still in flight — or that stopped without reaching a terminal path — was
therefore not in the slot at all, and Diagnostics → *Last fallback execution*
described whichever earlier run had finished last.

That is exactly what the device export showed. A run was stranded after loading
its fallback target; the section still described a *primary-succeeded* run from
seven minutes earlier, while *Engine ownership* showed the chat turn holding the
engine for 260 s and the turn trace showed a turn with **zero generations and
nothing rendered**. The one fact needed to localize it — the stage the run had
reached — was the one fact nobody had.

**Fix.** `FallbackExecutionRecord.stage` becomes a **cursor**. The record is
published when the run begins (`stage: "primary-generating"`, a new
`FallbackStage` member) and republished as the cursor advances: `cleanup`,
`fresh-checks`, `consent`, `fresh-checks`, `transition-gate`, `fallback-load`,
`fallback-generate`. `finish` still overwrites it with the stage the run stopped
at, so a terminal record reads exactly as before. The slot holds the executor's
own object by reference, so there is still ONE writer for ONE run; what changed
is when it becomes readable.

`finishedAt === null` is now a live state rather than an impossible one, and
`fallbackHeadline` reports it as *fallback run in flight — stage: X* without
`attention` (an ordinary run is in that state for as long as its generation
takes; the elapsed hold is *Engine ownership*'s row).

Separately, **an unexpected throw inside the post-primary sequence recorded
nothing.** Every refusal goes through `terminal()`, which records; a throw from
a port or a reader that nothing anticipated unwound past all of it and left the
slot holding a partially-filled record with no terminal. `terminal()` now
throws a module-private sentinel, and a guard around the sequence records a
`not-attempted` terminal naming the **cursor's own stage** and the thrown
message for anything else. The caller still hears the PRIMARY failure on every
path — there is now exactly one `throw err`.

Asserted by `lib/llm/__tests__/fallback-executor.test.ts` → *a run in flight is
readable before it finishes* (a parked fallback generation, read through the
real slot and the real headline) and *records a stage and a reason when a port
throws after the load*.

### 63. `generating` was reported across the fallback's cleanup, checks and load
**Status:** **Fixed (2026-10-11)** — JS only; device re-test outstanding

`EngineOwnerState` had no value for "a model is being built for this turn".
The executor set `generating` the moment the consent dialog returned, and the
whole of what followed — two fresh checks, the transition gate and a
multi-gigabyte load — was reported as decoding. The device export showed
`state: generating` held for 260 s, which was consistent with a turn producing
tokens, with a turn stranded in the load, and with a turn stranded in its
generation; it could not distinguish them.

**Fix.** A fifth state, `loading`. The post-consent blanket transition is gone:
the executor now says `loading` immediately before `ports.load` and
`generating` immediately before `ports.generate`, so each of the two long waits
names itself and the no-consent path (`askBeforeFallback` off) is covered by
the same two lines. Asserted by the owner-state sequence in
`lib/llm/__tests__/fallback-executor.test.ts`.

### 64. A completed tool turn discarded the Thinking block it had streamed
**Status:** **Fixed (2026-10-11)** — JS only; device re-test outstanding

QAIRT Qwen3 0.6B, prompt "How are you doing?". A 766-character reasoning block
streamed into the Thinking block, the model emitted a `general_chat` call, the
tool ran, `general chat ✓` appeared — and the Thinking block vanished with it.

Nothing was wrong with the channel separation, and the diagnostics for the turn
say so: reasoning detected 766 chars, structured payload complete 137 chars,
payload parsed as a tool, prose 0, protocol hidden yes, hop 1, execution
succeeded, final rendered source the tool result. It is a completed-turn
presentation failure, not a protocol-separation failure.

The cause: for a tool turn the persisted `content` is the tool's own
confirmation or result, so the reasoning existed only in `chat-store`'s
streaming buffer and was dropped when the buffer was cleared. The same is true
of every render source that replaces the model's prose — a `lib/guards/`
refusal, a loop-protection message, the "cut off" notice — and of a confirm
card, where the reasoning behind a proposal disappears before the user decides.

**Fix.** `Message.reasoning`, a sibling of `content` on exactly the terms
`Message.failure` and `Message.generation` are: every path that turns messages
into a prompt reads `content`, so it structurally cannot reach the model and
cannot widen #54. The orchestrator tracks `renderedReasoning` beside
`renderSource` (the two are decided by the same pass at the same point) and
attaches it to the response **only** where `renderSource !== "model-prose"` — a
prose turn persists its raw text, markers and all, so a second copy would draw
the block twice. Bounded at `MAX_RETAINED_REASONING_CHARS` (4000): this is
display state for a collapsible block, not a transcript. `ChatBubble` prefers
the block `content` carries itself and falls back to the sibling, so the block
is collapsible exactly as it already was.

**Known limitation, deliberate at the time — now closed by #67.** The fix held
the block in memory for the session and did NOT persist it, so a conversation
reloaded from SQLite showed the tool turn without its Thinking block while a
prose turn (whose reasoning is inside `content`) kept one. That was reported
from the device as the remaining half of the same complaint, and #67 is the
migration.

Asserted by `lib/orchestrator/__tests__/retained-reasoning.test.ts`: the tool
turn, the confirm card, the prose turn that must add nothing, the bound, and two
isolation claims — the prompt built from a history containing the sibling is
byte-identical to the prompt built without it, and none of the reasoning text
appears in it.

### 65. A tool turn's reasoning is not evidence for thinking-capability observation
**Status:** Open — found while fixing #64, not fixed

`chat-store` calls `recordThinkingObservation(assistantMsg.content, …)`. On a
tool turn `content` is the tool's own sentence, so `observedThinkingBlock` finds
no marker pair and nothing is recorded. A model that produced reasoning only on
tool turns would therefore never reach `ThinkingStatus: "observed"`, however
many blocks the user had watched.

Not fixed with #64 deliberately: the observation path takes TEXT WITH MARKERS
and `Message.reasoning` is marker-free display text, so feeding it would mean
either reconstructing a marker pair (inventing bytes the runtime did not emit)
or widening `observedThinkingBlock`'s input contract. Both are decisions about
the evidence rules in `docs/thinking-capability.md`, not about showing a block.
Harmless today — the device had already recorded `observed` for that bundle
from a prose turn.

### Not reproduced in code: the stranded fallback generation itself
**Status:** **Answered by build 1085 (2026-10-11)** — see #66, which is the same strand with a stage, a cursor and a bound

#61–#63 are the three reasons the strand could not be localized, and all three
are fixed. The strand's own cause is NOT established, and the executor was
audited for it rather than guessed at:

- **No self-deadlock exists on the post-consent path.** `llm-engine.withLock`
  is a plain chaining mutex with no re-entrancy, and the executor's four engine
  calls — the primary `generate`, `unloadModel`, `loadModel`, the fallback
  `generate` — are strictly sequential, each acquiring and releasing before the
  next. `releaseForLoad` calls `releaseAll()` directly rather than
  `unloadModel()`, so the one nested-lock shape that would deadlock is already
  avoided. Nothing in the fallback path calls `resetConversationSession()`
  (which does take the lock) from inside a locked section.
- **Our own fallback load is not mistaken for an external one.** The
  post-consent staleness screens (`sessionAtAsk === null && sessionNow !== null`,
  and the `final` fresh check's session clause) all run BEFORE `ports.load`;
  nothing re-reads the engine for admission afterwards.
- **No post-consent terminal path fails to close the turn.** Each goes through
  `terminal()` → one `throw err` → the orchestrator's `catch` → its `finally`
  → `releaseEngine(owner)` exactly once, and an unexpected throw now does the
  same with a recorded stage (#62).
- **What remains is between a successful load and the first streamed token**:
  `ports.thinkingMode` (a SQLite read of the loaded row) and
  `npuGenerate` → `VestaNpuModule.generate` → `generateStreamFlow(...).collect`.
  The last is a native call that resolves its promise only when the flow
  completes, and the GenieX llama.cpp plugin's own decode loop is bounded by
  `cfg.max_tokens` — which the chat route sets to **4096**, against the bridge's
  own default of 320. A 4B Q4_0 on that lane, with the repeat penalty of #53
  **not yet in the tested APK** (so decoding at penalty 1.0, where the #3 loop
  was observed), can legitimately spend a very long time before its first token
  and far longer before 4096 of them.

So the honest reading was "either a native hang or a legitimately enormous
generation, and build 1080 could not tell them apart". Build 1085 reproduced
it with exactly the staging this predicted — stage `fallback-generate`, owner
`generating` rather than `loading`, a claimed resident session with
`generated: false` — and **the audit above held on every point**: the backend
was entered, no lock was contended, and the reset path was not taken. What it
got wrong is the conclusion that no bound was wanted. A bound on the whole
generation would indeed have hidden the state-machine questions; a bound on
the FIRST TOKEN, cancelled by the first token, separates the two candidates
instead of conflating them. That is #66.

### Not a bug: the "thinking off" turn ran on a model that offers no switch
**Status:** **Explained (2026-10-11)** — no code change; reconstruction only

Step 2 toggled thinking off and the next reply still showed a Thinking block.
A screenshot of that reply identifies the generating model as **Qwen3 0.6B on
QAIRT**, not the llama.rn Qwen3 1.7B whose toggle had been flipped. With that,
every layer behaved as specified:

- `thinkingSwitchControl` requires FOUR conditions, one of which is a lane that
  can ATTEST the runtime honoured the flag. **The GenieX lanes are
  `attested: false`**, so no switch is offered for a QAIRT model at all — which
  is why Step 1 correctly read *"Thinking observed" with no toggle* for the same
  bundle.
- `lib/llm/thinking-mode.ts` reads the preference of the **loaded session's**
  model id, never the registry's `is_active` row. The 0.6B row carries no
  preference, so `undefined` was sent, the bundle's own template default stood,
  and the model reasoned. The turn trace's *Thinking asked of the runtime* row
  reads `nothing — the model's own default stood` for such a turn, which is a
  third value distinct from `false`.
- Selecting the 1.7B row does not load it while a session is resident:
  `nextTurnRoute` answers `load: true` for `nothing-loaded` ONLY, by design, so
  a selection change over a live session is reported (`unexplained-session` /
  `superseded-selection`) and recovered by the user, not acted on.

So llama.rn was never asked to honour `thinking=false` on that turn, and no
conclusion about llama.rn's handling of the flag can be drawn from it. What the
session genuinely lacks is a *chat-side* statement that the model answering is
not the model selected; Diagnostics says it on two cards, the thread does not.

### Not a bug: the cross-conversation "fallback test" reasoning
**Status:** **Explained (2026-10-11)** — no code change; #54 is not the cause

The same reply's reasoning referred to "running a fallback test" although no
fallback test had happened in that conversation. It is not a KV leak and not
#54 (which is within-conversation):

- the GenieX session scope resets on `conversation-changed` and on `unowned`
  (`lib/llm/backends/geniex-session-scope.ts`), and a reset that cannot be
  confirmed marks the scope dirty, which forces a reset on the next turn. A
  turn in conversation B therefore re-renders its whole array;
- **`getMemoriesForPrompt()` takes no conversation id.** Durable memories are
  global and are injected into the system prompt of *every* conversation, as a
  broad top-15. The fallback testing in the other thread was ordinary chat
  text, and extraction quality is a known live problem (questions, pasted text
  and corrections have been stored as durable facts). A memory naming the
  fallback test is therefore a **supplied, model-visible, cross-conversation
  source** — by design, and the first place to look.

The check that settles it is on the device, not in the code: Memories screen →
look for a row mentioning the fallback test, and delete it. If no such row
exists, the remaining supplied sources are the conversation's own history and
the knowledge section (also global); only with all three excluded is this
ordinary hallucination. Narrowing broad injection to relevance-based retrieval
is `docs/ROADMAP.md` → *Memory system v2*.

## Physical validation of build 1085 — 2026-10-11

Build 1085 carried #61–#64 and the #53 native work. It reproduced the strand
with the staging in place, which is what #62 was for, and it answered the three
questions build 1080 could not: the fallback target LOADED, the sticky claim was
written with `generated: false`, the claim's serial matched the live serial, the
cursor was at `fallback-generate`, the owner was `chat / generating` (not
`loading`), and the attempt had a `startedAt` and no `endedAt`. So the strand is
inside `ports.generate` and nowhere earlier.

### 66. A fallback generation that never answers had no bound and no terminal
**Status:** **Fixed (2026-10-11)**, and the recovery REVISED the same day — the
threshold now asks the user rather than terminalizing. JS only; device re-test
outstanding.

**What stopped, and where.** Between `setStage("fallback-generate")` and the
first token. The executor was sitting on `await ports.generate(...)`, which is
`llm-engine.generate` → `withLock` → the loaded lane → `npuGenerate` →
`VestaNpuModule.generate` → `generateStreamFlow(...).collect`. No token reached
the observer, so no output was rendered, and the lane's own promise had neither
resolved nor rejected.

**The backend WAS entered**, and the three steps before it are all accounted
for. The injected `fail-before-output` case never calls the real
`ports.generate` at all — the decorator throws for attempt 1 — so the engine
lock was not taken for the primary. `ports.cleanup` and `ports.load` each take
and release the lock before the next call; `ports.thinkingMode` resolved, which
is what let the cursor advance to `fallback-generate` at all. And the GenieX
scope decision on that pass is `empty`, not `lane-changed`, because
`GenieXLlamaCppBackend.load` calls `clearGenieXScope()` on a successful load —
so `npuResetSession` is not on this path and cannot be what blocked.

**No JS self-deadlock exists, and that is now asserted rather than argued.**
`withLock` is a plain chaining mutex whose `prev` is a promise resolved only by
the previous holder's `finally`, so it cannot be poisoned by a rejection and has
no re-entrancy. The executor's four engine calls are strictly sequential.
`lib/llm/__tests__/generation-progress.test.ts` drives both shapes over the real
engine: a lane that never returns leaves the cursor at `lane-dispatch`, and a
call queued behind it stays at `lock-wait` with no lane named.

**What was actually wrong was not the hang — it was that the run had no way to
end.** Three consequences, all of them the executor's:

1. the turn never finished, so the owner was never released and every later turn
   was refused as `engine-busy`;
2. the execution record never terminalized, so the stage cursor was the only
   evidence and `endedAt` stayed null forever;
3. the engine's mutex is held by the unresolved call for the life of the
   process, so a later load, unload or reset queues behind it — which is why the
   only recovery was killing the app.

**Fix, in two parts.**

*Instrumentation.* `lib/llm/generation-progress.ts` — a process-local cursor for
the generation that has not come back, with four phases (`lock-wait`,
`lane-dispatch`, `streaming`, `settled`), written by `llm-engine.generate` and by
nothing else, read by Diagnostics (→ *Engine ownership* → **Generation cursor**)
and by the stall record. None of the other three diagnostics modules could
answer this: the run record is written when a lane FINISHES, generation metadata
describes a stored message, the turn trace needs text, and the engine owner says
`generating` for a healthy turn and a stranded one alike.

*The zero-output threshold.* `STALL_RECOVERY_INTERVAL_MS` = 180 s
(`lib/llm/stall-recovery.ts`), on a FALLBACK attempt only, and it is a bound on
the first token rather than on the generation: the first token cancels it, and
the executor additionally refuses to treat a raced deadline as a stall when any
token was observed. So a legitimately enormous decode is never touched and a
prefill that never answers is. 180 s is a little over twice the slowest full
re-prefill ever measured on device (64–79 s) against a lane that has emitted
nothing. **This does not reverse the "no timeout" decision** recorded under #62:
that argument is that a watchdog makes a deterministic strand and a slow decode
end in the same state with the same sentence, and a zero-output bound is exactly
the form that separates them.

**Crossing it is a user decision, not a terminal — revised 2026-10-11.** The
first fix terminalized the run on expiry, which decided something only the user
can decide: whether a lane silent for three minutes is stuck or merely slow on
this device, with this model, for this prompt. Vesta has no signal that separates
those, and being wrong costs either an abandoned working prefill or a dead one
sat on. So the threshold now reports what it can observe — the silent model and
lane, this interval's wait and the total, the tokens (0 by construction), the
engine cursor **verbatim**, which interval this is, and what the next lane would
be — and offers four answers with no recommendation: `stop` (cancel, end the
turn, leave the model resident), `stop-and-unload` (cancel, then release the
exact session), `next-fallback` (cancel, prove the release, load the next lane)
and `wait` (change nothing and re-arm the same bound, with no retry limit).

The owner says so: `awaiting-stall-decision`, a sixth `EngineOwnerState`, because
neither existing value is honest here — during a consent wait nothing is running,
whereas here the native call is very probably still in flight and still holding
the engine's mutex while nobody waits on it.

**Every unsafe step is gated on the cancellation SETTLING**, which means the
abandoned generation's own promise came back — the only evidence this process has
that the native call released the mutex — bounded by
`STALL_CANCEL_SETTLE_GRACE_MS` (30 s). Until that is true, nothing is torn down
and no model is loaded, because a teardown or a `loadModel` issued then would
queue behind a call nobody can account for, which is this bug itself. `stop`
leaves the model loaded on purpose, as in #49. `wait` touches none of it: the same
generation, session, owner and native call, with exactly one timer in flight at a
time.

**The automatic one-hop bound is unchanged** (`FALLBACK_ATTEMPT_LIMIT` = 2, #60).
A second hop exists only as a `next-fallback` choice, which is the single way back
to the top of the attempt loop, and the record keeps the two apart: `fallback` is
the automatic attempt, `recoveryHops` is every attempt that needed a human, and
`explicitRecoveryHops` counts authorizations so the gap between the two numbers is
the set of refusals. A hop reuses the contract's cleanup proof and
`freshAttemptDecision` unchanged and deliberately does NOT run
`fallbackTransitionDecision` — a stalled attempt is `unknown`, which that gate
makes terminal for an automatic retry, correctly; the authorization here is the
user's and is recorded as that rather than dressed up as a contract pass.

A tap is checked, never trusted: eight identity fields
(`stallRecoveryResponseMatches`), and a mismatch, a turn that has lost the engine
or a run cancelled meanwhile is recorded with its reason and overridden to `stop`,
so a stale `next-fallback` can never load a model. The prompt is drawn only in the
conversation that owns the turn; dismissing it and navigating away resolve
NOTHING and it is still pending on return; the chat Stop button is the one
external resolution and means `stop`.

`FallbackExecutionRecord.stallRecovery` records one entry per crossing with
everything needed to reconstruct the stall. The abandoned promise keeps one
handler, which writes `stall.lateSettlement` once if it ever comes back:
"resolved 12.4s later" and "never came back — the engine lock is still held by it"
are different bug reports, and only the first is recoverable without a restart.

**What this does NOT fix.** If the cancel does not make the native call settle,
the engine stays occupied by it. Every recovery path ends the TURN, releases the
owner and reports honestly; none can reclaim a mutex held by a promise that will
never resolve — which is exactly why `stop-and-unload` and `next-fallback` refuse
rather than proceed. `stall.cancelSettled` and `stall.lateSettlement` are the
fields that say which happened, and a `never came back` reading is the evidence a
native-side fix would need.

Asserted by 27 cases in `lib/llm/__tests__/fallback-executor.test.ts` (the
threshold asks and cancels nothing before the answer; a token prevents a prompt;
A/B/C/D each do what they say; B and C refuse without a proved release and
without a confirmed teardown; C needs a fresh choice per hop, counts the
authorization even when refused and terminalizes cleanly with no candidate left;
no automatic second hop; D re-arms from the choice, stacks no timers, and a token
in the extended wait prevents the next prompt; a stale or overridden response can
never act; late settlement changes no terminal; and the owner releases exactly
once on every path), 14 in `lib/llm/__tests__/stall-recovery.test.ts`, 11 in
`lib/store/__tests__/stall-recovery.test.ts` and nine in
`lib/llm/__tests__/generation-progress.test.ts`.

### 67. A tool turn's Thinking block did not survive a conversation reload
**Status:** **Fixed (2026-10-11)** — migration 14; device re-test outstanding

The remaining half of #64, reported from the device: QAIRT Qwen3 0.6B streamed
986 characters of reasoning, `general_chat` executed, the Thinking block was
there immediately after the turn, and leaving the conversation and coming back
lost it. The turn's diagnostics confirmed the live path was correct — 986 chars
of reasoning, a `<think>` marker, a structured `general_chat` payload, successful
execution, final rendered source `tool-result`.

**Where it was dropped: `saveMessage`.** `Message.reasoning` was in-memory
display state by design (#64), so the INSERT had no column for it and
`getMessages` had nothing to read. Nothing between the orchestrator and
`ChatBubble` was wrong; the store wrote the sibling, the renderer read it, and
SQLite never saw it.

**Fix.** Migration **14**, `ALTER TABLE messages ADD COLUMN reasoning TEXT` —
nullable, no backfill. `saveMessage` writes `message.reasoning || null` and
`getMessages` maps a non-empty column back to `reasoning`, so absent stays absent
and an empty block has one representation rather than two.

**Why the #64 reasoning does not survive contact with the device.** "A migration
whose content is raw chain-of-thought is a decision about storing reasoning" was
true and was the wrong way round: an ordinary PROSE turn already persists its raw
text with the markers in it, so the same reasoning has been in SQLite for every
turn the model answered itself. The column does not decide to store reasoning; it
stops a TOOL turn being the one exception, because there `content` is the tool's
own sentence. And a block that is present until you navigate is worse than one
never offered.

It is still display state and still cannot reach a model: nothing that builds a
prompt reads anything but `content`. A prose turn stores NULL here, because its
block is inside `content` and a second copy would be drawn twice.

Asserted by `lib/storage/__tests__/retained-reasoning-storage.test.ts` (nine
cases: the round trip, the prose turn's NULL, an empty block, a pre-migration
row, the upstream cap, repeated reloads, and that hydration adds exactly one key
and puts the text in no field a prompt reads) plus the two migration-chain cases
in `lib/storage/__tests__/migrations.test.ts`. The prompt-isolation half stays
where it was, in `lib/orchestrator/__tests__/retained-reasoning.test.ts`, over a
message of exactly the hydrated shape.

### 68. Every conversation claimed an assistant response while one turn ran
**Status:** **Fixed (2026-10-11)** — JS only

Noticed while #66's turn was stranded, but not caused by it: switching to another
conversation showed the same responding/ellipsis indicator there.

**Not a stale bubble and not a global engine-busy badge.** `StreamingFooter` in
`app/index.tsx` rendered `<FlameIndicator />` from `chat-store.isGenerating`
alone, and that flag is process-wide with no conversation attribution.
`loadConversation` and `clearConversation` clear `streamingText` and deliberately
do NOT clear `isGenerating` — the turn really is still in flight, and the
composer must keep refusing a second send — so the placeholder followed the user
into every thread they opened. The strand only made it last long enough to see.

**Fix.** `chat-store.generatingConversationId`, set beside `isGenerating` at
every site that sets it and cleared at every site that clears it (nine in all,
including the throw-outside-the-orchestrator path of #41 and the confirm-card
park), and the screen derives `responding = isGenerating &&
generatingConversationId === conversationId`. Engine ownership stays
process-global, as it must; what is now scoped is the one thing that is a claim
about a particular thread. `ChatInput` still reads the global flag, which is
correct: a second send must be refused, and a chat Stop must reach its own turn's
work wherever the user is standing.

**Amended by #71 (2026-10-12).** That last clause was half right. A second send
must indeed be refused process-wide, but `authorityMatches` refuses a chat Stop
whose conversation id does not match the owner's — so drawing the Stop button
from the global flag offered, in every other thread, a button the engine then
ignored. `ChatInput` now takes a `canStop` separate from `isGenerating`, and the
screen passes the conversation-scoped `responding` into it.

Deliberately NOT derived from the engine owner's conversation id: the engine may
be held by the assist surface or by a background extraction, and neither of those
is a chat turn with a bubble to draw.

Asserted by `lib/store/__tests__/chat-store-responding-scope.test.ts`: two
conversations with one active chat owner, the claim following the owning thread
across a switch and back, and release on every terminal path — success, error, a
throw outside the orchestrator, a confirm card, and a new chat.

## Zero-output stall recovery — 2026-10-12

Found by a read-only adversarial audit of `0dc12c7` ("Make the zero-output
fallback stall a user recovery decision"), before any device validation of that
commit. Five defects — #69 to #73, the last of them a product mismatch found in
the repair for #70 — plus two that are the same defect in two places. Several
share a shape: the executor acted on a belief about the engine, the lane or the
user that had stopped being true, or applied a bound meant for what Vesta does
unasked to a decision the user had just made.

### 69. The recovery cancellation cancelled its own run, so "Try next fallback" could never hop
**Status:** **Fixed (2026-10-12)** — JS only; device re-test outstanding

The engine has ONE stop flag, and `fallback-ports.ts` wired both ends of it to
the same claim: `cancelGeneration: () => stopGeneration({ claim: surface.owner })`
wrote it, and `cancelled: () => stopRequestedBy(surface.owner)` read it back as
the run's permanent cancellation latch. `stopRequest` is cleared only at the top
of the next generation (`llm-engine.ts`), and an unload, a teardown and a
settlement clear nothing.

So option C did all of its work and then refused itself. `settleCancel` asked the
lane to stop — which is exactly what C must do before anything may be torn down
or loaded — and from that moment `latch()` was true for the rest of the run. The
sequence was: cancel, prove the native call let go, release the stalled session
authoritatively, increment `explicitRecoveryHops`, then hit `if (latch())` and
terminalize `cancelled` with *"The run was cancelled after the stalled session
was released"*. The user tapped a button naming the model it was about to try,
got their session unloaded, and was told they had cancelled the run. Had that
line been removed, `acquireFresh`'s `cancelled: latch()` would have refused the
hop at the contract instead, and the post-load latch would have killed it after a
multi-gigabyte load.

**Not caught by tests** because the harness's `cancelled` is an independent fake
defaulting to `false`, with no relation to its `cancelGeneration` fake — including
in the cases that acquire a real `engine-owner` claim. The device coupling itself
was already asserted, in `engine-cleanup.test.ts`: `stopGeneration(...)` then
`stopRequestedBy(claim) === true`.

**Fix.** The distinction is now STATE on the flag rather than anything inferred
from timing: `stopRequest` carries a `cause` (`"user" | "recovery"`), and
`stopGeneration(authority, cause = "user")` records it. `stopRequestedBy` answers
for `"user"` only — it is the question "did my user cancel this run", and the run
latch is its only production reader. A `"recovery"` cause **never downgrades** an
existing `"user"` one for the same turn, so a Stop racing the recovery cancel wins
whichever order the two land in; nothing is cleared after the fact, which is what
would have created the race rather than closing it. Both causes reach the native
layer identically, so the lane is still told to stop and the GenieX session is
still marked dirty. `stopCauseFor(claim)` reports the attribution for diagnostics
and tests. Ownership checks are untouched.

Asserted by `engine-cleanup.test.ts` (five cases, including both race orders) and
by `fallback-executor.test.ts`' `deviceCancelWiring` harness option, which models
the device's single flag: C advances under it, B still unloads under it, and a
genuine Stop still terminalizes the run as cancelled.

### 70. Option A left the silent lane resident, sticky and unbounded for the next turn
**Status:** **Fixed (2026-10-12)** — JS only; device re-test outstanding

"Stop run" leaves the model loaded by design, and that is the whole of what
distinguishes it from "Stop + unload". But the session it leaves loaded is the
one that had just produced nothing for three minutes or more, and the claim
written at its load makes `stickyFallbackRefusal` refuse it a second fallback —
correctly, one hop per session.

So the next message ran on exactly that lane as an ordinary PRIMARY attempt, and
the primary attempt had no zero-output bound at all: no deadline, no prompt, no
recovery surface. A turn could sit in silence indefinitely with only the Stop
button, which is the state the recovery decision exists to prevent — reached one
turn later.

**Fix.** `FallbackSessionClaim.stoppedAtStall` (serial-keyed, so it expires with
the session) is written by option A through `markFallbackSessionStalled`, and a
run whose loaded session carries that mark gives its primary attempt the same
first-output deadline a fallback attempt gets — the only bound this executor puts
on a primary. The mark is not a diagnosis and is deliberately not a reason to
unload.

Crossing it opens the same four-choice prompt rather than ending the turn
unasked, because "merely slow" is the common case and `wait` is the answer for it.
All four answers mean something on this path: `stop` ends the turn, `wait`
re-arms, `stop-and-unload` releases the resident session through the contract's
own readers and claims nothing it cannot attest, and `next-fallback` advances one
further candidate — see #73, which is the second half of this entry and the one
the first fix got wrong. A token cancels the bound, so a marked session that is
merely slow answers normally, and an unmarked session arms no timer.

**Changed 2026-12-25 (brief 007):** every primary attempt that streams its answer now has the same
180 s first-output prompt, marked or not: a dense 12B on the NPU stayed silent for 292 s without a
word. It asks and cancels nothing. The silent JSON correction pass has no prompt. Source only.

**Superseded in part by #73 (2026-10-12).** The first fix drew `next-fallback`
disabled on this path and refused a tap that reached it anyway, on the grounds
that the resident session's one hop was already spent. That was the automatic
bound applied to a decision the user was making, and it is not the intended
product behaviour: a later turn that stalls again is a new stall event.

**Note on provenance.** The interval counter is the RUN's: a local copy in the
fallback loop restarted it at 1, so a prompt opened by the bounded primary and
the first prompt of the fallback attempt shared an id — and a prompt id is what a
tap is matched by.

### 71. A Stop pressed in another conversation answered a hidden recovery prompt
**Status:** **Fixed (2026-10-12)** — JS only

`ChatInput` drew the Stop button from the process-wide `isGenerating` (#68, and
correctly for the send refusal), while `chat-store.stopGenerating` resolved the
stall-recovery prompt through an **unscoped** `useStallRecoveryStore.stop()`. The
prompt itself is drawn only in its own thread.

So a user standing in conversation B, whose only visible affordance for a turn
running in conversation A was a Stop button, pressed it and answered — as option
A, a consequential choice — a question they had never been shown. The native half
of the same gesture was meanwhile DROPPED by `authorityMatches`, whose own doc
comment claimed the opposite of what it does.

**Fix, reconciling #68 rather than masking it.** The global flag answers "may I
send?"; the conversation-scoped claim answers "may I stop?". `ChatInput` takes
`canStop` separately from `isGenerating`, `app/index.tsx` passes
`canStop={responding}`, and the store's `stop(scope)` resolves a prompt only when
`stallRecoveryVisibleIn` — the same pure rule the dialog draws by — agrees. The
stale `CancelAuthority.conversationId` comment now matches the code.

### 72. A cancellation that never settled left every later engine operation queued forever
**Status:** **Fixed (2026-10-12)** — JS only; device re-test outstanding

When a recovery cancellation does not settle within
`STALL_CANCEL_SETTLE_GRACE_MS`, the executor correctly refuses to tear anything
down and says so, naming restart as the escape. But an abandoned native call
still owns `llm-engine`'s mutex, and every engine operation is `withLock`ed — so
the next message, the next load and the next unload all QUEUED behind a call
nobody can account for, and queued for the life of the process. The user saw a
spinner whose generation cursor never left `lock-wait`, with nothing anywhere
saying why.

**Fix.** `lib/llm/runtime-block.ts` names that condition. `settleAbandonedCancel`
marks it when the grace expires; `generate`, `loadModel` and `unloadModel` each
return a `RuntimeBlockedError` (`code: "ENGINE_RESTART_REQUIRED"`) **before the
lock** and before the progress cursor is opened — a rejected promise rather than a
synchronous throw, so a `.catch()` caller still works. Refusing the unload too is
the harder half to argue and is deliberate: a release is what somebody in this
state wants, and it cannot be given, because it would queue exactly like
everything else. Nothing claims the runtime is clean. The block is idempotent (the
first one keeps its account of itself), process-local, never persisted, and lifts
on EVIDENCE rather than a timer: one handler stays on the abandoned promise, and
if that call ever returns, the mutex is free and the block clears. Reported as a
`Runtime` row in Diagnostics' engine-ownership block and as `RESTART REQUIRED` in
its summary.

### 73. "Try next fallback" was impossible on a resident fallback session
**Status:** **Fixed (2026-10-12)** — JS only; device re-test outstanding

The second half of #70, and the opposite mistake to #69. Where #69 had the
recovery cancellation refuse its own run, this had the stickiness POLICY refuse a
recovery the user had explicitly chosen — and refuse it permanently, for the life
of the process.

The bounded primary of #70 runs on a session that is by definition a claimed
fallback session: `stoppedAtStall` lives on that claim. `stickyFallbackRefusal`
therefore refuses it another hop, correctly for an AUTOMATIC fallback, and the
first fix took that as settled: the prompt named no candidate, the dialog drew
the button disabled, and a tap that arrived anyway was refused in those words.

So a device whose primary lane and whose one fallback lane had both gone silent
offered exactly two remaining courses of action — restart the app, or go to
Manage Models — while the profile still named two further lanes that had never
been tried. The recovery surface stopped recovering at the point it was most
needed, and the sentence it printed described a bound on something Vesta does
unasked as though it were a bound on the user.

**What the bound is actually for.** `FALLBACK_ATTEMPT_LIMIT` (2) bounds the
AUTOMATIC budget, and one-hop-per-session bounds the automatic budget across runs
on one resident session: without it, `qairt → htp` on one turn and `htp → gpu`
on the next walked two lanes with each run honestly reporting one hop (#60). None
of that is an argument about a user who taps a button naming the model it is
about to try. An explicit recovery continuation spends no automatic budget and is
counted separately by construction — `recoveryHops` and `explicitRecoveryHops`,
never summed with `fallback`.

**Fix — an explicit state transition, not a bypass.** C is offered on the bounded
primary whenever a real eligible candidate exists, and performs the hop in this
order, every step gated on evidence:

1. cancel with `StopCause` `"recovery"`, so the run does not latch itself (#69);
2. require the abandoned generation's own promise to come back within
   `STALL_CANCEL_SETTLE_GRACE_MS` — otherwise refused, and the runtime is marked
   blocked (#72);
3. release that exact session through `attemptCleanupFromReceipt` →
   `cleanupAuthorization`, and require the receipt to AUTHORIZE continuing;
4. **drop the sticky claim keyed by that session's serial, on that confirmation**
   — `releaseFallbackSessionClaim`, reached through the new
   `FallbackExecutorPorts.releaseStickyClaim`. This is the transition, and it is
   why the hop becomes legal: the claim describes a session that no longer
   exists, and it is the one place the claim is a decision INPUT rather than a
   report;
5. read a FRESH planner input — a candidate chosen against a snapshot from
   before the teardown is a candidate chosen against a device that has since
   given several gigabytes back;
6. take the first lane BELOW the released session's own, through
   `oneHopFallbackTarget`, which advances exactly one candidate and refuses
   outright at a saved choice that no longer resolves rather than shopping on;
7. admit it through `freshAttemptDecision`, unchanged;
8. load and generate, filed as `recoveryHops` with `record.fallback` left null,
   because Vesta descended no lane by itself.

`stickyFallbackRefusal` is still ASKED after the release, and a claim that is
somehow still live still refuses the hop — nothing is bypassed and no ownership
check is weakened. Two gates are deliberately not run, each for a reason already
stated for the in-loop hop: `fallbackTransitionDecision`, because a stalled
attempt is classified `unknown` and the contract makes that terminal for an
automatic retry (claiming it allowed this would be a relaxation dressed up as a
check); and the consent dialog, because the tap on a button that named this lane
IS the consent.

**C is disabled only for a real reason, and the dialog prints it:** no eligible
candidate remains (no lane below, no saved choice, or a saved choice that no
longer resolves), the profile could not be read, or this session's own lane could
not be resolved. It is REFUSED in words, after the fact, when the cancellation
does not settle, when the release cannot be attested, or when a genuine Stop
lands while the prompt is open. The authorization is counted the moment the
teardown is attempted, so a refused hop still records that the user asked for
one.

The same explicit drop was added to the in-loop C, which had been relying on the
serial rule alone. Behaviourally identical there — the released session's claim
has already stopped matching — but it makes "the claim is dropped on a confirmed
release" one rule with one implementation rather than two readings.

### The open prompt asked about a state that could end underneath it
**Status:** **Fixed (2026-10-12)** — JS only; device re-test outstanding

Not numbered separately because it is the same defect in both stall paths. A
prompt asks about ONE state: this attempt is in flight and has produced nothing.
The zero-output rule was enforced only where the prompt was OPENED (`emittedAttempt
> 0` at the top of the interval loop) and never while it was open — and the
post-await checks reconciled against the turn and the latch but never against the
generation.

So for as long as the dialog was on screen — seconds to minutes, and exactly the
window in which a merely-slow lane comes back — tokens streamed into the bubble
underneath a dialog reading `Tokens so far 0` and *"Nothing has been cancelled,
released or reloaded while this is open"*, and a subsequent A or B then cancelled
a generation that was producing text or had already finished. The caller got the
PRIMARY failure rethrown and a complete answer in hand was discarded; the record
asserted the attempt *"produced no output ... and did not fail"* even when it had
resolved, and a rejection had its real classification overwritten with
`{ kind: "unknown" }`.

**Fix — an atomic transition, and the executor does not trust the store.**
`voidOpenPrompt(reason)` runs in the same synchronous step as the event that
caused it (the first-token branch of the token observer, and one settlement
handler on the attempt's promise): it withdraws the prompt instance through the
new `closeStallPrompt` port, which drops it from the store and resolves its parked
promise with `null` — never one of the four answers. `settledOutcome` is a
synchronous latch, because `Promise.race` reports which promise won and not what
became true while nobody was looking. After the await, an answer is honoured only
if the premise still holds, re-derived directly: `voided ?? (emittedAttempt > 0
? "first-output" : settled ? "settled-resolved" / "settled-rejected" : null)`. A
voided interval records `choice: "invalidated"` with its reason, a tap that
arrived anyway is recorded as REFUSED, and the loop waits for the generation it
was asking about — so first output continues unbounded, a result is delivered, and
a rejection keeps its real failure class. Three `StallRecoveryInvalidation`
reasons, each a thing that happened rather than a timeout.

### Diagnostics: the interval row did not exist while the prompt was open
**Status:** **Fixed (2026-10-12)** — JS only

`StallRecoveryIntervalProvenance` was appended after the choice resolved, so a
run parked on a question for minutes — the exact run whose provenance matters —
had no row for it at all, and the report printed `Outcome: not recorded`. The same
reader problem #62 fixed elsewhere in the same commit by making `record.stage` a
cursor.

**Fix.** The row is published when the threshold is crossed, with `choice: null`
meaning STILL OPEN, and is mutated and republished in place — one logical row per
interval, never a second entry. New fields: `invalidation` (reason and when) and
`runtimeBlocked`. The report names STILL OPEN / INVALIDATED / UNANSWERED, prints
the withdrawal reason, and prints the blocked-runtime line.

## Thread routing physical validation — build 1094, 2026-10-21

Physical testing of the per-conversation thread model routing milestone
(`0ce7327`, merged as `3ee2379`). Thread routing itself substantially passed:
conversation-scoped confirmation, direct per-thread selection, GPU threads
staying on GPU, Return to Default, default threads returning to the global QAIRT
primary, Stop during a thread-model load preventing generation, and the
diagnostics distinctions. Three findings; the third was exposed during the test
but is a tool-authority defect, not a thread-routing one.

### 74. A fallback the profile names was missing from "Choose another fallback"
**Status:** **Fixed (2026-10-21)** — JS only; device re-test outstanding

QAIRT Qwen3 4B Instruct 2507 failed before output; the dialog offered "Choose
another fallback (5)" and "Pick another model for this thread (4)", and the
GenieX GPU lane of `Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0` — in the profile,
with a successful GPU generation on record — was only under the second.

No cap and no collapsing were involved: every screened offer was in one of the
two lists, one entry per exact lane. The split was the cause. "Another fallback"
meant only what `plannerRelatedKeys` relates to the failed row, and the planner
relates by NAME identity: `qwen3-4b-instruct-2507-fraqtl-hifi` is not
`qwen3-4b-instruct-2507`, and an equal size in the same family is
`unclassified` — so every lane of the HiFi row was "another model".

Fix: every target the user's fallback profile names (`profileConfiguredKeys` —
saved choice per lane in Custom, recommendation otherwise, each resolved
exactly) is an alternate whatever the planner's relation, listed first in lane
order and labelled "In your fallback profile". Exact `ExecutionTarget` keys, so
one row on HTP, GPU and CPU stays three entries. Neither list is capped.
`lib/llm/__tests__/fallback-executor.test.ts`.

### 75. Stop during a model load latched but looked ignored
**Status:** **Fixed (2026-10-21)** — JS only; device re-test outstanding

Stop pressed during a thread-model load was honoured — the turn ended
`stopped-before-generation` with "Stopped while the model was loading. Nothing
was generated." — but only after the load returned, and nothing acknowledged
the press, so it was tapped about seven times.

A load cannot be interrupted: llama.rn's `initLlama` and the GenieX `npuLoad`
bridge take no abort, and every teardown takes the engine lock the load holds.
The first press already latched (`stopGeneration` stamps the flag with the
turn; the owner is in `loading`). So the fix is feedback only:
`chat-store.stopRequested`, set by the first press the engine's authority
accepts (same `cancellableOwner` predicate), stamped with the turn and shown only
in that conversation while it responds; the Stop button turns disabled
"Stopping" and a line says the model has to finish loading and nothing will be
generated. Nothing claims the load stopped. Cleared by the next send.

### 76. A scheduling call ran because the model copied a refused one from history
**Status:** **Fixed (2026-10-21)** for scheduling tools on the model route — by
deterministic authority, replacing an unsafe first repair (below); the history
representation is PARKED

Turn A, "Before output is still after loading the model I noticed.", ran on a
fallback 1.7B that emitted `set_alarm` with `"message": "Confirmation message for
the user"` — the system prompt's placeholder. The temporal guard refused it.
After Return to Default, "Let's try this on default now" got
`set_alarm(time: "09:53", label: "default")` from the QAIRT 4B, and it ran.

Mechanism, reproduced end to end (`lib/orchestrator/__tests__/unrequested-action.test.ts`):

1. **History contamination.** A refused tool turn is persisted as an ordinary
   assistant message — the model's own `message` as content plus
   `toolCall`/`toolResult` — and replayed into every later prompt as
   `"Confirmation message for the user\n[Tool: set_alarm → failed: set_alarm was
   given time, but the request contains no time, date or duration to have taken
   it from]"`. Read by a model, that is an unfinished action waiting for a time.
2. **"now" grounds a time.** It is temporal evidence, so the current message
   carries a `[Time context: …]` line with the clock (the source of a value like
   09:53), and `ungroundedTemporalValue` — which asks only whether the request
   contains ANY temporal expression — passed.
3. **No intent check.** No rule asked whether the request asks for an alarm.
   The five `lib/guards/` rules all assume a request that does ask for an action.
   `set_alarm` is confirm-gated only while `confirm_destructive_actions` is on.

Both a history bug and an action-authority bug; the authority bug is the one
that let it execute.

**The first repair was unsafe and is replaced.** It admitted a scheduling call
when the raw text of this turn or of the previous user turn contained a
scheduling trigger word. A word is not a request: "Why did you try to set an
alarm now?" authorized an alarm on the same turn, and four of five adversarial
previous-turn cases ("I don't want an alarm." → "Try it now.", …) executed.

**The rule now: conversation history is context, never authority.** A
model-proposed scheduling call runs only with a `SchedulingAuthority`
(`lib/scheduling/authority.ts`) for exactly its family, and the only producer
is the deterministic parser:

- **New request** — THIS utterance is a scheduling request the parser
  recognized and deliberately handed to the model (`ScheduleParse.deferred`,
  today only a calendar event it cannot title or time). Every other scheduling
  request the parser recognizes it answers itself, so in practice the model
  route almost never holds authority — which is the point.
- **Continuation** — thread chat holds the parser's own pending clarification
  for THIS conversation (`lib/orchestrator/pending-clarification.ts`) and the
  reply is a validated answer to the slot it asked for (`answerClarification`),
  and the completed request is such a hand-off.

`unrequestedActionRefusal(tool, authority, lang)` takes no string: no raw
utterance, current or previous, can reach it. A model's proposal, assistant
prose, a tool result and a refused call cannot create authority or a pending
clarification, so changing a thread's model (1.7B → 4B) inherits nothing.

**"Set an alarm." → "What time?" → "7am" still works, and now without any
model:** the parser's clarification (`DeterministicResult.clarification`:
family, missing slot, the utterance to resume) is held per conversation,
process-local, for ONE turn. Thread chat used to discard it. The next turn in that
conversation takes it; a reply that is nothing but a value for the asked slot
(read by the parser's own scanners, leftovers checked with its own
`leftoverPhrase`) completes the original request through
`parseSchedulingCommand`. A question, a negation or withdrawal, a reply naming
a scheduling family of its own ("my alarm clock says 7am"), "now" for a clock
slot, an abandonment ("never mind" — handled by the existing abandonment layer)
or any unrelated message drops it. Another conversation's turn neither reads
nor consumes it. It is not persisted: a restart ends it, as it ends the assist
surface's, and the resumed request's relative words would otherwise resolve
against a different day.

**Not covered, deliberately:** `make_call`/`send_sms` (confirm-gated; `phone` is
not a communication trigger, so a class rule would refuse "phone mom"); the
router lane and the dispatcher (they keep `admissionRefusal` unchanged — the
router lane is developer-gated); the assist surface, which still continues its
own clarification by concatenation (`assist-store.clarifying`) and grants no
model-route authority (a negated request no longer reaches it — #77). "ping me in 10 minutes" is not parser vocabulary, so a
model's timer for it is refused — conservative and intended; vocabulary is a
separate parser milestone. **Parked:** how a refused tool turn is represented
in model history (it still replays the model's false confirmation text) — a
change to replayed history bytes, so a separate prompt/KV decision. Harmless to
authority now, since history grants none.

### 77. The parser treated a negated scheduling sentence as a request
**Status:** **Fixed (2026-10-21)** — pre-existing, found during the #76 audit

"Don't start a timer for 10 minutes" started a ten-minute timer (label "don t")
with no model involved. "I don't want an alarm." and "I'm talking about an
alarm, not asking you to set one." got "What time should I set it for?", and
"Don't start a timer." got "How long should the timer be?".

**Root cause:** `parseSchedulingCommand` read no negation at all. Family
detection found the trigger, the scanners found the duration or clock, and
"don't" was dropped as filler (it surfaced only as the label "don t"). The
parser already declined a question, another person's device and a message that
mentions scheduling; negation was the same defect class with no decline.

**Fix:** a third decline, before family detection —
`if (withholdsRequest(raw, lang)) return { status: "none" }` — so a withheld
request is answered by nothing deterministic, asks no question, holds no
clarification and is never `deferred` (so it grants no `SchedulingAuthority`).
It reaches the model as conversation, where any scheduling call is refused by
`unrequested-action`. The router lane's temporal re-derivation uses the same
parser, so a routed call on a negated sentence now refuses too.

`withholdsRequest` is scoped to what a negation GOVERNS, not to whether a
negation word occurs. The audit showed an any-position rule would have declined
"Remind me to cancel the gym at 6pm", "Remind me not to forget my keys",
"for 7, not 8", "10 minutes, no wait, 15" and "…so I don't burn the pasta".
Rules, all outside the item's content (`reminderSubjectStart`):
negators ("don't", "do not", "not", "never", "non", "mai") count only when they
negate a scheduling word, an action verb, or a wanting/asking verb that leads to
one ("don't want an alarm", "not asking you to set one"); "no"/"niente" only
directly before a scheduling noun ("no alarm"; not "no, set an alarm"); withdrawal
verbs ("forget", "cancel", "stop", "delete", "remove", Italian forms) only before
the first scheduling word. "Don't (let me) forget" / "non dimenticare" is the
reminding idiom and never withholds. A clarification REPLY is screened with the
broader `replyNegates` (any negation), since a bare answer has no content or
correction to protect. Locked by `lib/scheduling/__tests__/negation.test.ts` in
both directions and end to end in `unrequested-action.test.ts`.

Existing treatment kept for the idioms: "Don't forget to remind me at 7." asks
what to remind about (as before); "Don't let me forget to call Anna tomorrow."
has no trigger and goes to the model (as before); "Make sure I don't forget my
appointment at 3." creates a calendar event at 3 (as before — arguably it means a
reminder, but that is existing behaviour, not changed here).

**Intentionally declined (fail-closed):** "Don't wake me before 7", "Cancel my
alarm" / "Stop the timer" (no cancel tool exists; previously these asked a time),
"Forget it, set an alarm for 7" (withdrawal before the trigger). A negation inside
an alarm label or event title that negates an action verb ("set an alarm called
don't set") also declines. Each costs one escalation and grants nothing.

### 78. A reminder's subject drops a leading "not"
**Status:** **Fixed** — branch `reminder-subject-negation-repair`

"Remind me not to forget my keys at 7pm" scheduled a reminder whose text was
"forget my keys"; "Remind me tomorrow at 9am not to skip breakfast" → "skip
breakfast". The request was correct (the time and the action were right) but the
text the notification showed said the opposite of what was asked.

**Root cause.** `reminderSubject` (`lib/scheduling/parse.ts`) took the subject
from after the first English "to" (`/(?:^| )to (.+)$/`), so a negator directly in
front of the marker was consumed with the frame. `reminderSubjectStart` located
the marker independently, with the same blind spot. #77's `withholdsRequest`
correctly judged that "not" as content, so this was subject extraction only,
never action authority.

**Fix.** One locator, `subjectBoundsFrom`, used by both. It returns the marker
end and, separately, a content negator: English "not"/"never" directly in front
of a "to" marker and at or after the reminder trigger. `reminderSubject` drops
the marker and prepends the negator → "not forget my keys", "never leave the
oven …". `withholdsRequest` still scans up to the MARKER, so the negator stays
judged by #77: "Remind me not to set an alarm at 7pm" keeps declining (it negates
an action verb), and "Don't/Do not/Never remind me to …" withhold as before.
Unchanged: "to not forget" (already inside the subject, never duplicated), a
later "not to" in a compound subject ("call mum, not to text her"), a "not" in
front of the request ("Not to bother you, but remind me…"), a subject that comes
before the trigger ("…I have to text Kenji, set a reminder"), and Italian, whose
negator follows the marker ("di non dimenticare"; `CONTENT_NEGATORS.it` is
empty). Locked by `lib/scheduling/__tests__/reminder-subject.test.ts` and end to
end through the real dispatcher in
`lib/orchestrator/__tests__/scheduling-safety.test.ts`
(`set_reminder("not forget my keys", "…T19:00:00")`, no model).

### 79. A reminder's subject loses a trailing particle
**Status:** **Fixed** — branch `reminder-subject-negation-repair`

"Remind me never to leave the oven on at 9pm" → "never leave the oven"; "Remind
me to turn the oven on at 5" → "turn the oven". The same cleanup also cut the
FRONT of a subject: "put the kettle on" → "kettle", "set up the tent" → "tent",
"turn it on" → "turn", "log in" → "log", "pick mum up" → "pick mum"; and it left
anchors it did not know: "call mum by 5pm" → "call mum by", "around 5pm" →
"call mum around", "at 5pm tomorrow" → "call mum at tomorrow", Italian "tra 10
minuti" → "chiamare la mamma tra".

**Root cause.** `reminderSubject` removed only the clock/duration SPANS, which
by the scanners' grammar exclude their anchor ("at" in "at 9 pm", "in" in "in
10 minutes"), and then ran `trimPhrase` from both ends with `STOPWORDS` — the
timer/alarm LABEL list, where "put", "set", "on", "up", "in" are frame. The
trailing trim was the only thing removing "at"/"in", and it could not tell
those from a particle ending the user's phrase.

**Fix (`lib/scheduling/parse.ts`).** Structural first: each clock span leaves
with the anchor `scanClock` itself requires in front of a bare hour
(`CLOCK_ANCHORS`: at/by/around/for; alle/all/le/ore/verso) and each duration
span with its offset preposition (`DURATION_INTRODUCERS`: in/for/after;
tra/fra). Then `trimSubject` trims frame words with an edge-aware list: a
leading content verb (`SUBJECT_LEADING_VERBS`: set, start, give, make, put, add,
create, wake) and a trailing particle (`SUBJECT_TRAILING_PARTICLES`: on, up, in)
are kept; each stays trimmable at the other edge, so "…I have to text Kenji, set
a reminder" still ends at "kenji". A subject made only of stopwords is still no
subject ("remind me to set a reminder" → `missing-subject`). "off", "out",
"over" were never stopwords and were never damaged. English only on the word
lists; Italian gains only the structural "tra"/"fra" removal.

Unchanged, by design: day words stay in the subject as before ("call mum on
friday", "call mum tomorrow"); "until 10" anchors no clock, so "keep the TV on
until 10" still asks for the time; a part-of-day phrase after the hour still
leaks ("at 5 in the afternoon" → "call mum in the afternoon", previously "call
mum at in the afternoon"). "wake up" / "set up" alone are all-stopword subjects
and still ask, as before. Locked by `reminder-subject.test.ts` and end to end in
`scheduling-safety.test.ts`.

## Literal backspace bytes where `\b` was meant — 2026-10-25

### 79. The native log redactor never blanked an `Authorization` credential
**Status:** **Fixed** in source (`native/android-npu/VestaNpuModule.kt`); reaches a
device only after the next NPU prebuild + build

`AUTH_SCHEME_TOKEN` in `redactSecrets` began with a literal 0x08 byte instead of
`\b`. A Kotlin `"""raw"""` string performs no escape processing, so the pattern
`Regex` compiled was "a backspace, then Bearer|Basic" — which no log line contains.
Every `Authorization: Bearer …` / `Basic …` value passed through untouched;
verified with `java.util.regex` against the source bytes, before and after. Both
logcat captures route every line through `redactSecrets` (`genieXLogReport` →
Diagnostics screen, the clipboard summary and the shared full report;
`deviceSelectionReport` → `runtime.deviceSelection.lines` → `compute_evidence.deviceLines`,
persisted, and Diagnostics). Exposure was improbable — GenieX's Rust hub half logs
no URLs or headers, Vesta sets no HF token, and the device capture is filtered to
device-selection lines — so this was a dead control rather than an observed leak.
`SECRET_QUERY_PARAM` was unaffected. Known limits, unchanged and pinned by
`lib/native/__tests__/npu-log-redaction.test.ts`: a value under 8 characters is not
blanked, and the scheme word before any long word is ("the bearer REDACTED").

Same root cause, test integrity: `CLOCK_OR_IO` and the `fallback-ports.ts`
forbidden-call regex in `execution-planner-isolation.test.ts` began with the same
byte, so neither could ever match. Corrected, both expose **no** hidden violation.
All four occurrences (the fourth a path in `AGENT_HANDOFF.md`) entered with commits
that wrote `\b` through a step that processed escapes (1e90d57, 78f3690, 918d1ae,
920986a). `lib/build/__tests__/source-integrity.test.ts` now fails on any 0x08 in
a tracked text source.
## Diagnostic secret redaction — 2026-10-25

### 80. Native error text reached diagnostics without passing the redactor
**Status:** **Fixed** (TypeScript only — no native change, no prebuild). Severity
LOW: no credential has been observed, Vesta sets no HF token and pins `hf_token`
null, so this closed a bypass rather than a leak.

`VestaNpuModule.redactSecrets` was applied to exactly one kind of text: the GenieX
logcat lines `genieXLogReport` and `deviceSelectionReport` capture. Every other
native string crossed the bridge in the SDK's or the JVM's own words —
`initError` (in `genieXLogReport` and as `probe().error`), every `promise.reject`
message (`NPU_LOAD_FAILED`, `NPU_PULL_FAILED`, … carry `e.message`), the hub
listing's `error`/`nativeMessage`, `installedReport`'s `getPathsError` and
`<threw: …>` values, the teardown report's `errorMessage` and step details, and
every report's catch-all `error`. From there it reached the Diagnostics screen
(`lastError`, `unavailableReason`, the hub card), the copied summary and the
shared full report, the logcat copy of the report, a chat banner and the
fallback record. On this branch the gap was wider than designed, because the
native `AUTH_SCHEME_TOKEN` had the same 0x08 byte; the already-integrated
`literal-backspace-regex-repair` removes it: the captured lines were not blanked
for `Bearer`/`Basic` either, and `compute_evidence.device_lines` persists them.

**The rule now:** raw runtime errors are internal; diagnostic strings that are
persisted, displayed or exported are sanitized. One shared function,
`lib/diagnostics/secret-redaction.ts`, is the native rule exactly (same two
patterns, same replacements, parity asserted against the Kotlin source), applied
at three boundaries:

1. **The bridge** (`lib/native/npu.ts`) — where native text enters TypeScript.
   A rejection is redacted IN PLACE (`redactThrown`: same object, class and
   `code`; `message` and `stack` redacted), so `readNativeFailure` and the
   classifier read what they always read. A result the app acts on has only its
   free-text error fields redacted — paths, model names, chipsets, codes and
   booleans are never touched; a report that exists only to be shown is
   redacted whole. Generated text is the model's answer and is not touched.
2. **SQLite** — `saveComputeEvidence` redacts `device_lines` before writing, and
   `listComputeEvidenceForDiagnostics` redacts on the way out. That read is not a
   repair: a row an older build wrote is shown redacted and never rewritten.
3. **Export** — `buildReports` redacts every section body before bounding and
   joining, so the clipboard summary, the shared full report and the logcat copy
   hold the rule whatever any formatter does.

The redactor is idempotent (`REDACTED` is itself eight credential characters),
so text the bridge already redacted passes the report builder unchanged — no
`REDACTED REDACTED`. Its known limits are the native policy's, pinned and
unchanged: a `Bearer`/`Basic` value under eight characters is kept, and the
scheme word before any long word is redacted ("the bearer REDACTED"). Tests:
`lib/diagnostics/__tests__/secret-redaction.test.ts`,
`lib/native/__tests__/npu-bridge-redaction.test.ts` (the real bridge over a
mocked module, through a real backend's `lastError` and refusal),
`lib/diagnostics/__tests__/diagnostic-redaction-boundary.test.ts` (real SQLite).

**Historical data:** a `compute_evidence` row written before this fix keeps its
stored text; it is redacted whenever Diagnostics reads it, and it is replaced by
the next successful generation in the same scope. No migration. No other table
holds native error text: `Message.failure` and the error bubble are memory-only.

**Not in this fix, classified:** Kotlin `Log.w(TAG, …, e)` writes raw exceptions
to logcat under the `VestaNpu` tag (device logcat, internal — Vesta's capture
reads only `GenieXSdk`); llama.rn, the router runtimes and Vesta's own HF
downloads carry no credential to leak (safe by construction); the MCP screen
shows its bearer token on purpose and nothing puts it in a report.
### 80. Return to default on a fresh chat created an empty conversation that boot restored
**Status:** **Fixed** — branch `conversation-row-persistence-repair`, 2026-10-25.
(Numbered 82 in the integration line; #79 and #80 are already assigned, and #81 is
reserved by the pending build-provenance repair.)

A fresh chat exists only on screen until its first message. Pressing Default in
its thread-model controls called `setConversationRoutingOverride(id, null)`,
which ran the same `INSERT OR IGNORE` the non-null path uses before its
`UPDATE` — so a row with zero messages and no override was created.
`getLatestConversation` had no filter, so the next boot (and delete-and-switch)
restored that empty row as the current chat. History was already safe: it lists
only `message_count > 0`.

**Rule:** a conversation row exists only while it carries durable state.
Zero messages + a valid thread override = a meaningful draft (restorable, not
listed in History, which shows conversations with messages). Zero messages + no
override = not a conversation: never created, never restored, never listed.

**Fix** (`lib/storage/database.ts`): clearing never inserts. It deletes the row
when it has no messages — checked against the `messages` table as well as
`message_count`, so a drifted counter cannot cost a conversation — then sets
the column NULL on whatever remains. `getLatestConversation` restores only
`message_count > 0 OR` a non-empty override; an empty string reads as none, as
in `parseThreadRouting`. A malformed non-empty override still restores, hydrates
`unreadable` (refused, honestly), and Return to default then removes the row, so
garbage cannot persist unseen. Legacy empty rows already on devices are skipped,
not purged. Held by `lib/storage/__tests__/conversation-row-lifecycle.test.ts`,
against real SQLite (`node:sqlite`) through the production boot and migrations;
10 of its 24 cases fail on the old SQL.

**The race the cleanup introduced, and its fix.** The first send was
`createConversation` → `saveMessage` → `touchConversation`: separate awaits, no
transaction, and no foreign key on `messages.conversation_id`. A Return to
default landing after the create deleted the still-empty row, the message was
inserted orphaned, the count update matched nothing — and every later message in
that chat was orphaned too, since only the first send creates the row. The first
send now goes through `saveFirstMessage`: ensure the row, insert the message,
ensure the row AGAIN, count. The clear's delete is one statement conditioned on
no messages existing, so once the message is in, no clear can remove the row,
and the second ensure restores one a clear removed earlier — Default wins (the
override is NULL), the send survives, in every order. No transaction:
expo-sqlite's `withTransactionAsync` absorbs a concurrent statement instead of
excluding it. Held by deterministic interleavings in the same suite (the clear
is run to completion at the exact statement the send is paused before), which
fail when the second ensure is removed.

**Residual, not fixed:** a draft is orphaned if the user opens New Chat and then
sends a message elsewhere — it is meaningful state that History does not list and
restore reaches only while it is the newest. The only cleanup point (leaving a
zero-message draft) would delete a model choice the user made deliberately, which
is a product decision rather than a lifecycle bug. Separate follow-up.

## Physical testing of build 1206 — 2026-12-02

Build 1206 (`integration-sdk58`, `7fd4afd` (pre-rewrite `b200163`), SDK 58 + assistant overlay), user-reported. Fixed on
`integration-sdk58` after `7fd4afd` (pre-rewrite `b200163`); not yet on a device (the next APK is expected to be 1207).

### 83. Lock-screen Open chat dropped the answer's producer record
**Status:** **Fixed** (automated tests; device retest pending).

Open chat from the lock-screen surface opened the right conversation, but the answer carried no
generation details line. The overlay's Open chat writes the orchestrator's `generation` AND
`producer` (`lib/store/assist-session.ts`). The lock-screen record (`LockedTurnRecord`,
`lib/lockscreen/continuation.ts`) kept only `generation`, and only on some paths:
- `producer` (the `MessageProducer` that `processDeterministic`/`processMessage` return) was never
  carried, so a deterministic lock-screen answer (world time, a timer) had nothing for
  `GenerationMetadataLine` to draw, and a model answer lost its router/producer rows;
- a confirmed proposal lost the proposal's record (the confirm path called `toolOutcome` with
  none), where the overlay keeps the proposal's `producer` and `generation`.

**Fix:** `lib/lockscreen/locked-turn.ts` carries the orchestrator's own `RunEvidence`
(`producer`, plus `generation` for a model-backed turn) on every path that records a turn, through
a confirm, and into `writeLockedTurn`. Nothing is regenerated, re-executed or invented: an absent
field stays absent. The lock screen still writes no replayable tool payload (`toolCall`); the
action receipt stays in `turnOrigin`, as before. Tests: `lib/lockscreen/__tests__/continuation.test.ts`
"Open chat keeps the run's own diagnostics" (four of them fail on the old code).

### 84. Widget links opened Expo Router's Unmatched Route screen
**Status:** **Fixed; navigation device-verified on 1207** (cold, warm and backgrounded launches;
voice pre-fills without sending; header and chat bar open the most recent conversation).
Per-request delivery (repeated requests, no duplicate) is **not yet device-verified**.
**Pre-existing, not an SDK 58 regression** (established from the code; not reproduced on an SDK 55 build).

`vesta:///chat?voice_text=What%20time%20is%20it?` (widget mic → recognizer) showed Unmatched
Route. Go back revealed the chat with the prompt pre-filled; Sitemap closed the app.

**Root cause.** Expo Router treats `vesta://chat` as the path `/chat`. There is no `chat` route
(the chat screen is `/`, `app/index.tsx`), and no `app/+native-intent.tsx` rewrite. That is true in
every lineage: `main`, `dc415af`, `1f33754` (SDK 55, expo-router 55.0.x) and `7fd4afd` (SDK 58).
The senders have built `vesta://chat?…` since the open-source launch (`85afa29`). The pre-fill
itself worked, because `app/index.tsx` reads the URL from React Native `Linking` independently of
the router. So the widget header and chat bar (`vesta://chat?focus=true`) are affected the same
way. Why it was not reported before SDK 58 is not established.

Two smaller defects in the same handler:
- **Duplicate delivery.** The launch URL was guarded by "same as the last handled URL", and the
  effects re-ran on `modelLoaded`. After a warm link, a re-read of `getInitialURL()` delivered
  the launch prompt again, and a repeated identical warm request was dropped.
- **Targeting.** The prompt went into whatever conversation was on screen, including one routed
  to another model or a ChatGPT-plan profile.

**Fix.**
- `app/+native-intent.tsx` (Expo Router's system-path hook) rewrites the chat link to `/`, with
  no query.
- `lib/navigation/widget-link.ts` parses the payload (decoding, 1,000-character cap, first value
  wins, malformed encoding refused).
- Delivery is deduplicated **per request, not per process** (corrected after `5814b69`, before
  1207 was built). React Native's `getInitialURL()` reads the current activity's intent live,
  and `MainActivity.onNewIntent` never replaces it. So a re-read (remount, or the system
  recreating the activity with its original intent) repeats a delivered request. A *new* widget
  request can also arrive through `getInitialURL()`, when MainActivity was destroyed while the JS
  process lived and the request created it afresh. `5814b69`'s once-per-process launch slot
  would have dropped that one.
  - `VestaVoiceActivity` stamps each widget voice link with a one-time `req` id (a UUID).
  - A request is delivered once per id, by either path, however often it is read. The same words
    spoken twice are two ids, and both are delivered.
  - An id-less link (a third-party caller, `adb`, the widget's static focus link): every `url`
    event is delivered, and an identical launch URL is read once per process.
- A voice prompt goes into a fresh default-routed conversation unless the visible one is an
  empty default draft.
- It is still only pre-filled, never sent. Prefill replaces the composer text, so nothing is
  appended twice.
- Tests: `lib/navigation/__tests__/widget-link.test.ts`.

### 85. Quick Chat has no entry point
**Status:** Open (recorded, not changed).

`VestaQuickChatActivity` (floating input over the home screen) is declared in the manifest
(`plugins/with-system-actions.js`, not exported), but nothing launches it. The widget layout's
comment says the chat bar "opens quick chat". `VestaWidgetProvider` has sent the chat bar to
MainActivity (`vesta://chat?focus=true`) since `85afa29`. There are no launcher shortcuts, so
long-pressing the icon shows none.

Because it is not exported, the shell cannot start it on a release build either. Whether to wire
the widget chat bar to it is a product decision; it was not wired as a side effect.

### 86. The MCP screen recommended `adb reverse`
**Status:** **Fixed** (instruction text only).

The server runs on the phone (loopback by default) and the client on a computer, so USB access
needs `adb forward tcp:8420 tcp:8420`. `adb reverse` maps the other way, and the server stays
unreachable. `app/mcp.tsx` now says `adb forward`; test `app/__tests__/mcp-adb-direction.test.ts`.

The dialog is still Claude-specific. The client-neutral redesign is ROADMAP → "MCP server
redesign".

### 87. Assistant answers were cut at a fixed 320 tokens, with nothing saying so
**Status:** **Fixed; device-verified on 1207** (5/6 output-limit checks). The settings, the custom
4,096 preference and the "Cut off" notice worked. On Qwen3 4B NPU (context 4,096), one answer
stopped at 128 generated tokens with the notice, and another ran to 388 generated tokens, both
with 1,746-token prompts. The old 320 ceiling no longer applies universally. The failed check is
the full diagnostic export, which has no per-generation requested/effective limit (#88).

Build 1206: an assistant answer about Florida ended mid-answer. The run: Qwen3 4B Instruct 2507
on GenieX/QAIRT NPU, context 4,096, prompt 1,743, 320 generated, stop reason `length`.

**Origin, exactly.**
- `ASSIST_MAX_TOKENS = 320` in `lib/orchestrator/orchestrator.ts` was applied to every
  assistant-surface first pass (overlay and lock screen).
- It went through `llm-engine.generate({ maxTokens })` and the QAIRT backend's `npuGenerate`, to
  `GenerationConfig.maxTokens` in `VestaNpuModule.kt`.
- That bridge also defaults to 320 when nothing is sent, but the orchestrator always sent it.
- The context had room: 1,743 + 320 of 4,096.

**Fix.**
- The limit is a setting, `assist_max_output_tokens`: default 320, presets 128–2048, and a
  custom value from 16 to 131,072. The presets and the measured suggestion are conveniences, not
  a ceiling. The ceiling at run time is the loaded model's context.
- The lane that runs resolves it under the engine lock (`lib/llm/output-limit.ts`) against its
  own capacity minus this prompt:
  - **llama.rn:** n_ctx. The prompt is counted by the model's own tokenizer through its chat
    template, or estimated if that fails. Without this a larger limit would ctx_shift the
    prompt prefix out.
  - **GenieX/QAIRT:** the bundle's compiled `max_cl`, which can be smaller than the engine's
    context size. The prompt is estimated, because the bridge exposes no tokenizer.
  - **GenieX/llama.cpp:** the runtime's reported context. The prompt is estimated.
- A prompt that leaves under 16 tokens of room is not clamped further; the lane's own overflow
  handling decides.
- Each run records `outputLimit { requested, effective, clampedBy?, contextCapacity?,
  promptTokens?, promptTokensSource? }` on the run record and the message metadata. Diagnostics
  shows why effective differs from requested.
- The lanes are sent the effective value.
- A length stop shows "Cut off · reached the N-token output limit" on the chat bubble and the
  assistant card, whatever the metadata visibility.
- Thread chat keeps its fixed 4,096.

## Physical acceptance of build 1207 — 2026-12-02

The owner accepted the SDK 58 migration and assistant-overlay integration on build 1207
(`integration-sdk58`, `06a662f`), with qualifications: **19/26** checklist items passed and 7
are outstanding. The owner rated all seven nonblocking for the migration. The results and the
outstanding list are in `docs/integration-sdk58-assistant-overlay.md` → "Owner acceptance". The
issues below came out of that testing. All are **Open**; none was changed during migration
finalization.

### 88. The full diagnostic export has no per-generation output limit
**Status:** Open.

The run record and message metadata carry `outputLimit` (requested, effective, clamp reason,
capacity, prompt count; #87), and the message details show it. The full diagnostic export
(`lib/diagnostics/`) does not include it for individual generations, so an export cannot show
why a run stopped where it did. Example: the 1207 export shows a 128-token stop without the
requested or effective limit. Add the requested and effective limits (and the clamp reason when
there is one) per generation, and leave a field absent when it is unknown.

### 89. A general_chat tool call rendered only "Done!"
**Status:** Open (from the 1207 export; not investigated).

A question about polar bear history produced a `general_chat` tool call. The rendered answer was
only "Done!", with no answer to the question. A chat-only tool call should not end the turn on
a generic action receipt. Investigate the classification, dispatch and post path in
`docs/structured-output.md`.

### 90. Fallback diagnostics: "primary succeeded" and "no final model produced an answer"
**Status:** Open (seen again on 1207; first noted on the SDK 58 line).

One fallback diagnostic reports primary success and also says that no final model produced an
answer. At most one of those can describe the turn. Diagnostics record facts; they must not hold
two contradictory ones.

### 91. Qualcomm Hub discovery finds no model for SM8850 despite a working Samsung-targeted one
**Status:** Open. Known catalog compatibility issue, not an NPU execution failure.

**History (owner, recorded 2026-12-08):**
- Hub originally used the target `qualcomm-snapdragon-8-elite-gen5`, which covered generic
  SM8850.
- About a month after LODNARB's Hub browser shipped, Qualcomm replaced it with
  `qualcomm-snapdragon-8-elite-gen5-for-galaxy`. The compatibility filter then excluded every
  model.
- The Galaxy bundle (SM8850-AD) ran on the owner's OnePlus 15 / SM8850 through local import plus
  the explicit "Try anyway" override (2026-10-03, commit `bcffd07`):
  - 1802 prompt tokens;
  - TTFT 1.87 s;
  - prefill 965 tok/s;
  - decode 10.7 tok/s.

  The owner saw no quality or performance difference from the generic build.

**Current state (checked 2026-12-08):**
- `huggingface.co/qualcomm/Qwen3-4B-Instruct-2507` holds README and metadata only.
- Its assets live on `qaihub-public-assets` S3, with Galaxy targets only for Gen 5. The S3 URLs
  have not been checked as reachable from the device.
- The AI Hub page lists "Snapdragon 8 Elite Gen 5 For Galaxy Mobile" and no generic Gen 5.

G03's regression tests use these exact identifiers. See
`docs/investigations/2026-12-08-accelerated-inference-and-performance.md` §5.

On an SM8850 device, discovery reports **0 compatible and 21 excluded** models. A
Samsung-Galaxy-targeted SM8850 artifact has nonetheless been demonstrated running on the same
device. Audit:
- the catalog's target matching;
- the chipset alias table (`lib/models/chipset-identity.ts`);
- runtime admission.

A Samsung-specific SM8850 target should be a compatibility **candidate** for SM8850. Genuine
safeguards must stay: a wrong-SoC artifact is still refused, the runtime load still decides, and
a candidate is not a verified compatibility claim.

### 92. Settings footer shows a hardcoded "v0.1.0 — Fase 5 (Reliability & Release)"
**Status:** Fixed in source on `rebrand-lodnarb` (G01): the About card shows
`PLATFORM.productName`, the app version from `lib/build/app-version.ts` and the publisher. Device
re-test outstanding (first LODNARB APK).

`app/settings.tsx` hardcodes the footer. It is neither the version nor the build. Replace it with
the embedded build/version provenance (`lib/build/`), or remove it. Do not use development-phase
labels.

### 93. Windows: the build-number concurrency test intermittently fails with EPERM
**Status:** Open (investigation retained).

`plugins/__tests__/build-number.test.ts` → "never issues one number twice across processes and
worktrees" fails intermittently on Windows. Windows returns `EPERM` on the temp lock file. Seen
twice in about five runs around build 1207. The real counter and ledger were never affected.
Determine whether `plugins/build-number.js`'s O_EXCL lock can hit the same `EPERM` under real
concurrent Gradle runs (antivirus or indexer holding a just-deleted file, for example), or
whether only the test harness can.

## Development index consolidation — 2026-12-02

Recorded while building `DEVELOPMENT_INDEX.md` from findings that were in `AGENT_HANDOFF.md`
but had no backlog entry. Nothing was investigated or changed.

### 94. ChatGPT-plan timing fields are blank in the UI but present in the export
**Status:** Open (noted on the SDK 58 line; not investigated).

For a ChatGPT-plan turn, the message details show no timing values, while the full diagnostic
export carries them. One of the two surfaces is reading the wrong field or dropping it. Absent
must mean "not recorded", so a value that exists must not be shown as blank. Related: on the
same line, a KV reuse of 1,764 of 1,751 tokens was reported, which is another instance of #17.

## LODNARB rebrand (G01) — 2026-12-02

Recorded during the source migration and deliberately not changed by it.

### 95. Community and security contacts still point at the upstream author
**Status:** Fixed on `rebrand-lodnarb` (2026-12-06, owner decision: the maintainer is lodlock).
`SECURITY.md` now uses GitHub private vulnerability reporting on `lodlock/vesta`,
`CODE_OF_CONDUCT.md` names lodlock, and the issue template links `lodlock/vesta` Discussions. The
rebrand guard allowlists the `github.com/lodlock/vesta/` URL until the planned rename to
`lodlock/lodnarb`. Original report:

`SECURITY.md` and `CODE_OF_CONDUCT.md` send vulnerability and conduct reports to the upstream
author's address, and `.github/ISSUE_TEMPLATE/config.yml` links questions to the upstream
repository's Discussions. For LODNARB these should reach the fork's owner (for example a
`postcog.com` address and this repository's own Discussions once `lodlock/lodnarb` exists). The
rebrand did not invent a contact; the owner supplies it. The rebrand guard test allowlists the
Discussions link until then.

### 96. Fresh worktrees lack the fetched Needle engine
**Status:** Open (tooling note, not a regression).

A new worktree has no `apps/mobile/native/needle/android-arm64/libneedle.a` (fetched, not
committed), so a `full` prebuild warns and the Needle JNI library would be skipped for that ABI.
Run `python scripts/needle/fetch-needle-android.py` (or `node scripts/setup-android.js --profile
full`) in the worktree before building a `full` APK. Worth a hard check in `build-release.ps1`
for the `full` profile so an APK cannot ship without the engine unnoticed.

### 97. Signing configuration errors consumed build numbers
**Status:** Fixed on `rebrand-lodnarb` (2026-12-05).

Two official build attempts from `.worktrees/ln` at `deb4d70` (pre-rewrite `13fd9a9`) were allocated **1208**
(15:24:43Z) and **1209** (15:30:22Z) by the shared allocator and produced no APK. The owner
reports that the user-level `gradle.properties` gave `LODNARB_OFFICIAL_STORE_FILE` as a quoted Windows path
with backslashes. Java properties parsing keeps the quotation marks and consumes the
backslashes, so the path was not absolute. The signing check ran in `taskGraph.whenReady`,
after the configuration-time allocation, and with `-PromptForCredentials` the passwords
had already been asked for. Now `build-release.ps1` runs `plugins/signing-preflight.js` before any
prompt or prebuild, and `lodnarb-signing.gradle` refuses at configuration time, before the
allocation block. Both name the quoting/backslash mistake. The numbers stay consumed (gaps
are fine).

### 98. Post-build signer check could not read build-tools 37 apksigner output
**Status:** Fixed on `rebrand-lodnarb` (2026-12-05). Regression in the verifier, not the APK.

Build **1210** (official, `full`, commit `e3ccf9a` (pre-rewrite `caf92cb`)) compiled, was signed correctly and passed
the profile check, but `build-release.ps1` stopped with
`SIGNING: apksigner reported no signer certificate`. `plugins/release-signing.js` read only
`Signer #N certificate SHA-256 digest:` lines. That is what build-tools 36.1.0 and earlier
print; 37.0.0, the newest installed and therefore the one selected, names signers per
signature scheme (`V2 Signer: certificate SHA-256 digest:`). Zero digests matched, and the
check failed closed. The owner's independent `apksigner` 37.0.0 run showed one v2 signer
`CN=LODNARB, O=PostCog` with the pinned certificate.

Fix: `parseApksignerOutput` reads both formats (`Signer #N`; `V1`/`V2`/`V3.0`/`V3.1`/
`V3.2 Hybrid …` `Signer[ #N]`), attributes every certificate/key line to its label and refuses
an unknown label rather than skipping it. Apksigner now runs with `--verbose`, and the check
requires `Verifies`, `Number of signers: 1`, at most one signer per scheme, a single
distinct certificate across schemes, and a well-formed certificate digest for every signer.
Public-key digests and a source-stamp certificate are kept apart from the signer certificate.
The pin, the comparison rules and every mode's refusals are unchanged. Real 37.0.0 and 36.1.0
output of build 1210 are test fixtures (`plugins/__tests__/fixtures/apksigner/`), and the
build-script test's stand-in apksigner now emits the 37.0.0 format.

The corrected verifier passed on the existing build-1210 APK (not rebuilt or re-signed), and
the APK is archived with its R8 mapping in `recovery/lodnarb-1210-official/` (main checkout,
untracked). No build number was consumed by the fix.

## Physical testing of build 1210 — 2026-12-05

The owner's first physical round on the official LODNARB APK 1210 (`e3ccf9a` (pre-rewrite `caf92cb`), fresh install
beside Vesta). G01 is **not accepted**. Fixes below are in source on `rebrand-lodnarb`, not in
an APK; every device check is outstanding until the next official build.

### 99. Router artifacts pushed with adb read as missing
**Status:** On 1212 (round 2) both engines load the pushed artifacts (Spike 25/25 each).
The existing `needle/` and `functiongemma/` directories are still shell-owned, though now
readable, so the app's own creation of them is **not physically verified**.
**Class:** documentation regression from the rebrand plus a latent code gap (Vesta's code did
the same).

Both artifacts were pushed to `files/needle/needle3.cact` and
`files/functiongemma/vesta-router-0.1.0-exp.1.litertlm` with matching SHA-256; `:router`
bound, and both engines reported missing artifacts, also after a force-stop. `files/` is owned
by the app (`u0_a917`), but `needle/` and `functiongemma/` are owned by `shell`, group
`ext_data_rw`, mode `drwxrws---`. They were created by `adb shell mkdir -p`, which
`docs/router-device-testing.md` §3 told the owner to run (written in `7c48277` for the
rebrand). On Android 11+ the app's uid is neither that owner nor in that group, so it cannot
list or traverse those directories: `File.exists()` on the Needle file is false, and
`listFiles()` on the FunctionGemma directory returns null. The module reported both as
"missing". The files' own `0666` mode is irrelevant when the directory cannot be traversed.
Process identity and path resolution are not involved: the main process resolves the path
with `getExternalFilesDir(null)` (the same `/storage/emulated/0/Android/data/com.postcog.lodnarb/files`),
`:router` is the same uid, and the rebrand changed only the package segment. Neither Vesta
nor LODNARB ever created these directories; on Vesta they evidently already existed with app
ownership.

**Probable, not yet proven on the device**: the app uid's supplementary groups were not
observed. The new evidence rows below settle it on the next APK.

Fix:
- `LodnarbRouterModule` creates `files/needle/` and `files/functiongemma/` itself
  (module `initialize()`, every `status()`, every development load). It only creates and
  never chmods, renames or deletes an existing entry.
- `status()` reports `developmentArtifacts`, raw `Os.stat`/`Os.access` evidence (errno,
  owner uid, mode, readable/searchable, app uid) for both locations.
  `lib/router-spike/artifact-access.ts` classifies it as `present` / `missing` /
  `inaccessible` / `ambiguous` / `unknown`. The router developer screen shows one row per
  engine, with the owner and mode when access fails.
- A development load whose directory exists but cannot be opened is refused with the new
  `ERR_ARTIFACT_INACCESSIBLE` and the reason, never `ERR_MODEL_MISSING`.
- `docs/router-device-testing.md` §3 drops `adb shell mkdir`. It adds a provisioning
  procedure (open the developer screen first, check ownership, push) and a recovery
  procedure for the existing directories: rename them aside, let the app create its own, and
  `mv` the files in (same filesystem, so the bytes are unchanged; re-check the hashes).
  Nothing is deleted. `scripts/needle/fetch-needle-android.py --print-adb` no longer prints
  the `mkdir`.
- The Diagnostics GenieX GGUF import has the same trap with `files/geniex-spike/`. The screen
  now creates that directory and says "exists but cannot be opened" rather than "nothing
  there".

No storage permission was broadened, nothing needs root, and production artifact
verification (`RouterArtifactGuard`, internal `files/router/…` only) is unchanged.
Tests: `lib/router-spike/__tests__/artifact-access.test.ts` (8, including the exact 1210
device state); `spikeDirectoryNote` in `geniex-gguf-import.test.ts`. The Kotlin change is
compiled only by the next APK build: Gradle was not run.

### 100. "Set LODNARB as assistant" did nothing
**Status:** Fixed; the button now opens Android's settings on 1212 (round 2). Its
label/action contract and the missing instructions are #108. **Class:** pre-existing
defect (byte-identical in Vesta), latent there because Vesta already held the role.

`SystemActionsModule.requestAssistantRole()` started
`RoleManager.createRequestRoleIntent(ROLE_ASSISTANT)`. The platform declares the assistant
role not requestable, so that activity finishes at once and shows nothing. The module still
resolved `"requested"`, and Settings cleared its note for that outcome. Vesta's button said
"already the assistant" only because it took the `"held"` branch.

Fix: no role request. The button opens the system chooser
(`ACTION_VOICE_INPUT_SETTINGS`, else `ACTION_MANAGE_DEFAULT_APPS_SETTINGS`; an unexported
OEM screen counts as absent), says "Choose LODNARB as the digital assistant app, then come
back", and re-checks `isRoleHeld` when LODNARB returns to the foreground: "LODNARB is now your
digital assistant", or "LODNARB wasn't selected. Your assistant setting is unchanged." That
second message covers cancelling, choosing another app and choosing None, which are
indistinguishable from here. Every outcome produces a visible note. Nothing changes the
role. Tests: `app/__tests__/settings-assistant-role.test.tsx` (9).

### 101. Cold start showed the splash briefly, then a blank spinner for about five seconds
**Status:** Fixed; confirmed on 1212 (round 2, 2026-12-06). **Class:** pre-existing
(the baseline had the same bare `ActivityIndicator`); noticeable now that a real logo exists.

expo-splash-screen hides the native splash on React's first frame, while `RootLayout` waits
for `init()`, which on an ordinary launch awaits the boot model load (`ensureModelLoaded`).
That is the multi-second part, and the screen during it was a spinner on cream. Now
`components/StartupSplash.tsx` continues the native splash exactly: the same image, 240 dp
width and background, centred, with a small indicator below. It is shown only while init
really runs, with no added delay. A test keeps its constants equal to the `app.json` splash
entry. Whether the boot model load should block the first chat frame at all is a separate
question, not changed here.

### 102. A fresh install shows "Italiano" in Settings while the app is in English
**Status:** Fixed on `rebrand-lodnarb` (2026-12-06, owner decision: English by default while no
other localization exists). **Class:** pre-existing since the upstream MVP (`cda06d8`), not a
rebrand regression.

`DEFAULT_LANGUAGE` (`lib/orchestrator/types.ts`) is `en`, and `languageFromConfig` is the one
rule used by the chat store and the session warmer, so the warmed prefix matches the first
turn. A stored choice always wins: an install that already saved Italiano keeps it. Device-locale
detection was not added. Original report:

`chat-store` defaults `language` to `"it"`, and nothing derives it from the device locale. The
setting does not translate the UI, which is English-only text. It selects the assistant's
language: the prompt and reply language, confirmations, and status strings such as
"Interruzione…". So a fresh install is set to answer in Italian while every label is
English. Proposed fix (needs a decision because it changes the default prompt language):
default from the device locale (Italian → `it`, anything else → `en`) when no value is
stored, and label the row as the assistant's language. Not changed during G01.

### 103. Fresh install offers only llama.cpp CPU; the GenieX compute settings are absent
**Status:** Root cause established; not a regression. Planned as **G22**. One provisioning
trap fixed (see #99).

A newly downloaded Qwen3 4B Instruct 2507 GGUF offered only llama.cpp CPU, and Settings had no
GenieX compute section, although Diagnostics reports the GenieX runtime and bridge and QAIRT
2.45. Findings:

- **The APK carries every backend.** 1210's `lib/arm64-v8a` has `libgeniex*.so`,
  `libgeniex_plugin_llama_cpp.so`, `libgeniex_plugin_qairt.so`, `libggml-cpu.so`,
  `libggml-opencl.so`, `libggml-hexagon.so` with `libggml-htp-v73/75/79/81.so`, the QNN HTP
  V79/V81 libraries and llama.rn's variants.
- **Nothing was removed or hidden by the rebrand.** `GenieXComputeSelector` is unchanged
  since thread routing (`3ee2379` (pre-rewrite `29f14d9`), build 1094). It renders only for a model whose row is
  `backend: geniex_llama_cpp`, `artifact: gguf`, with a GenieX `runtimeModelName`; Settings
  mounts it for the primary model, Models for each row. The rebrand diff in the GenieX files
  is renames only, and the native event and module names match.
- **Why it is absent.** An ordinary GGUF download registers a `llama_cpp` row (llama.rn CPU).
  The only way to create a `geniex_llama_cpp` row, in Vesta and in LODNARB alike, is
  Diagnostics → *GenieX llama.cpp lane (SPIKE)* → Import GGUF: a developer harness that
  imports one `adb`-pushed, Q4_0-named GGUF from `files/geniex-spike/` through the GenieX
  model manager (LOCALFS). Vesta's `Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0.gguf` row came
  from there, and the GPU/HTP/hybrid selection and per-thread GPU on build 1094 all sit on
  that row. A fresh install has no such row, so there is no selector and only one execution
  candidate.
- **Evidence does not hide lanes.** `compute-unknown` (no success on this device yet) is
  relaxed to EXPERIMENTAL by the fallback profile, thread routing and the candidate chain. Only
  the advisory execution plan lists it as excluded with that reason. The selector needs no
  evidence. Selection persistence (`geniex_compute_unit:<modelId>`) and its delivery to the
  native load (`llm-engine` hydrates it, `geniex-llamacpp-backend` passes it to `npuLoad`) are
  unchanged and covered by `settings-geniex-compute.test.tsx` and the backend suites.

**Restoring the previous capability on 1211 or later:** open Diagnostics once, which
creates `files/geniex-spike/` as the app (build 1210 cannot; see #105), and check that the
section shows no "Do not push" note. Then `adb push` the HiFi Q4_0 GGUF there, without
`mkdir`, and use *Import GGUF*. Activate it from Models; the per-model compute selector then
appears in Models and in Settings for the primary.

The user-facing lane is G22: discovery, download or import without `adb`, a choice between
ordinary and GenieX llama.cpp for compatible artifacts, and a compatibility check from GGUF
metadata instead of the filename.

### 104. Ordinary model acquisition reaches CPU execution only
**Status:** Established by audit (2026-12-05). Inherited from Vesta, not a rebrand regression:
`catalog.ts` and `npu-catalog.ts` differ from the baseline `0a31b6f` only in comment wording.
Planned under **G22** (scope extended) and G03.

The owner reports that the whole built-in downloadable catalog appears CPU-only. Audit of
every entry:

| Catalog entry | Artifact | Registered backend | Execution today | Alternative runtime selectable |
|---|---|---|---|---|
| Qwen3 1.7B (`unsloth/Qwen3-1.7B-GGUF`) | GGUF Q4_K_M | `llama_cpp` (llama.rn) | CPU only | No, before or after download |
| Qwen3 4B Instruct 2507 (`unsloth/Qwen3-4B-Instruct-2507-GGUF`) | GGUF Q4_K_M | `llama_cpp` | CPU only | No |
| Qwen3 8B (`Qwen/Qwen3-8B-GGUF`) | GGUF Q4_K_M | `llama_cpp` | CPU only | No |
| Nomic Embed v1.5 | GGUF Q4_K_M | `llama_cpp`, embedding context | CPU (by design: embeddings stay on llama.cpp) | Not applicable |
| Qwen3 4B Instruct 2507, NPU (`qualcomm/Qwen3-4B-Instruct-2507`, pull `ai-hub-models/…`) | QAIRT context bundle w4a16 | `qualcomm_npu` | HTP only, SM8850 only (no CPU fallback by design) | Not applicable |

- **The llama.rn lane is CPU by construction.** Every load passes `gpuLayers: 0`
  (`llm-engine` default, `llamacpp-backend`, `fallback-ports`, `thread-target`), and the
  lane labels itself `cpu`. llama.rn's `…_hexagon_opencl` variants are in the APK and
  unused. This is the same as in Vesta.
- **GenieX llama.cpp is not reachable through ordinary acquisition.** No catalog entry and no
  download path registers a `geniex_llama_cpp` row. Only the Diagnostics developer import
  does (#103). There is no "run this GGUF with GenieX" choice before or after download, so
  GenieX CPU, GPU (OpenCL), HTP and hybrid, which build 1094 exercised, are inaccessible to a
  new user.
- **Even if they were routed to GenieX, the catalog's quants limit the lanes.** All GGUF entries
  are Q4_K_M. The Hexagon backend has no K-quant kernels, so HTP and hybrid would not run the
  matmuls on the DSP. GPU and GenieX CPU are plausible, but no device has run them with these
  files. A Q4_0 (or other Hexagon-supported) variant would be needed for HTP.
- **QAIRT is the only accelerated entry.** It is offered only when the NPU runtime is
  available and the chipset matches SM8850. Its installation goes through Qualcomm Hub
  discovery, which on the owner's SM8850 device has shown 0 compatible models (#91, G03).
  Whether its card appears and installs on 1210 has not been reported.

Conclusion: yes. On a fresh install, ordinary acquisition delivers CPU execution for every
GGUF entry, and acceleration depends on one chipset-specific QAIRT entry and Hub discovery.
The previously implemented GenieX acceleration is effectively inaccessible to new users. That
is an inherited product gap, not something the rebrand removed. Compatibility safeguards and
compute attestation are unaffected and must stay so: lanes are declared per artifact, a
wrong-SoC bundle is refused, and labels come from what ran.

### 105. Diagnostics never created `files/geniex-spike/`
**Status:** Fixed; confirmed on 1212 (round 2, 2026-12-06): the directory is app-owned
(`u0_a917`). **Class:** defect in
our own #99 fix (`84af404`), never shipped.

The owner opened Diagnostics on 1210 several times and the directory never appeared. 1210
predates `84af404`, so it had no creation code at all. But the `84af404` code would not have
worked either: it called `expo-file-system`'s legacy `makeDirectoryAsync`, whose permission
check (`FilePermissionService.getExternalPathPermissions`) asks `File.canWrite()` of the path
being created. Outside the app's internal `files`/`cache` directories that is false for any path
that does not exist yet, so the call threw "isn't writable" before `mkdirs()`, and the error
was swallowed. The screen still told the user to push to the missing directory, so `adb push`
would have created it as shell: the #99 fault again.

Now the NPU module's `ensureImportDir` (accepts only `geniex-spike`) creates it natively as
the app and reports `created`, `present`, `inaccessible`, `not-directory`, `failed` or
`unavailable`; it never removes or re-permissions an existing entry. Diagnostics shows a
"Do not push" note under the push path unless the state is `created` or `present`
(`spikeDirectoryReadiness`). The router module already created its own directories natively
(#99), so it does not share this fault. Kotlin compile: see the G01 non-APK validation in
`AGENT_HANDOFF.md`.

### 106. A build-number test consumed real build number 1211
**Status:** Fixed 2026-12-06 (test fixtures only; the allocator is unchanged). **Class:**
test-isolation defect, exposed by the agent's environment. 1211 is simply a gap, like any
number that produced no APK; nothing restores, reuses or approves it, and the shared state was
not edited.

During the official-release preflight, `plugins/__tests__` was run with the project-contained
build environment (`.worktrees/ln/.build-env/env.sh`). That environment points `TEMP`/`TMP` at
`.worktrees/ln/.build-env/tmp`, which is inside a real git worktree. `build-number.test.ts`
builds its fixture source trees under `os.tmpdir()` (`lodnarb-build-number-*`), expecting a
directory outside any repository. Inside the worktree, `locateSharedState` found the real
repository and allocated from the shared state `.git/vesta-build-numbers/`. The ledger entry
(`2026-12-06T16:52:17.036Z`) reads: `n` 1211, checkout
`.worktrees/ln/.build-env/tmp/lodnarb-build-number-YKHuxd/apps/mobile`, `tasks` null, after
shared 1210. Two tests in that suite also failed, among them "allocates in standalone mode
inside the source tree" ("…\.worktrees\ln\.git exists"). The other 430 plugin tests passed.
No APK was produced and no lock was left behind.

Fix (`plugins/__tests__/build-number.test.ts`): the three fixtures that deliberately have no
`.git` of their own ("refuses to allocate without git", "allocates in standalone mode", "reads
without git") now pass the allocator a fenced filesystem (`fenced()`, via the module's existing
injectable `io`). Every path outside the fixture reads as missing and every write outside it is
refused, so discovery cannot reach a repository above the fixture wherever `os.tmpdir()` is.
The other fixtures already carry their own `.git`, where discovery stops. As a second line of
defence the suite snapshots the real repository's shared counter, ledger and lock before it
runs and fails if any byte differs afterwards. Fixtures stay under `os.tmpdir()`; no external
directory is used. Verified with `TEMP` inside the worktree (the failing scenario): 101/101 in
the suite and 432/432 across `plugins/__tests__`, with the real counter and ledger
byte-identical.

### G01 branding corrections from the same round (not defects)

- The empty state now shows the approved transparent emblem (`lodnarb-dragon-master.png`,
  848×1087, tight alpha bounds) on the surface, 112 dp tall. Before, it was the padded
  1024-px icon art at 40 dp inside a 72 dp circle. The artwork is unchanged.
- About now uses the owner's text. The composer placeholder is "Message…" until
  assistant names are configurable, keeping platform, assistant and model identity separate.
- The empty-state tagline is now one of the owner's 59 approved backronyms (supplied
  2026-12-06), drawn from a persisted shuffle bag: no repeat until every line has been shown,
  and no repeat across a refill (`lib/backronyms.ts`). One line per empty conversation, as
  plain accessible text separate from the artwork.

## Physical acceptance of build 1212 (round 2) — 2026-12-06

The owner's second round, on official APK 1212 (`68fb50a` (pre-rewrite `0fec2e1`), `full`, archived in
`recovery/lodnarb-1212-official/`), installed fresh beside Vesta. G01 is **not yet accepted**:
three G01 defects (#107–#109) and two G01 refinements were found, and they are corrected in
source (below), not in an APK. The next official APK repeats only those items, plus anything
the correction could plausibly regress.

**Passed on 1212:**
- Official installation; Diagnostics identity (official PostCog signer, build provenance).
- Branding and text:
  - the startup dragon (#101 confirmed: no blank spinner);
  - the empty-state emblem and wordmark;
  - the backronym line;
  - the neutral main-composer placeholder;
  - the About text and the explicit language preference (#102 confirmed);
  - launcher circle and squircle masks, the themed icon, and splash cropping.
- Assistant:
  - unlocked invocation and Open chat;
  - cancellation.
- Router spike: Needle 25/25 and FunctionGemma 25/25, both overlap tests, and the reported
  reload checks.
- Directories: `files/geniex-spike/` was created by the app, owner `u0_a917` (#105 confirmed
  on the device).
- Widget cold and warm launches.
- Notifications: the small icons and the channel names.
- Timers, alarms and reminders.
- Deep links: LODNARB's and Vesta's links each open their own app.

**Evidence that is not a pass:**
- The existing `files/needle/` and `files/functiongemma/` are still **shell-owned**, though the
  app can now read them. The app's automatic creation of the router directories (#99) is
  therefore **not physically verified**: these directories predate it. A fresh install, or the
  §3 rename-aside procedure, is needed to observe it.
- **Accelerated GenieX inference is untested on 1212.** No eligible accelerated model is
  registered; see the G22 and G03 items below.

### 107. Settings footer omits the build number
**Status:** Fixed in source (2026-12-06); device check outstanding. **Class:** G01 defect
(incomplete: the footer was rewritten in G01 from app.json only).

The footer read `LODNARB 0.4.0 · PostCog`, with no build. It now shows the four-component
version from the same embedded build provenance Diagnostics reads
(`getBuildProvenance()` → `displayVersion`), for example `LODNARB 0.4.1.1213 · PostCog`. It
never uses a typed number. The owner's follow-up decision (same day) made the version itself
four-component: MAJOR.MINOR.PATCH.BUILD, with BUILD the allocated versionCode. The base stays
strict SemVer wherever SemVer is required. Gradle composes the manifest versionName from the
base and the one allocated number, so Settings, Diagnostics, Android App Info and the release
script's `output-metadata.json` check all show the same string (`docs/build-numbers.md` →
"The four-component version"). Tests: `plugins/__tests__/version-name.test.ts`, the
`build-features` and `build-release-script` suites, Diagnostics `build-provenance` and
`section-summaries`, and the footer test in `app/__tests__/settings-assistant-role.test.tsx`. The Groovy block was exercised with the Gradle 9.4.1 Groovy jar: it
composes `0.4.0.1213` and refuses `0.4`, `0.4.0.1212`, `0.04.0` and null. No Gradle build
was run.

### 108. Assistant setup: the button's label and action disagreed, and setup had no instructions
**Status:** Fixed in source (2026-12-06); device check outstanding. **Class:** G01 defect,
follow-up to #100.

- On this device the #100 button opens Android's *Digital assistant app* settings, not a role
  chooser. The owner had to tap the current assistant (Vesta), then pick LODNARB, and nothing
  said so.
- Once LODNARB held the role, the button read *Assistant settings*, but tapping it only
  reported "already your digital assistant" and opened nothing: the native method
  short-circuited on `held`.

Now status and action are separate:
- A status line reads "Status: LODNARB is / is not your digital assistant" (or "couldn't
  check"). It is re-read on mount and on **every** return to the foreground, so a change
  made in Android settings by any route is shown.
- The button always opens Android's assistant settings
  (`SystemActionsModule.openAssistantSettings`: `ACTION_VOICE_INPUT_SETTINGS`, else
  `ACTION_MANAGE_DEFAULT_APPS_SETTINGS`). It reads *Set LODNARB as assistant* or *Open
  assistant settings*.
- Fixed instructions describe the path, including OEM variants: tap "Digital assistant app",
  which shows the current one; choose LODNARB; confirm; come back. Alternatively Settings ›
  Apps › Default apps › Digital assistant app, or "Assistant & voice input"; or search
  Settings for "digital assistant".
- After the settings screen, a note compares the role before and after: now, still, no
  longer, or unchanged.

The role is never requested, forced or set by the app. Tests:
`app/__tests__/settings-assistant-role.test.tsx` (10).

### 109. The widget's chat bar and Quick Chat still said "Message LODNARB…"
**Status:** Fixed in source (2026-12-06); device check outstanding. **Class:** G01 defect
(the round-1 placeholder correction covered only the main composer).

`widget_hint` and the Quick Chat `EditText` hint are now `Message...`, the main composer's
placeholder. `lib/__tests__/neutral-placeholder.test.ts` holds all three to one string. The
widget redesign stays G09.

### G01 refinements from the same round (not defects)

- **Startup loading phrase:**
  - The app-controlled loading screen (`StartupSplash`) shows one backronym, drawn from the
    same persisted shuffle bag as the empty chat, so the chat then shows a different line.
  - The line appears when the draw resolves. The draw waits for the database that init is
    opening anyway, and if init finishes first the line simply never shows.
  - Nothing waits for it; the native splash is unchanged and the catalog is not duplicated.
  - Tests: `components/__tests__/StartupSplash.test.tsx`.
- **Default palette:** the inherited Vesta tan/terracotta tokens do not match the teal, navy
  and ivory dragon. A light and dark proposal, sampled from the approved artwork and
  contrast-checked, is in `docs/lodnarb-palette-proposal.md` **for owner review**; no colour
  has changed. G21 keeps runtime theming.

### Build number 1213 consumed by an agent Kotlin compile (allowed gap)

To compile the corrected Kotlin without an APK, the agent copied the two changed files into
the existing generated tree, whose copies were byte-identical to HEAD before. It then ran
`:app:compileDebugKotlin` there with the project-contained build environment. The compile
succeeded: no errors, only existing deprecation warnings.

That task is not on the allocator's closed read-only list (`READ_ONLY_TASKS`,
`NON_ARTIFACT_PATTERNS` in `plugins/build-number.js`), so by design it consumed **1213**:
- ledger `2026-12-07T00:36:38.709Z`;
- tasks `[":app:compileDebugKotlin"]`;
- commit `0303f99`;
- no APK.

That is the allocator working as specified: misclassifying toward "consume" costs only a gap.
The next official APK will be 1214 or later. Nothing was edited, restored or reused. The 1212
APK in the build directory and its archive are unchanged.

For a non-APK Kotlin compile, use `:app:testDebugUnitTest`, which compiles the same sources
and is classified as non-artifact. Whether `compile*Kotlin`/`compile*JavaWithJavac` should
join the read-only list is a G05 question; nothing was changed here.

### Recorded for other goals (not implemented in G01)

- **G08/G11, lock-screen capability permissions:**
  - Today a lock-screen time request falls under "general questions", which the owner allows
    with details hidden.
  - Wanted: independent lock-screen permissions for deterministic time/date and other
    individual capabilities, without relaxing access to general model answers or private data.
  - Feature request.
- **G22, accelerated models through ordinary acquisition:**
  - Every ordinarily downloadable model available to the owner registers for CPU execution.
    GenieX is present, but no eligible accelerated model is registered (#103, #104 confirmed
    on 1212).
  - Ordinary on-device acquisition and runtime selection belong to G22.
- **G03, Qualcomm Hub discovery:** Hub returned 21 models, all excluded by SM8850 filtering, so
  the current browser offers no compatible model. A further observation for #91.
- **G15/G22, on-device Hugging Face GGUF browser:** plan an acquisition workflow that ordinary
  users can run on the device, with no computer, ADB or developer import screen. Feature
  request.
- **G12, router in ordinary chat:**
  - Both router engines pass the standalone Spike tests, yet ordinary chat reported
    `ERR_SESSION_NOT_READY`. That is the designed fail-closed result while no production
    router session is prepared (`lib/router/route.ts`; the session gate since `39f187e`,
    `docs/expo-sdk58-migration.md`).
  - Standalone inference and the production session lifecycle are separate facts; the
    production lifecycle is G12's.
- **G02, token accounting:** a chat response reported "KV cache reuse: 1575 of 1528 tokens".
  This recurs #17 (reuse larger than the prompt it is measured against). Investigate the
  metric semantics in G02; do not clamp the display.

## Assistant alarm clarification and Open chat incident on build 1212 — 2026-12-06

On official APK 1212, the owner asked the assistant for an alarm at 7:01 PM. It asked "What
time should I set it for?" three times: after "701 p.m." and after "7 o'clock", whose
recognition the screenshot confirms. Open chat then showed "There's nothing from this request
to open in a chat yet." and did not open the app. The full export taken right afterwards
(`lodnarb-diagnostics-2026-12-06-1817.txt`, 284 lines) had no trace of any of this.

The investigation reproduced the loop with the real parser. Nothing was dispatched, and no
model or router ran. Full report with evidence, proposals and tests:
**`docs/investigations/2026-12-06-assistant-reliability-diagnostics-privacy.md`**. Not fixed:
awaiting owner review.

### 110. Assistant clarification follow-ups bypass the parser's answer reader
**Status:** FIXED in source (G23, 2026-12-06), physical retest outstanding. **Class:**
pre-existing defect. **Goal:** G23.

Fix: the store keeps the parser's structured `clarification` and passes it, with the raw reply,
to `processDeterministic(…, pending)`; `readScheduling` reads it with `answerClarification`
(and `unreadableAnswer` for an unreadable time). Concatenation remains only for world time,
which has no structured question. `DeterministicResult.input` is the completed request, which a
written conversation records. Tests: `lib/orchestrator/__tests__/deterministic-follow-up.test.ts`
(real parser), `lib/store/__tests__/assist-open-chat-transfer.test.ts`.

Original finding:

- `assist-store.handle` appends each spoken follow-up raw onto `clarifying`, which is the whole
  earlier utterance, and `processDeterministic` parses the result as a new request with
  `pending = null`.
- `answerClarification`, which thread chat uses, is never called, so the bare-clock `at`
  anchor is never supplied. "set an alarm" + "7 o'clock" stays `missing-time`.
- The parser's structured `clarification` is discarded by the store.
- Existing assist tests mock `processDeterministic`, so the real composition was never tested.

### 111. Compact dictated clock readings ("701 p.m.", "1230 a.m.", "1901") are unread
**Status:** FIXED in source (G23, 2026-12-06), physical retest outstanding. **Class:**
pre-existing defect. **Goal:** G23.

Fix: `scanClock` reads a compact 3–4 digit clock with a meridiem (hour 1–12) or, without one,
only with a strong anchor ("at", "alle", utterance start). A time-like token that cannot be read
("1375 pm", "19:01 pm", "19 p.m.") becomes the new `unreadable-time` clarification, which says
what was heard and is answered by `unreadableAnswer`; it is never silently dropped or
reinterpreted. An hour over 12 with a meridiem is no longer accepted (pre-existing impossible
hour). Grounding's temporal evidence widened with it; `ROUTER_ADMISSION_POLICY_VERSION` is 2
(D-A4), with the example manifest and `docs/router-model-contract.md` updated. Tests:
`lib/scheduling/__tests__/dictated-clock.test.ts`.

Original finding:

- `scanClock` skips any number over 23 and has no rule for a 3–4 digit compact reading, so
  the request becomes `missing-time`.
- The question is the same one asked when no time was given, so a parsing failure looks like
  ambiguity.
- Proposed: compact-clock reading (with am/pm, or anchored), plus a new `unreadable-time`
  clarification that says what was heard.
- Grounding's temporal evidence must widen with it, which needs a
  `ROUTER_ADMISSION_POLICY_VERSION` bump (D-A4).

### 112. "seven oh one PM" sets a 19:00 alarm labelled "oh one"
**Status:** FIXED in source (G23, 2026-12-06), physical retest outstanding. **Class:**
pre-existing defect, **wrong-value action**. **Goal:** G23.

Fix: after the hour, `oh`/`o` + one digit (word or numeral) is read as minutes 01–09. Explicit
regression: "seven oh one PM" → 19:01 with no "oh one" label
(`lib/scheduling/__tests__/dictated-clock.test.ts`).

Original finding:

- After the hour, `oh`/`o` + a digit is not read as minutes 01–09. The minutes default to 0
  and the rest becomes the label.
- Reproduced:
  - `seven oh one pm` → 19:00 "oh one";
  - `seven o one p.m.` → 19:00 "one p m";
  - `7 oh 1 pm` → 19:00 "oh 1".
- No question is asked.

### 113. Open chat cannot leave a clarify, failed, error, confirm or busy card
**Status:** FIXED in source (G23, 2026-12-06), physical retest outstanding. **Class:**
pre-existing design gap. **Goal:** G23.

Fix: Open chat always navigates; transfer is a separate decision per card
(`assist-store.openChat`):

- completed → its receipt, never re-run;
- handoff → re-owned, as before;
- clarify → request + question written, the question re-held for that conversation
  (`holdClarification`), so a typed answer completes it;
- confirm → the card's confirmation is invalidated and the proposal is written as a toolCall
  without a result, armed in the chat for a fresh confirmation (D-A2,
  `chat-store.armTransferredProposal`);
- failed → request, the failure as shown, and the attempted action's own failed receipt;
- unfinished/unwritable → a new empty chat with an explanation (`openAssistChat(null)`), the
  turn's own generation abandoned.

Refusals left: a stale tap, a card already leaving, and a native owner that is not this
invocation (fails closed on the card). Spoken "open chat" (D-A3,
`lib/assist/open-chat-command.ts`): a whole-utterance EN/IT command checked before any
deterministic layer; it adopts the live card and takes the button's path. Not covered: the
lock-screen surface (`lib/lockscreen/locked-turn.ts`) keeps its own continuation path. Tests:
`lib/store/__tests__/assist-open-chat-transfer.test.ts`, `lib/assist/__tests__/open-chat*.test.ts`,
updated `assist-action-history`, `assist-cancellation`, `assist-dismiss-race`.

Original finding:

- `openChat` refuses unless the session is complete or already persisted. It keeps the card
  with a notice and has no navigation fallback. Transfer eligibility and navigation are one
  check.
- Proposed matrix (report §2.2), with Open chat always navigating:
  - a clarification is written and re-held per conversation (`holdClarification`);
  - a failure is written truthfully;
  - an unfinished or unwritable turn opens a new empty chat with an explanation;
  - never a previous conversation, never a re-run.
- No spoken "open chat" command exists (D-A3).

### 114. Deterministic assistant turns leave no diagnostic record
**Status:** IMPLEMENTED in source (G24-M1, 2026-12-06), physical retest outstanding. **Class:**
pre-existing gap. **Goal:** G24 (M1).

Fix: the persisted local event log `lib/diagnostics/event-log.ts` (migration 20,
`diagnostic_events`), fed by `lib/assist/assist-events.ts` from the assistant store. It records
invocations (with the native owner token's presence), a content-free transcript shape, the
deterministic layer and scheduling parse (basis, status, reason, family, whether a pending
clarification was offered), clarification open/re-ask/answer/abandon, confirmation
proposed/approved/declined/expired, every dispatch (tool, attempted, success, error code,
source, action id), model routing, Open chat (trigger, card phase, row, result), the native
finish/transfer outcomes and how each interaction ended. Correlated by process id, invocation
and clarification chain. Exported as "assistant interactions (event log)"; Diagnostics → Event
log has on/off (default on), a 24-hour content opt-in, a reproduction marker and Clear. Tests:
`lib/diagnostics/__tests__/event-log.test.ts` (real SQLite: restart, retention, off-means-off,
content expiry, credential exclusion), `lib/store/__tests__/assist-event-log.test.ts`.

Original finding:

- `turn-trace` is written only by `processMessage`, which is not the path the assist surface
  takes.
- `assist-trace` is written only for model turns, and it is not exported.
- Every trace is process-local.
- No assistant, scheduling-parse, clarification, dispatch or Open chat event exists anywhere.
  Minimum instrumentation: report §3.

### 115. Screen-off/user-present broadcasts flood the provider-handoff trace
**Status:** FIXED in source (with G24-M1, 2026-12-06, owner-requested). **Class:** pre-existing
defect (diagnostic noise). **Goal:** G24.

Fix: a device broadcast is recorded only while a request is actually held for the device
(`awaiting_device`); with nothing held it decides nothing and records nothing
(`lib/frontier-handoff/service.ts`; test in `native-bridge.test.ts`).

Original finding:

- `installHandoffDeviceObservers` records every device broadcast as a `device_event` in the
  60-entry handoff trace, even with no handoff held.
- That is the "numerous screen-off events" in the export, and they evict real handoff entries.

### 116. The APK ships an unconfigured Firebase Messaging / Installations / datatransport stack
**Status:** Open; **decision D-P1 RESOLVED 2026-12-06** (strictly local notifications, remove the
push stack); fix pending as G25-M1. **Class:** privacy audit. **Goal:** G25 (M1).

D-P1: local notifications only, with no mechanism for anyone to push notifications to users, in
every profile and preset (an architectural guarantee, not a setting). Findings and the proposed
removal mechanism (replace `expo-notifications` with a LODNARB-owned local-notification module;
manifest, dependency and dex guards): `docs/investigations/2026-12-06-d-p1-local-notifications.md`.
Firebase types are compiled into expo-notifications itself (10 files), so a Gradle exclusion or
manifest-only removal is rejected.

Original finding:

- 1212's manifest and R8 mapping contain `FirebaseMessagingService`, `FirebaseInitProvider`,
  Firebase Installations and Google `datatransport` (the CCT backend with JobScheduler and
  AlarmManager upload scheduling).
- They come in through `expo-notifications`. No `google_app_id` resource is present, so
  FirebaseApp should not initialize.
- No crash reporter or analytics SDK is present.
- Unverified until the network tests in report §5.2 are run. LiteRT-LM and GenieX are not yet
  audited.
- Removal is owner decision D-P1.

### 117. Preserved APKs fail the four-component manifest-version check
**Status:** FIXED in source (2026-12-06, with D-V1); **verified against the archived official
1210 and 1212 APKs and their original `output-metadata.json`** (2026-12-06, read only; results
below). **Class:** G01 follow-up defect. **Goal:** G01 (tool in G05 if G01 is accepted first).

Fix (`plugins/build-features.js`): the rule is chosen by the APK's own embedded build number:
at or below `LAST_PRE_SCHEME_BUILD` = 1212, the versionName must equal the base exactly; above
it, MAJOR.MINOR.PATCH.BUILD as before. The output states the rule applied. `--output-file`
names the file Gradle wrote, for a renamed archive copy. `build-release.ps1` pins
`--version-rule four-component`, so a new build is never judged by the historical rule.
Requirements for new APKs are unchanged. Tests: `plugins/__tests__/build-features.test.ts`
("era-aware rule"). D-V1: base version 0.4.1 (`app.json`). See `docs/build-numbers.md`.

Archive verification (2026-12-06, `node plugins/build-features.js verify-apk full …` from
`rebrand-lodnarb` at `b7c6a99`; full log in
`docs/reports/2026-12-06-assistant-reliability-implementation.md` Part 3, §3.1):

| Case | 1210 (`e3ccf9a`) | 1212 (`68fb50a`) |
|---|---|---|
| Archived copy, `--output-metadata` + `--output-file app-release.apk`, rule by era | exit 0, "pre-scheme (build <= 1212), MAJOR.MINOR.PATCH", versionName `0.4.0` | exit 0, same |
| Gradle's own `app-release.apk` copy, no `--output-file` | exit 0 | exit 0 |
| `--version-rule four-component` (what `build-release.ps1` requires of a new build) | exit 1: expected `0.4.0.1210` | exit 1: expected `0.4.0.1212` |
| Archived name without `--output-file` | — | exit 1: metadata describes `app-release.apk` |
| Wrong build number / commit / metadata file / profile | — | exit 1 each |
| `release-signing.js verify-apk --mode official` | exit 0, pinned certificate | exit 0, pinned certificate |

Before and after: 48 archive files, SHA-256, size and modification time identical; the
recorded `SHA256SUMS` and `SHA256SUMS.original` both pass. Nothing was modified, moved or
rebuilt.

Original finding:

- `verify-apk full <1212> --version-code 1212 --commit 0fec2e1…` passes.
- Adding `--output-metadata` with the archived `output-metadata.json` fails:
  `Manifest versionName is '0.4.0', expected '0.4.0.1212'`, and the archived file name differs
  from the renamed archive copy.
- Proposed: choose the rule by the artifact's own era (the three-component rule for pre-scheme
  APKs, stated in the output), plus an explicit expected output-file name.
- Historical APKs and archives are not modified.

### 118. Pre-upgrade (1212): a guard refusal after a clarification reads as the model denying the request
**Status:** FIXED IN SOURCE (2026-12-06, `rebrand-lodnarb`); physical check in round 3.
PRE-EXISTING: observed on 1212 before the G23 changes, so it is **not** a G23 failure. **Class:**
misleading refusal text and attribution; no unsafe action. **Goal:** G23 follow-up, with the
attribution part from G02.

Physical, 1212, ordinary thread chat. Two sequences in the same conversation:

```text
user     Set an alarm for 1001 pm
LODNARB  What time should I set it for?           (deterministic, 7 ms)
user     1001 pm
"Qwen3 4B Instruct": You didn't ask for an alarm, timer, reminder or event, so I haven't set anything.

user     it was an alarm
LODNARB  What time should I set it for?           (deterministic)
user     1001 pm
"Qwen3 4B Instruct": (the same sentence)
```

**Investigation.** Source reading, plus `lib/orchestrator/__tests__/deterministic-model-transition.test.ts`,
which drives the real orchestrator and inspects the model's actual input.

- **No context was lost.** The clarification is persisted as an ordinary assistant message and
  replayed, and nothing was trimmed.
- **The sentence is not model prose.** It is LODNARB's own refusal, `unrequestedActionRefusal`.
  The model proposed `set_alarm`. The guard refused it because 1212's parser could not read
  "1001 pm", so no scheduling authority existed. **The refusal was correct; its explanation and
  attribution were not.**
- **G23 (#111) fixes the parsing.**
  - "Set an alarm for 1001 pm", and "1001 pm" as the answer to the parser's question, both set
    22:01 with no model.
  - An unreadable time-shaped answer re-asks deterministically.
- In the second sequence, "it was an alarm" should not have opened a question at all. That is
  #119.

**Correction (2026-12-06).** Every safeguard is unchanged: the same calls are refused, and
grounding, confirmation, cancellation, pending-question lifetime, profile isolation and
duplicate protection are untouched.

1. **The wording comes from the rejection evidence.**
   - `unrequestedActionRefusal(tool, authority, lang, evidence)` takes structural evidence: the
     pending question's family and slot, and whether the utterance negated the request. The
     evidence has no text.
   - It returns a `basis` and a sentence built from it:

     | Basis | When | English sentence |
     |---|---|---|
     | `unanswered-question` | The conversation was waiting on LODNARB's own question for this family, and the reply could not be used as the answer. This is the incident. | "I couldn't use your reply as the answer to my question about the alarm, so I haven't set anything. Please say the whole request again, for example “set an alarm for 7 am”." |
     | `other-family` | The pending question, or the recognized request, was for a different action. | "Your request was for an alarm, not a timer, …" |
     | `withheld` | The utterance negated the request. | "Your message said not to, so I haven't set an alarm." |
     | `no-request` | Nothing this turn was recognized. | "I couldn't confirm from your message that you want an alarm, so I haven't set anything. If you do, say it with the details, for example …". This is LODNARB's finding, never a claim about the user. |

   - Italian is equivalent. No wording claims the user did not ask.
   - Two cases never reach this guard, because the deterministic layer asks about them itself:
     genuine ambiguity, and an unreadable time-shaped answer.
   - A denied permission is a **dispatch** outcome, not a refusal. `ToolCallResult.errorCode` is
     `permission_denied`, alongside `lock_policy`, `invalid_parameters`, `ungrounded`,
     `inadmissible`, `time_in_past`, `unknown_tool` and `action_failed`, and the user still sees
     the existing "Notifications are turned off".
   - A test pins that the evidence never changes **whether** a call is refused. This is a
     wording change only, so `ROUTER_ADMISSION_POLICY_VERSION` is unchanged.
2. **Provenance.**
   - The producer record's `action` now carries `refusal: { rule, basis? }` for a refused action
     and `failure` for a failed dispatch.
   - A model message whose visible text is LODNARB's own keeps the model's generation line and
     real metrics, because the model did run. In both compact and detailed views, it adds
     "Reply written by LODNARB: the model proposed set_alarm; refused (unanswered-question), not
     dispatched".
   - The detailed rows add "Refused by", "Refusal reason", "Refusal basis", "Failure" and
     "Dispatch".
3. **Local diagnostic evidence.**
   - The turn-trace outcome line records `rule/basis`, the structural reason and "not
     dispatched".
   - The persisted producer record holds the rule, basis, failure class and dispatch outcome as
     enumerations, never prose.

**Tests:**
- guard wording and evidence independence (`lib/guards/__tests__/admission.test.ts`);
- the producer format and attribution notice (`message-producer-format.test.ts`,
  `components/__tests__/message-producer-line.test.tsx`);
- the end-to-end wording, producer and permission-denial cases, and the pending-question flows
  (`deterministic-model-transition.test.ts`);
- the earlier unrequested-action tests, updated to the new sentences.

### 119. Deterministic scheduling admits vocabulary, not an affirmative request to act
**Status:** FIXED IN SOURCE 2026-12-07 on branch `scheduling-intent-admission` (owner decision
E-1); physical acceptance pending (round-3 checklist, section E′). PRE-EXISTING: 1212's parser
(`68fb50a`) gave the same results on every audited case, so it was **not** a G23 regression.
**Class:** intent admission; some cases produced an unrequested action. **Goal:** G23
follow-up. Recorded separately from #118 (wording and attribution).

**Owner question:** does deterministic admission require affirmative action intent, or only
scheduling vocabulary, retained pending state or other broad evidence?

**Answer: vocabulary.**
- `parseSchedulingCommand` recognizes a family from trigger words (`SCHEDULING_TRIGGERS`).
- It declines only questions (`?` or a question opener), negated or withdrawn requests,
  another person's device, and a leading message action.
- It has no notion of tense, narration, quotation or "statement about".
- Pending state is not the problem. It is per conversation, lasts one turn, and accepts only a
  valid answer. A question, a statement or "never mind" leaves nothing behind (tests below).

Audit before the fix, 2026-12-06 (`lib/scheduling/__tests__/intent-admission-audit.test.ts`):

| Utterance | Result today | Effect |
|---|---|---|
| "Why didn't my alarm work?", "How do alarms work on Android(?)", "What happens if I set an alarm for yesterday(?)", "If I said set an alarm for 7, would you?", "I hate the sound of alarms.", "alarms are annoying", "Don't set an alarm.", IT question/negation | none | correct: conversation |
| "It was an alarm", "my alarm is too loud", "I was late because of my alarm", "I love timers", "I said it was a timer", "my reminder didn't go off", "that reminder was useful", "Era una sveglia", "Odio le sveglie" | ambiguous (asks the time/duration/subject) | **an unrelated clarification opens** |
| "the alarm went off at 7", "my alarm was set for 7 am" | resolved alarm | **a confirmation card** to arm an alarm (or an alarm armed, with confirmations off) |
| "the timer said 10 minutes", "my timer ran for 10 minutes", "in the story the timer ran 5 minutes" | resolved timer | **a timer starts at once**: timers are not confirm-gated |
| "I had a reminder at 6 to call mum" | resolved reminder | confirmation card |
| "the meeting was at 3 yesterday" | resolved event **today** 15:00, titled "was yesterday" | confirmation card, wrong day |
| 'she yelled "set an alarm for 7"', '"wake me up at 6", she whispered' | resolved alarm | quoted commands are executed as the user's |
| "an alarm" | resolved alarm **13:00** | "an" read as the number one |
| "the meeting was boring", "I had a meeting yesterday", "I read a book", "book" | `deferred: calendar` | **the model is granted calendar authority**; a model `create_event` passes unrequested-action admission (confirm-gated) |
| "Set an alarm" → "Actually, make it 8 PM" / "make it 8 PM" / "actually 8 pm" | not accepted as the answer; goes to the model, whose `set_alarm` is refused | fails closed; the user must restate (with the truthful #118 sentence) |
| "Set an alarm" → "8 PM" / "at 8 pm" / "for 8 pm" / "8 pm please" | completes 20:00, no model | correct |

The 1212 sequence "it was an alarm" → "What time should I set it for?" → "1001 pm" now sets
22:01 (confirm-gated) because "1001 pm" is readable. In that conversation that was what the user
wanted: they were correcting the model. The defect is the question being opened by a statement.

**Not a parser defect:** "wake me up in the afternoon, babe" is a valid command in an assistant
conversation. Whether it is fiction is a property of the conversation. See the execution-policy
plan, `docs/investigations/2026-12-06-execution-policy.md`.

**Fix (2026-12-07).** Intent is decided before any value is read: `asksForScheduling`
(`lib/scheduling/parse.ts`). A family is recognized only when some clause outside double
quotation marks is phrased as a request:
- **imperative**: an action verb or verb-shaped trigger ("set", "start", "wake me", "remind me",
  "imposta", "svegliami", Italian clitic forms like "mettilo"); a lone verb is not enough;
- **desire**: "I want / need / have to", "I'd like (to)", "let's", "go ahead and", the reminding
  idiom ("don't forget to remind me", "don't let me forget"), polite "can/could/would you", and
  Italian "voglio / vorrei / mi serve / devo / puoi / potresti";
- **nominal**: a verbless command, "a"/"an" or nothing, then the noun or a value, the noun
  followed by a value or an introducer ("for", "at", "called", "tomorrow" …), and a value stated
  somewhere ("timer 10 minutes", "Timer, 30 seconds", "7 am alarm", "meeting with Bob tomorrow").

The test is shape, not a list of narrative verbs: "the …", "my …", "I …", "she …", "it was …"
never open a frame. Leading fillers and a vocative clause ("Lodnarb, …", "babe, …") are skipped.
Also:
- quoted words never make a request and never add a family ('set an alarm called "pasta
  timer"' is one alarm); an utterance that is only a quotation asks for nothing;
- a segment-opening article is never read as an hour ("an alarm" is not 13:00);
- the familyless timer-with-warning shape keeps its own stricter test and is not gated;
- a declined utterance is `none` with **no** `deferred`, so it grants the model no authority and
  leaves no clarification;
- **answers**: a duration or time reply phrased as a correction ("Actually, make it 8 PM", "make
  it 8 PM", "actually 8 pm", "8 pm instead", "I mean 8 pm") answers the pending question when
  its last segment is only the value. "Actually, the meeting moved" is still not an answer;
- **router lane**: a scheduling proposal on an utterance `asksForScheduling` rejects is not
  dispatched; it escalates to the model route (producer record: router escalation
  `not_requested`), which admits scheduling only on the parser's authority. Before this, the
  router lane was the one path where vocabulary alone could start a timer.

Unchanged: grounding, confirmation, cancellation, the one-turn per-conversation pending state,
profile isolation, duplicate protection, the compact-time reading (G23 #111) and #118's
truthful refusal and attribution. `ROUTER_ADMISSION_POLICY_VERSION` stays 2: every change is a
new refusal for routed calls, and the widened answer reader acts only on the deterministic path
before the router lane (reasoning in `lib/guards/admission-policy.ts`).

**After the fix**, every row of the audit table above that was a defect is conversation (no
question, no card, no authority, no dispatch), and "Actually, make it 8 PM" completes 20:00
deterministically.

**Regression coverage** (all 26 former `it.failing` defect tests are ordinary tests now):
- `intent-admission-audit.test.ts`: the 23 parser cases, plus more statements, stories,
  hypotheticals, bare nouns, whole-utterance quotations and Italian; and the requests that must
  stay deterministic (imperative, desire, nominal, vocative, quoted labels, the reminding idiom,
  Italian clitics);
- `deterministic-model-transition.test.ts`: thread chat with confirmations **off** and native
  calls mocked — for each statement the model proposes the matching action and **no native
  alarm/timer/reminder/event call is made**; the exact 1212 sequence; the correction-shaped
  answers arm exactly one alarm with no model; the assistant surface (`processDeterministic`)
  handles no statement and answers its own question with "Actually, make it 8 PM";
- `router-layer.test.ts`: routed `set_timer`/`set_alarm` on statements and quotations are not
  dispatched and escalate; a polite request is still dispatched by the router;
- `clarification.test.ts`: correction-shaped answers; "make it 7 instead" moved from the
  non-answer list (that test pinned the old behaviour).

**Known limits (by design, not defects):**
- "hey babe wake me up at 7", with no comma, is no longer a deterministic command: the vocative
  is not separated from the verb. With a comma it is.
- "wake me up in the afternoon, babe" is still a command: whether a conversation executes
  commands is the execution policy's question (PLANNED,
  `docs/investigations/2026-12-06-execution-policy.md`), not the parser's.
- Without quotation marks, "she said, set an alarm for 7" contains a request clause and is
  treated as one.

### 120. A polite request phrased as a question is declined, then refused
**Status:** **FIXED IN SOURCE** 2026-12-07 on `scheduling-intent-admission` (not yet on a device;
acceptance: round-3 checklist §E″). PRE-EXISTING (found while fixing #119). **Class:** intent
admission, failed closed. **Goal:** G23 follow-up.

"can you set an alarm for 7 am" / "could you set a timer for 10 minutes": nothing was set and the
model's `set_alarm` was refused with "I couldn't confirm from your message…"; the user had to
rephrase.

**Cause.** #119's intent gate listed "can/could/would/will you" as a request shape, but the
parser ran `isQuestion` first: any "?" in the utterance, or a first word in `QUESTION_OPENERS`
(which includes can/could/would/will), declined it before the gate was consulted. So the polite
shape only ever served the router lane, and without a "?" the outcome still depended on the
first word.

**Fix** (`lib/scheduling/parse.ts`):
- A **polite frame** of its own (`POLITE_OPENERS`: can/could/would/will you, "could you be able
  to"; Italian puoi, potresti, mi puoi, riesci a, ti dispiace), separate from the desire
  openers. It counts only when followed by an action verb, and not when:
  - it is a **capability question**: the family in the bare plural with no value ("can you set
    alarms?", "potresti impostare sveglie?"); "can you set an alarm?" is a request and is asked
    for its time;
  - the utterance carries a **hypothetical** marker ("…if I asked?", "hypothetically", "se");
  - the clause is **reported speech** (below).
- `parseSchedulingCommand` reads a polite request as the command it stands for: the opener and
  the "?" are removed and the result is parsed by the unchanged pipeline (negation, another
  device, message content, quotations, compound requests, compact time, clarification). The "?"
  no longer decides anything for a polite request.
- **Reported speech** (also closes a #119 gap): a clause ending in a reporting verb ("she asked,",
  "he said,", "lei ha chiesto,") makes the next clause someone else's words, so "she asked, can
  you set an alarm for 7?" and "he said, set a timer" are conversation with or without the
  comma. The user restating their own request ("I said, set an alarm for 7", "ti ho detto, …")
  is not narration.
- Italian infinitives (impostare, mettere, avviare…) are verbs for the polite frame and are no
  longer read as an alarm label.
- The router lane uses the same `asksForScheduling`, so it now also escalates the capability,
  hypothetical and reported-speech shapes it used to admit. New refusals only;
  `ROUTER_ADMISSION_POLICY_VERSION` stays 2 (reasoning in `lib/guards/admission-policy.ts`).

**Coverage.** `intent-admission-audit.test.ts` (polite form parses exactly as the imperative,
EN/IT, with and without "?"; 21 non-requests; self-restatement), `deterministic-model-transition.test.ts`
(thread chat dispatches exactly one alarm/timer with no model, quoted label, clarification then
answer, compact time 1001 pm, unreadable 715 still asks, ten non-requests whose model proposal is
refused with nothing dispatched, the assistant surface), `router-layer.test.ts` (a polite request
never reaches the router; reported speech and hypotheticals escalate as `not_requested`).

**Known limits, by design.** "are you able to set…" and "would you mind setting…" are not read
as requests (conversation, fails closed). An imperative carrying a "?" ("set an alarm for 7?")
is still declined as a question. A leading vocative without a comma ("hey babe can you set…")
is not separated, as in #119. Italian "mi puoi svegliare alle 7" names no family the parser
knows ("svegliare" is not a trigger) and stays conversation.

### 121. A scheduling label can absorb the request's opening words
**Status:** Open, PRE-EXISTING (found while fixing #120; not changed by it). **Class:** label
extraction, cosmetic. **Goal:** G23 follow-up, unscheduled.

"hey, set an alarm for 7" arms 19:00 labelled "hey"; "I want to set an alarm for 7" is labelled
"i want"; "voglio impostare una sveglia per le 7" is labelled "voglio". `leftoverPhrase` keeps
whatever is not a stopword, and greetings and desire openers are not stopwords. The time and the
action are right; only the label is wrong. A polite request does not have the defect (its opener
is removed before parsing). A fix would drop the clause fillers and desire openers that
`asksForScheduling` already recognizes from the label region.

## Physical acceptance of build 0.4.1.1214 (round 3, partial) — 2026-12-07

Official APK **0.4.1.1214**, `scheduling-intent-admission` at `61393b4` (pre-rewrite `0d83fc2`) (shared ledger:
`assembleRelease`, 2026-12-07T17:06Z), owner-reported, initial physical testing. Round 3 is not
complete; the findings below are recorded, nothing was changed for them.

**Confirmed on device:**
- compact-time parsing corrections (G23);
- truthful refusal wording and LODNARB attribution (#118);
- improved intent admission (#119): "The timer said 10 minutes" was not intercepted; Qwen
  proposed a timer, LODNARB refused it and dispatched nothing. **Safeguard to preserve.**
- action authority: a standalone "Seven oh one PM" was refused (no scheduling request
  established), while "Set an alarm for Seven oh one PM" was proposed deterministically as
  19:01. **Authority must not be weakened to accommodate a standalone time.**
- Settings version display (four-component version);
- native assistant Open chat confirmation transfer (G23);
- G24-M1 persistence: exports before and after a restart contain the same ten persisted events
  under different process IDs.

These are separate from the execution-policy and action-suggestion features, which are PLANNED
and not in this APK (`docs/investigations/2026-12-06-execution-policy.md`).

### 122. Compact response metadata truncates refusal reasons and action status
**Status:** **Fixed in source 2026-12-07** (`scheduling-intent-admission`, the G23 commit after
`2f9979e`; not in an APK; acceptance: round-3 checklist §E‴; report
`docs/reports/2026-12-07-g23-action-wording.md`). Only the model name and a model's metrics stay
one line; the action status, refusal attribution and notices wrap; the summary button's
accessibility label is the full summary. Found on 1214. **Class:** UI readability of essential outcomes. **Goal:** G23
follow-up (UI).

The collapsed metadata line under a reply clips the refusal reason and the deterministic action
status text, so an essential outcome ("refused because…", what was set) cannot be read in full.
`components/GenerationMetadataLine.tsx` caps each summary line with `numberOfLines` (1 or 2,
`ellipsizeMode="tail"`); the model name and metrics were deliberately bounded for narrow phones,
but the same treatment is applied to outcome text. **Required:** action outcomes and refusal
reasons wrap (or have an accessible expansion that screen readers announce) and are never
ellipsized away; only the model name/metrics may shrink. EN/IT, narrow and wide widths, font
scaling.

### 123. A pending confirmation card says the action is already done
**Status:** **Fixed in source 2026-12-07** (same commit and report as #122; acceptance §E‴).
`lib/orchestrator/action-wording.ts` is the one vocabulary: cards ask (`pending`), completion is
worded only from a successful result, failures carry the result's reason, declines say nothing
was done; deterministic, router and model routes, thread chat, the assistant, Open chat and the
metadata line share it. The model's own `message` no longer labels a device action. Found on 1214. **Class:** truthful action state. **Goal:** G23 follow-up.

A card still awaiting confirmation reads "Alarm set for 20:00 today" although nothing has been
dispatched. Cause: the deterministic intent (`lib/scheduling/intent-to-tool.ts`) produces one
`message` ("Alarm set for…", "Timer set for…") that is used both for the `pending_tool_call`
card and for the completed result. **Required:** one consistent vocabulary for the states
**proposed**, **pending confirmation**, **dispatched**, **completed**, **failed** and **refused**,
used by cards, bubbles, the metadata line and the event log, across alarm, timer, reminder and
calendar, deterministic and model routes, thread chat and the assistant, EN/IT ("Set an alarm
for 20:00 today?" while pending; "Alarm set for 20:00 today" only after a successful dispatch).

### 124. No `lifecycle.process_start` event for a process that exports before emitting
**Status:** **Fixed in source 2026-12-07** (`scheduling-intent-admission`; not in an APK;
acceptance: round-3 checklist F′4–F′5). **Class:** diagnostic completeness. **Goal:** G24 (M1
correction / M2 lifecycle).

**Fix:** `startEventLog()` (called from `chat-store` `init`) writes the start at app start, and
`flushEventLog` writes a pending start even with an empty queue, so an export straight after a
restart carries it. Written once per process. It carries `startedAt` (module load), `lateByMs`
and `enabledLater`: logging that was off at launch and switched on later records a start
flagged as late, with the real start time. Tests: `event-log.test.ts` (restart → init only;
off → on). Report: `docs/reports/2026-12-07-g24-diagnostic-privacy.md`.

After a restart the export showed the persisted events but no `process_start` for the new
process. Cause (code reading, `lib/diagnostics/event-log.ts` `flushEventLog`): `process_start`
is not emitted at initialization; it is prepended to the **first non-empty flush** only. An
export calls `readEvents` → `flushEventLog`, which returns early when the queue is empty, so a
process that has not yet emitted any event (restart, open Diagnostics, export) never records its
start. **To investigate and fix:** record the start at initialization (app start, independent of
other events) with the configured settings; confirm ordering against buffered events and the
export's own flush; test restart → immediate export, and restart → event → export.

### 125. Ordinary chat turns are not in the persistent event log
**Status:** **Fixed in source 2026-12-07** for thread chat (`scheduling-intent-admission`; not in
an APK; acceptance: checklist F′6–F′8). The rest of G24's application-wide coverage (M2–M4) is
still open. **Class:** diagnostic coverage. **Goal:** G24 (M2/M3).

**Fix:** `lib/store/chat-events.ts`, emitted from `chat-store`, writes:
`chat.turn_start`, `chat.deterministic`, `chat.router`, `chat.model` (what actually generated),
`action.proposal` (status, proposer, refusal rule/basis), `chat.confirm`
(proposed/approved/declined/invalidated with its reason), `action.dispatch` (phase, error code)
and `chat.turn_end` (type, failure class, duration). They are correlated by conversation id,
turn id `c<n>` and action id `ca<n>`, and read from the producer record and the generation
metadata, never re-derived. The store, retention and privacy rule are the same as for the
assistant's events; there is no inference and no network. Tests:
`lib/store/__tests__/chat-event-log.test.ts`.

Only the assistant surface emits persisted events (`lib/assist/assist-events.ts`); thread-chat
turns appear only in the process-local turn trace and are lost on restart. G24's requirement is
application-wide: **preserved and extended**, persisted events for ordinary chat include the
turn, deterministic layer outcome, model-proposed actions, guard refusals (rule, not text),
confirmation shown/accepted/declined, and dispatch outcome, correlated by conversation, turn and
action ids, under the same operational/content split and retention.

### 126. Diagnostic export includes raw chat text with sensitive-content logging off
**Status:** **Fixed in source 2026-12-07** (`scheduling-intent-admission`; not in an APK;
acceptance: checklist F′1–F′3, F′9). **Class:** privacy, diagnostic content control. **Goal:**
G24 (M4 privacy), before any further diagnostic sharing.

**Fix:** one rule, `lib/diagnostics/privacy-policy.ts`, applied **at capture** by every
diagnostic store:
- Content (user text, model output, rendered replies, tool arguments and results, free-text
  reasons and errors) is kept only while the expiring opt-in is live. It is stamped with the
  opt-in's expiry, blanked on expiry, and purged from every registered store on opt-out.
- The turn trace keeps lengths, fingerprints, channels and outcome codes. Guard reasons and
  dispatch errors are a separate gated `detail`.
- The event log's dispatch error text moved from a field to `content`.
- Logging off records nothing new anywhere, the turn trace included.
- Clear empties every diagnostic store. Conversation history is never touched.
- Unknown settings fail closed.

The audit table of every capture and export path is in
`docs/reports/2026-12-07-g24-diagnostic-privacy.md`. Tests:
`lib/diagnostics/__tests__/diagnostic-privacy.test.ts` (synthetic identifiable canaries across
every export block, opt-in, opt-out, expiry, logging off, Clear vs. chat history).

With the event log's content opt-in off, the full diagnostic report still contains ordinary-chat
user messages and raw model output. Source: the legacy process-local turn trace
(`lib/orchestrator/turn-trace.ts`: `userTextPreview`, `rawPreview`, rendered `contentPreview`,
600 characters each), exported unconditionally by `app/diagnostics.tsx` via
`turnTraceReportBlock`. The content setting governs only `diagnostic_events`. **Required:** an
audit of every diagnostic capture and export path (turn trace, report sections, copy/share,
clipboard, event log, run records, any raw-output field) against one diagnostic-content rule:
without the opt-in, diagnostics carry shapes, lengths and fingerprints, not words. Normal
conversation storage (the chat history the user sees) is a different thing and is not in scope:
the setting controls **diagnostic recording**, not the conversation.

### Relative-time alarm session, 2026-12-07 (owner-reported, same testing round)

At about 17:17 the owner invoked the assistant with "Set a medicine alarm for 20 minutes from
now". The deterministic parser recognized the alarm and asked for a time. The reply "5.37 p.m."
produced a correct 17:37 proposal. Confirmation and the Open chat transfer then worked.
**Owner decision:** with *Confirm actions* enabled, requiring confirmation is correct and is to
be kept. Two findings, recorded only; neither is in the current correction milestone's scope:

### 127. A relative alarm ("20 minutes from now") asks for a clock time instead of computing it
**Status:** Open (found 2026-12-07). **Class:** incomplete functionality (not a regression: the
alarm family has never read a relative offset). **Goal:** G14 (relative-time scheduling; ROADMAP
"Relative-time scheduling").

The alarm branch of `lib/scheduling/parse.ts` resolves only a clock reading (`scanClock`). A
duration offset ("in 20 minutes", "20 minutes from now", "tra 20 minuti") is not a target time
for an alarm, so the parser asks the meridiem/time question. Reminders already accept an offset
(`remind me in 5`); timers take a duration. The clarification route still reached a correct
result, so this is a missing capability, not wrong behaviour. **Required** (ROADMAP entry): the
target is computed locally with no inference, anchored to the original request's timestamp, and
it remains an **alarm**: a relative alarm must not silently become a timer, or a timer an alarm.

### 128. A same-day alarm's completed result carries the "next occurrence, not <date>" caveat
**Status:** Open (found 2026-12-07; pre-existing defect). **Class:** truthful action wording.
**Goal:** G14 (with #26b); its wording follows #123's state vocabulary.

**Update 2026-12-07 (#123 fix):** the *visible* completed sentence now comes from
`action-wording.ts` `alarmWording`, whose caveat does make the next-occurrence check (against the
proposal's clock), so a same-day alarm's card no longer shows the caveat. Still open: `setAlarm`
appends it unconditionally to the stored `toolResult.message`, and the check is not re-evaluated
at confirmation time.

The completed response for the 17:37 alarm said Android arms the next occurrence of the time
rather than the requested date, although 17:37 that same day *was* the next occurrence. Cause
(code reading): the deterministic alarm intent always carries `date` (`parse.ts`: "Always carry
the resolved day"). `intent-to-tool.ts` `alarmCaveat` compares that date with the actual next
occurrence and stays silent when they match, but that only affects the proposal text. The
completed result comes from `lib/native/system-actions.ts` `setAlarm`, which appends the caveat
**whenever a `date` is passed** and never makes the comparison. So every deterministic alarm, and any
routed/model alarm with a date, gets the caveat on completion. **Required:** one shared
next-occurrence check (the same one #26b needs for the routed and model paths) decides whether
the caveat applies, and it is evaluated against the request's anchor time. The wording states
what Android will actually arm, without claiming more than `ACTION_SET_ALARM` does, in EN and IT.
Tests: same day later, the next day via rollover, a named future day, and a target that elapses
between proposal and confirmation (ROADMAP "Relative-time scheduling").

## Physical acceptance of build 0.4.1.1215 (round 3, run 2) — 2026-12-08

Official APK **0.4.1.1215**, `scheduling-intent-admission` at `705a3ac` (pre-rewrite `85a9309`), archived and verified
in `recovery/lodnarb-1215-official/` (`docs/reports/2026-12-08-apk-1215-archive-verification.md`).
Owner-reported. Investigation: `docs/investigations/2026-12-08-accelerated-inference-and-performance.md`.

**Confirmed on device:**
- truthful pending wording on alarm cards (#123, §E‴1);
- cancelled cards state that no alarm was set (§E‴3);
- essential action metadata wraps (#122, §E‴10);
- persistent chat events survive a restart: all 46 events retained unchanged, plus one new
  `lifecycle.process_start` (#124, #125);
- no event-write failures or dropped events;
- the sentinel words are absent from three full exports with content recording off (#126);
- legacy turn traces withhold the user text, raw output and rendered content.

**Diagnostic controls: discoverability, resolved.**
- The content switch is present in 1215 at **Diagnostics → Event log → "Include what I say
  (24 h)"**.
- The owner first looked in Settings, Diagnostics and Models, and toggled Confirm actions under
  Privacy & Safety by mistake.
- Not a missing control. Recorded for future UI work: clearer naming, and shared access through
  Settings → Privacy & Safety (one setting, not a copy).
- **Not yet physically passed:** content opt-in (F7, F′2), expiry, disable and purge (F8, F′3),
  logging off (F9, F′5, F′8). Every export so far had the opt-in off.

**Also observed, not defects of this build:**
- Needle `ERR_SESSION_NOT_READY` on both chat turns: designed until G12 P2B.
- GenieX and QNN available but unloaded, and both execution candidates CPU-only: #103/#104,
  G22.
- Hub 0 of 21 compatible on SM8850: #91, G03; established, not a new discovery.

### 129. Fallback report says "Final model: none — this run produced no answer" after a primary success
**Status:** Open (found 2026-12-08 on 1215; pre-existing). **Class:** diagnostics truthfulness.
**Goal:** G02.

- **Symptom:** the fallback execution section of a successful ordinary turn reads
  `primary-succeeded` and, in the same block, "Final model: none — this run produced no
  answer", while the rendered reply is model prose.
- **Cause (code):** `record.finalModel` is set only on the fallback-attempt success path
  (`lib/llm/fallback-executor.ts`, the `record.finalModel = {…}` after a fallback attempt
  succeeds). The primary-success return (`finish({ result }, "primary-succeeded")`) never sets
  it, so `fallback-report.ts` prints the "no answer" sentence for every primary success.
- **Fix shape:** set `finalModel` from the primary selection (model, backend, compute unit,
  attempt 1) on the primary-success path.
- **Test:** a primary success renders its own name, backend and compute unit; a run with no
  answer still renders "none".

### 130. A CPU chat turn's time cannot be attributed, and prefix reuse is unproven
**Status:** Open (found 2026-12-08 on 1215). **Class:** missing instrumentation; possible
performance defect, not established. **Goal:** G29.

- **Reported:** Qwen3 4B Instruct 2507, llama.rn CPU.
  - Turn 1: 62,871 ms model time for 1588 prompt and 39 generated tokens at 8.33 tok/s.
  - Turn 2: 54,791 ms for 1592 prompt and 22 generated tokens at 7.78 tok/s.
- **Unexplained time:** decode accounts for ≈ 4.7 s and ≈ 2.8 s. The remaining ≈ 52–58 s is
  consistent with a full re-prefill on both turns.
- **The prefix cache:** it showed 229 MB, 1577 tokens, "primed". `primed` only means a file on
  disk matches the prefix hash. It does not show a restore or a reuse.
- **Already recorded per run, not in the owner's summary:**
  - `prefillMs`;
  - `prefillTokensPerSecond`;
  - `cachedPromptTokens` (`timings.cache_n`).

  Read them from the existing exports first.
- **Not recorded:**
  - new prompt tokens (`timings.prompt_n`);
  - decode wall time;
  - owner and lock wait;
  - background-extraction overlap and KV eviction;
  - prompt-build time and token composition;
  - restore outcome and duration;
  - observed first-token time;
  - postprocessing stages.
- **Hypotheses, none established:**
  - the restore was not applied;
  - background extraction evicted the prefix between turns;
  - the prefix changed;
  - a window edge.

  The turn-2 prompt grew by only 4 tokens, which also needs explaining.
- **Plan:** the investigation, §2.2.

### 131. Startup timing does not separate first usable UI from model readiness
**Status:** Open (found 2026-12-08; owner reports about 17 s from cold start). **Class:**
missing instrumentation. **Goal:** G29.

**Update 2026-12-24 (brief 005):** code reading: the splash waits for `init()`, which awaits the model load. Not changed for the trip build; a three-run measurement from Diagnostics is in the brief 005 report's phone step.

**Update 2026-12-25 (brief 007):** in source on `large-models-writing`: the chat opens after the history is restored and the model loads in the background; everyone shares one load and a turn waits for it. The trace's "total" no longer contains the model. Not measured on a phone.

- **Recorded today:** `lib/dev/startup-trace.ts` records process age at first JS, database,
  restore, service, model (load plus KV warm, awaited during init) and total.
- **Missing:**
  - cold or warm start type;
  - first frame;
  - composer interactive;
  - model ready;
  - prefix-restore result and time;
  - a breakdown of the model phase.
- **Persistence:** the trace is memory-only, so launches cannot be compared across restarts.
- **Plan:** the investigation, §2.3, including a numbers-only `lifecycle.startup` event.

## G22-M1 GenieX execution of installed GGUFs — 2026-12-08

Branch `geniex-gguf-lane` (from `scheduling-intent-admission` at `125f8ce`). Implementation
and validation: `docs/reports/2026-12-08-g22-m1-implementation.md`; physical checklist:
`docs/reports/2026-12-08-g22-m1-physical-checklist.md`. **First APK: 0.4.1.1218 at `ecb6b2c` (pre-rewrite `c0bbcd9`)**
(archived `recovery/lodnarb-1218-official/`); physical A1 failed on it (#132), fixed in source
after it. **0.4.1.1219 at `01a386a`** carries the fix: registration and GenieX GPU inference
work physically (below).

- **#103 / #104 (partly addressed in source).** An installed catalog or imported GGUF can now
  be registered for GenieX llama.cpp from its Models row, sharing the file (no `adb`, no copy).
  A Hexagon-quant catalog variant and a lane choice at download: implemented in source by
  G22-M2 (section below).
- **Found and fixed during M1 (in source):**
  - a catalog card looked up its row by repo only, so an alternate GenieX row with the same
    repo could be shown, activated or deleted as the catalog download, and was hidden from the
    Installed list. The card now takes the non-alternate row; alternates are listed under
    Installed;
  - a download whose target path another row still names would have overwritten (or, on
    failure, unlinked) that row's live file. It is now refused with the holder's name.
- **Known limitations (open):**
  - **GPU on Q4_K_M is unattested.** A GPU selection is what was requested. Whether
    ggml-opencl ran the K-quant matmuls on the Adreno, or per op on the CPU, is not visible to
    LODNARB; `computeAttested` stays false. Physical numbers will show whether it helps.
  - The compute selector's "experimental" suffix is static on a path row; the
    confirmed/experimental state per mode is shown by the fallback profile and Diagnostics.
  - The registration dialog offers CPU and GPU only (Android's three-button limit); HTP and
    hybrid, where the quant allows, are chosen afterwards in the row's selector. *Superseded in
    source by G22-M2's four-unit chooser.*
  - The earlier "GenieX load failure" remains **unverified** (no build, row or error text in
    the repository); M1 did not change or explain it.

### 132. G22-M1 A1: catalog GGUFs never offered "Run with GenieX" (0.4.1.1218)
**Status:** **Fixed and physically corrected** on 0.4.1.1219 (`01a386a`, owner, 2026-12-10):
both catalog models expose Run with GenieX. Fixed in source 2026-12-09 on `geniex-gguf-lane`.
**Class:** confirmed defect in G22-M1 (incomplete UI wiring), not a regression of earlier
behaviour.

- **Observed (owner, official 0.4.1.1218 at `ecb6b2c` (pre-rewrite `c0bbcd9`)):** full-screen screenshots of Models.
  Neither installed GGUF, Qwen3 1.7B Q4_K_M nor Qwen3 4B Instruct (2507) Q4_K_M (active),
  offered **Run with GenieX (experimental)**; the active row showed only Active, Unload,
  Verify, Delete. Diagnostics: GenieX available, bridge linked, probe complete. Stored path
  `file:///data/user/0/com.postcog.lodnarb/files/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf`.
  Physical A1 failed; the rest of the checklist was blocked.
- **Cause (exact):** `GenieXAlternateAction` was rendered only inside `InstalledRow`
  (`app/models.tsx`). `InstalledRow` draws the Installed section, which lists only rows **no
  catalog card shows** (`listedAsInstalled`). A catalog download is drawn by `CatalogRow`
  under Recommended, which never rendered the action. Both owner models are catalog downloads,
  so the action was unreachable for them; it appeared only for imports and ad-hoc Add-from-HF
  downloads of non-catalog repos. M1's tests rendered the component directly and the screen
  test only checked that the alternate was listed, so nothing exercised the action on a
  catalog card.
- **Ruled out:**
  - *URI vs filesystem path:* `alternateEligibility` compares the stored `file://` URI with
    `MODELS_DIR` (`documentDirectory + "models/"`, the same URI form) and accepts it; the
    native side strips `file://` before `GgufModelPathGuard` (`loadLlamaCppByPath`), whose
    checks (absolute, directly in `filesDir/models`, no symlink, canonical match, GGUF magic)
    are unchanged. Not involved: eligibility is evaluated only on tap, and the button was never
    drawn.
  - *Migration v21:* pre-v21 rows read `sharedArtifactOf`/`ggufFileType` as null, which the
    gate treats as an ordinary original.
  - *Runtime availability / UI state:* the gate reads `isNpuBuild()` (module linked, constant
    per build), not the probe; role `primary`, state `ready`, backend `llama_cpp` were all
    satisfied.
- **Fix:** `CatalogRow` renders `GenieXAlternateAction` for its installed row when not
  downloading. The gate is now `genieXAlternateOffer` → `none` (not applicable: build without
  GenieX, QAIRT/manager rows, alternates, embedding/router models) / `action` / `reason`: an
  installed llama.cpp chat GGUF that cannot be registered right now shows a sentence instead of
  silently losing the button ("GenieX: already registered as "…" (listed under Installed)." or
  "…is offered once this model is ready."). Full eligibility (models directory, GGUF metadata,
  name/metadata agreement) is still decided on tap with its refusal shown. No path,
  containment, symlink, canonicalization, shared-file deletion, compute-selection or
  attestation code changed. Existing rows need no unload, delete, re-import or re-download.
- **Tests:** `app/__tests__/models-geniex-alternate.test.tsx` (real Models screen and store;
  the owner's two catalog rows as stored before v21 with the device URI, one active; action on
  both cards; registration reads and records the same URI with nothing removed, unloaded or
  rewritten; reason line once registered; a `verifying` row gains the action on refresh to
  `ready`; nothing in a build without GenieX). Negative control: with the `CatalogRow` line
  removed, 4 of its 5 tests fail. `GenieXAlternate.test.tsx` (offer verdicts, reason rendering);
  `geniex-alternate-storage.test.ts` (real SQLite: a pre-v21 active catalog row with the
  device URI is eligible as it stands).
- **Checklist corrected:** `docs/reports/2026-12-08-g22-m1-physical-checklist.md` A1/A4/F2
  wording, and section G: the old G2 asked for a catalog re-download while G1's GenieX row still
  named the file, which `runDownload` refuses by design. G is now an ordered sequence (G2
  expects that refusal; the re-download follows G3's removal of the last row).

### G22-M1 physical results on 0.4.1.1219 (owner, 2026-12-10)

**Build:** 0.4.1.1219 at `01a386a` (pre-rewrite `bcf30a1`), `full`, official PostCog signing. Verified in place: the
provenance and official-signer verifiers both exit 0; APK SHA-256 `8c34672c…6ff07b28`. Not
archived (`docs/RELEASING.md` → "Build artifact retention"). Row-by-row results:
`docs/reports/2026-12-08-g22-m1-physical-checklist.md` → "Results on 0.4.1.1219".

- **#132 physically corrected:** both catalog models expose Run with GenieX.
- **Registration without download:** the installed Qwen3 4B Instruct (2507) Q4_K_M was
  registered and activated on GenieX GPU. Both registrations reference the same existing GGUF
  path; the original CPU registration remains available.
- **GenieX GPU inference on Q4_K_M works** (the new fact M1 set out to establish).
  Diagnostics:
  - `loadSource: registry-path`;
  - `requestedComputeUnit: gpu`;
  - `successfulGeneration: true`;
  - "Found device: GPUOpenCL", "Using 1 device(s): GPUOpenCL";
  - `n_gpu_layers=-1`;
  - durable GPU success evidence matching the installation, device and runtime;
  - incremental session reuse.

  `computeAttested` stays false: no claim of exclusive GPU execution or per-operation
  placement.
- **Observed turns** (one each; latency, not a controlled benchmark):
  - llama.rn CPU: 51022 ms total, 1599 prompt tokens, prefill 35.5 tok/s, decode 8.62 tok/s;
    TTFT unavailable.
  - GenieX GPU, first turn: 8304 ms total, 1612 prompt tokens, prefill 221 tok/s, decode
    17.4 tok/s, TTFT 7.31 s.
  - GenieX GPU, warm turn: 2441 ms total, 18 prompt tokens, decode 15.9 tok/s, TTFT 370.794 ms.

  That is about 6.1× and 20.9× lower observed turn latency than the CPU turn.
- **Not tested, not passed:** mode switching (C), per-thread routing and restart (D),
  deletion safety (G), Q4_0 (E, G22-M2), and the unreported A2/A3/A5/A6, F and H rows.
  **G22-M1 is not yet accepted.**
- **New observation for G29 (not investigated):** native model initialization takes about
  24 s, separate from inference. Still open there: the 8.978 s CPU result on 1218 (below)
  remains unexplained, and KV reuse reporting still exceeds the actual prompt size.

### Further G22-M1 results on 0.4.1.1219 (owner, 2026-12-10, second report)

Same APK (0.4.1.1219, `01a386a` (pre-rewrite `bcf30a1`)). Row mapping:
`docs/reports/2026-12-08-g22-m1-physical-checklist.md` → "Further results on 0.4.1.1219".

- **Confirmed:**
  - GenieX CPU inference (C1);
  - switching GenieX CPU → GPU (C2);
  - switching back to the original llama.rn CPU registration (C3);
  - returning to GenieX GPU (C4);
  - restarting the app with GPU selected (D2);
  - alternating between a GPU conversation and a conversation with a GenieX CPU override (the
    routing part of D1);
  - the existing-registration explanation on the original catalog card (F2).
- **Still physically untested:** shared-file deletion safety (G1–G5). Not reported: D3, A2,
  A3, A5, A6, F1, H.
- **Observed model-processing times** (from screenshots and diagnostics; observations, not
  controlled benchmarks): GenieX CPU 28.453 s; GenieX GPU 9.601 s; llama.rn CPU 66.014 s;
  return to GenieX GPU 10.985 s; following warm GPU turn 4.126 s; GPU after an app restart
  10.718 s.
- **Not passed on this evidence:** complete thread navigation. Returning to the GPU thread once
  showed an empty conversation (#133), so D1 is passed for per-thread compute routing only.
- **G29 evidence (recorded, not investigated):**
  - **UI responsiveness under GPU inference.** While GenieX GPU inference runs, Android
    animation is visibly degraded: dismissing the keyboard happens in about three slow
    visible steps instead of a smooth animation. GPU contention with Android rendering is a
    plausible explanation, not instrumented proof. NPU execution may compete less with
    graphics; the G22-M2 checklist compares typing, scrolling, keyboard dismissal and
    animations during idle, GPU, NPU and hybrid runs (section E there).
  - **Background extraction cleared reusable conversation state:** the latest diagnostics show
    `sessionScopeReset: true`, `sessionIncrementalReuse: false`, `sessionHolds: nothing` after
    background extraction. Kept for the performance investigation. It is **not** assumed to
    have caused the empty conversation or the UI degradation.

### 133. Returning to a thread intermittently shows an empty conversation (0.4.1.1219)
**Status:** **Triaged 2026-12-17 (`ui-modernization`), not reproduced, cause not established.** Open
until a device check. Reported by the owner 2026-12-10.
**Class:** navigation / history-loading defect. Not classified as a regression or a
pre-existing defect. Separate from G22-M1/M2 compute selection.

- **Observed:** after alternating between a GenieX GPU thread and a thread with a GenieX CPU
  override, returning from the CPU thread to the GPU thread displayed an empty conversation.
  The conversation list still reported two messages for it. Going back to the CPU thread and
  then to the GPU thread again showed the earlier messages.
- **Not demonstrated:** permanent message loss.
- **To investigate (separately, not in M2):** conversation selection and asynchronous history
  loading, including a stale or out-of-order load result for the previously selected
  conversation, and whether rendering waits on anything model-related. Stored history must
  render whether or not a model is ready, and conversation and profile isolation must hold.
- Thread-navigation acceptance is not passed just because per-thread compute routing worked.
- **Triage (2026-12-17, code reading and tests only):** no path was found that shows an empty
  thread after its stored messages were read. Loading does not wait on a model.
- **Fixed on `ui-modernization`:** `chat-store` applied whichever read finished last, so a slow
  read for an earlier selection could replace a later one. The newest selection now wins
  (`chat-store-conversation-switch.test.ts`). This shows a wrong thread, not an empty one, so it
  is not proven to be this bug.
- **Remaining candidates, unproven:** (1) a background answer saved while its thread is being read
  can be missing from the snapshot, which would hide the latest answer; (2) the message list may
  keep a scroll position from a longer thread and look blank.
- **Device check:** alternate GPU and CPU threads at least 20 times, including during generation.

### 134. The thread model bar truncates the model name and does not show the compute configuration
**Status:** **Open: scoped correction proposed** (owner, 2026-12-10). Not implemented in
G22-M2.
**Class:** presentation defect / improvement.

- **Observed:** the thread model bar (`ThreadModelBar`, `components/ThreadModelPicker.tsx`)
  is one truncated line ("Thread model: …"). With long names such as "Qwen3 4B Instruct (2507)
  (GenieX)" the essential part is cut off, and the bar does not reliably say CPU, GPU, NPU or
  hybrid.
- **Wanted:** a dedicated, never-truncated CPU / GPU / NPU / Hybrid indicator; the model name
  may truncate, with full details one tap away. Keep four facts distinct:
  1. the thread's selected configuration;
  2. global default versus thread override;
  3. the runtime and compute currently loaded;
  4. what actually executed each response (already in the message details).
- **Why not in M2:** the bar is drawn only for thread overrides, so a default-routed thread
  has no surface at all. Showing the selected compute needs an asynchronous read of the
  row's saved unit, and showing the loaded state needs engine queries on the chat screen.
  That changes the chat screen beyond M2's model-acquisition scope and cannot be isolated
  cleanly. It is recorded here as its own scoped correction, to be scheduled by the owner
  (`DEVELOPMENT_INDEX.md`).

### Owner performance observations on 0.4.1.1218 (recorded, not established; G29)

- **8.978 s CPU-reported response:** the owner considers this about ten times faster than
  historical CPU experience on this device (1215 llama.rn turns took ~55–63 s, #130). Not a
  representative CPU baseline and **not** evidence of GPU execution (no GenieX row could be
  registered on 1218; A1 failed). Unexplained until G29 records new prompt tokens, restore
  outcome and decode wall time; a prefix-cache hit is one candidate, not a finding.
- **KV reuse reported as 1634 of 1589 tokens:** cached tokens exceed the prompt, which is
  impossible as a reuse fraction. An instrumentation defect in what is reported, kept under
  #130 / G29; not investigated or changed here.

### Build numbers 1216 and 1217 consumed by agent Kotlin compiles (allowed gaps)

To compile the G22-M1 Kotlin without an APK, the agent copied the changed and new native sources
into the existing generated tree (`full` profile) and ran
`:app:compileReleaseKotlin :app:testDebugUnitTest` twice with the project-contained build
environment. The first run failed to compile (a suspend call outside a coroutine in the new
path loader, fixed); the second succeeded. Because the command named `compileReleaseKotlin`,
which is not on the allocator's non-artifact list, each run consumed a number, as the allocator
specifies:
- **1216:** ledger `2026-12-08T21:53:35.155Z`, tasks
  `[":app:compileReleaseKotlin",":app:testDebugUnitTest"]`, commit `125f8ce`, no APK;
- **1217:** ledger `2026-12-08T21:58:40.512Z`, same tasks and commit, no APK.

Nothing was edited, restored or reused. The release outputs in the generated tree (the 1215
APK and its companions) are byte-identical before and after; the only new file is a debug
manifest-merger report. The next official APK will be 1218 or later.

This repeats the 1213 case: the advice recorded there (`:app:testDebugUnitTest` alone for a
non-APK compile) was not followed because the release variant was also wanted. Whether
`compile*Kotlin` should join the non-artifact list stays a G05 question; the allocator was not
changed.

## G22-M2 Q4_0 catalog acquisition with explicit runtime choice — 2026-12-10

Branch `geniex-gguf-lane` (continuing after G22-M1). Approved decisions D-M2-1…5 as
recommended. Plan: `docs/investigations/2026-12-10-g22-m2-plan.md`; implementation and
validation: `docs/reports/2026-12-10-g22-m2-implementation.md`; physical checklist:
`docs/reports/2026-12-10-g22-m2-physical-checklist.md`. **Implemented in source; no APK built
yet.** No native code changed.

- **#103 / #104 (addressed in source, physically unverified):** a Q4_0 catalog entry for Qwen3
  4B Instruct 2507, with an explicit choice at download between llama.cpp and GenieX
  llama.cpp CPU / GPU / HTP / hybrid.
- **Found and fixed during M2 (in source):**
  - **Card identity by repository alone.** With two entries of one repository, both cards
    would have shown the same row. A GGUF added by hand from a catalog repository was also
    hidden behind a card that did not describe it. Cards now own rows by file, metadata
    quantization and catalog provenance. Ambiguous rows stay under Installed.
  - **First-file fallback and digestless fallback** would have let a quantization-specific
    entry download a different file, or a file without a digest. The strict entry refuses
    both. The legacy Q4_K_M entries keep their behaviour.
- **Changed behaviour to note:**
  - in a GenieX build, a chat catalog download requires an explicit runtime choice (D-M2-2),
    enforced in the store as well as the UI;
  - a GenieX choice does not auto-activate the llama.rn row;
  - M1's registration dialog is now the four-unit chooser (D-M2-5).
- **Not done here:** #133 (empty conversation), #134 (thread model bar), G29, G03, G12, G15.

## Recorded during UI modernization Phase 1 — 2026-12-17

### 135. `executeToolCall` defaults to `apiGrounding` when the caller passes none
**Status:** **Open: needs separate investigation.** Pre-existing; found by reading code in the
Phase 0 UI audit. Not changed.

`lib/orchestrator/tool-dispatcher.ts`: the comment says an unattributed dispatch is refused, but a
missing `Grounding` becomes `apiGrounding`, which skips the temporal and utterance checks. #34 was
one caller that omitted it. Whether any current user path still does is **not established**, and no
exploitability is claimed. Triage before module dispatch (UI modernization Phase 5) builds on it.

### 136. Jest fails some tests at default parallelism
**Status:** **Open: needs separate investigation.** Pre-existing; cause not established.

In the Phase 0 baseline at `765af85`, `npx jest` with default workers failed 10 tests in the
`models-activation` and `fallback-profile` suites. Both pass alone, and everything passes with
`--maxWorkers=4`. Use that setting until this is understood.

## Recorded during the build 1222 device check — 2026-12-24

Found on the owner's test phone with build 1222 (`ui-modernization`). Report:
`docs/reports/2026-12-24-ui-device-check-results.md`. Not fixed.

### 137. The local NPU model declines ordinary creative and list requests
**Status:** Open (found 2026-12-24 on 1222). **Class:** model steering; not a Phase 1 regression
(the prompt was not changed in Phase 1). Cause not established.

**Update 2026-12-24 (brief 005, `trip-fixes`):** likely cause found on the PC, not yet proven on the phone: LODNARB's prompt rather than the model. Qwen3 4B 2507, the closest PC stand-in for the phone's model, did not refuse on the PC with or without the prompt, so the phone's refusal itself was not reproduced with that model. Without the system prompt Qwen3 4B 2507, Llama 3.2 3B and Qwen3 1.7B answer every request; with it the two smaller models turn counting into actions or wrap answers in `general_chat`, and one variant reproduced the refusal. The prompt also lists `general_chat` as a JSON tool "for creative requests" while telling the model not to use JSON for them. Fixed in source with one English sentence naming stories, lists and counting as conversation; Italian unchanged. Not yet checked on the NPU bundle. Report: `docs/reports/2026-12-24-trip-fixes-report.md`.

**Update 2026-12-25 (1223, phone):** 9 of 9 story, count and factual requests on the NPU bundle were answered in plain text without a refusal, and a lock-screen story was told. Replies were identical per prompt, so these are not 9 independent samples. Report: `docs/reports/2026-12-25-build-1223-phone-test.md`.

- **Steps:** default routing to `qwen3_4b_instruct_2507` (GenieX, NPU). In a new conversation, send
  "Write a 300-word story about a lighthouse keeper" or "Count from 1 to 200, one number per line".
- **Observed:** a refusal in 5 to 7 s. The model says it is "designed to respond only with structured
  JSON for actions or specific requests" and must decline creative writing, or that counting is
  "outside the scope of my functions".
- **Not affected:** "Explain in detail how a lighthouse works…" got a 365-token answer.
- **Suspected:** the system prompt's tool rules over-steer this model. Not checked on other models.
  A prompt change is also a KV-prefix change (CLAUDE.md §7).

### 138. The chat title runs under the header buttons
**Status:** Open (found 2026-12-24 on 1222). **Class:** layout; whether it predates Phase 1 is not
established.

**Update 2026-12-24:** cause: the header sizes the title as if there were one right-hand button. Fixed in source on `trip-fixes` (ellipsis, tap for the full title in a dialog); not yet seen on a phone.

- **Steps:** open a conversation with a long title.
- **Observed:** the title is drawn under the ⇄ model button and is cut by the + and settings buttons,
  at the normal font and at the largest font. The owner saw the same on a conversation opened from
  the widget.

### 139. The "Workspace" tab label wraps at the largest font
**Status:** Open (found 2026-12-24 on 1222). **Class:** Phase 1 defect (new bottom bar).

**Update 2026-12-24:** fixed in source on `trip-fixes` (one line, shrinks to fit); not yet seen on a phone.

- **Steps:** system font size at its largest (`font_scale` 2.0), Workspace layout.
- **Observed:** the third tab's label is drawn on two lines, "Workspac" / "e". The other labels fit.

### 140. The Message field's placeholder stays English in Italian
**Status:** Open (found 2026-12-24 on 1222). **Class:** pre-existing; incomplete localization.

**Update 2026-12-24:** the placeholder is now the id `chat.input.placeholder` in `lib/strings` (English only, by owner decision). The Italian composer still shows English until translation.

- **Steps:** Manage → Language → Italiano, then open the chat.
- **Observed:** the bar is Italian ("Assistente", "Spazi", "Gestione"), but the field still reads
  "Message...". `components/ChatInput.tsx` has a fixed English placeholder.

### 141. Open chat from the lock screen stops the spoken answer
**Status:** Open (owner observation, 2026-12-24 on 1222). **Class:** not classified; it may be
intended behavior.

**Update 2026-12-24:** cause: LODNARB's own Open chat path called `stopSpeaking()`. Fixed in source on `trip-fixes`: speech continues by default, with a setting to stop it, and an optional sleep/wake-button silence. Native part not compiled or tried on a phone yet.

**Update 2026-12-25 (1223, phone): still open on the lock screen.** The native part compiles. With
"Stop speaking on Open chat" off, Open chat on the lock screen still stopped the voice.
Cause: the fix covers only the unlocked surface (`lib/store/assist-store.ts`). The lock-screen
turn has its own path, `openChat` in `lib/lockscreen/locked-turn.ts`, which calls
`ports.stopSpeaking()` always and never reads the setting. The unlocked surface and the two
settings were not tried.
**Update 2026-12-25:** build 1223 still stopped on the lock screen, which has its own code path. In source on `large-models-writing`: that path reads the setting too, and the app's start after Open chat no longer stops speech when no assistant session is left. Not tried on a phone.

- **Steps:** with the phone locked, ask the assistant something with the assistant button. While the
  answer is being spoken, tap Open chat.
- **Observed:** the chat shows the answer, but the spoken answer stops when Open chat is tapped.

### 142. A late reminder is not announced in the reply (0.4.1.1223)
**Status:** Open (found 2026-12-25 on 1223).

- **Steps:** "Alarms & reminders" not allowed for LODNARB; set a reminder and confirm it.
- **Observed:** the reply says only that the reminder is set. It then arrived 83 s late.
- **Expected:** the reply says it may be late, as `lib/native/reminders.ts` intends.
- **Cause:** the fixed action wording (`outcomeText`) replaces the tool's own message.

### 143. A chat opened from the assistant shows "LODNARB" as its title (0.4.1.1223)
**Status:** Open (owner observation, 2026-12-25 on 1223).

- **Steps:** ask the assistant something, tap Open chat, look at the chat's title.
- **Observed:** the title is the placeholder "LODNARB", although the chat has a request and an answer.
- **Cause (read in the code):** the title is saved, but both Open chat paths load the chat with
  `loadConversation(id, null)` (`lib/assist/open-chat.ts`, `lib/lockscreen/continuation.ts`), and the
  store shows the title it is given instead of the saved one. Opening the chat from the history
  passes the saved title.

### 144. A lock-screen story ends at the assistant's output limit
**Status:** Recorded (owner observation, 2026-12-25 on 1223). **Class:** behavior as built.

Assistant answers are limited by the setting `assist_max_output_tokens` (default 320, choices up to
2048 or a custom value, Settings), so a longer story stops in the middle. The chat opened from it
has a "Cut off" note for this. Smallest way out: raise the setting; no code change is needed.

### 145. Diagnostics calls a conversation's own model unexplained
**Status:** Open, cause found (2026-12-25 on 1223). Display only; the right model runs.

- **Observed:** "SELECTION NOT LOADED · nothing explains it" and "BACKEND MISMATCH" beside a card
  that correctly says the session was loaded for a conversation's own model choice.
- **Cause:** only the "Current model" card is given the thread session (`currentThreadSession()`).
  The stickiness section (`nextTurnRoute` in `lib/llm/fallback-stickiness.ts`) knows only the global
  selection and fallback claims, and `describeLoadedRuntime` (`lib/diagnostics/sections.ts`) compares
  the loaded runtime with the globally selected model.

### 146. A reminder that comes due while the restarted phone is still locked is lost
**Status:** Open (found 2026-12-25 on 1223). **Class:** pre-existing defect.

- **Steps:** set a reminder, restart the phone, unlock it only after the reminder's time.
- **Observed:** no notification, then or later. The log says "will not trigger in the future,
  removing".
- **Cause:** alarms do not survive a restart, and an app is only started after the first unlock.
  `ExpoSchedulingDelegate.setupScheduledNotifications` (expo-notifications) then drops every
  one-time reminder whose time has passed. The same happens when the phone was off at that time.
- **Possible fix:** show such a reminder at once, marked as late, before it is removed.

### 147. "No model loaded" when two callers prepare the NPU at the same time
**Status:** Fixed in source on `large-models-writing` (2026-12-25); not tried on a phone.

- **Observed on 1223:** the first assistant question after a restart, with a conversation on an NPU
  model on screen, was answered "No model loaded". The log said the Qualcomm runtime did not start.
  A minute later the app loaded the same model normally.
- **Cause:** `probeNpuRuntime` marked the probe as done before it had finished. A second caller in
  that moment got "not available", without a reason.
- **Fix:** callers during the probe share it.

### 148. An app without GenieX called NPU bundles "gone" and left deleted models' files behind
**Status:** Fixed in source on `trip-build` (2026-12-27); not tried on a phone.

- **Found** by reading the code of the first public build (10918), before anybody installed it.
- **Cause:** without the bridge, `npuBundleInfo` answers "nothing" and `npuRemoveBundle` does
  nothing. The app took the first for a missing bundle and marked the model faulty, and the second
  for a finished deletion.
- **Fix:** `lib/models/engine-in-build.ts` asks first whether the model's engine is in the app. If
  not, the card and the chat say so and the saved state stays. `lib/models/geniex-files.ts` deletes
  the files the entry recorded, only inside GenieX's model folder, and never one that another entry
  uses. What it cannot vouch for stays, and the app says so.

### 149. An interrupted model download started again from zero
**Status:** Fixed in source on `trip-build` (2026-12-27); not tried on a phone.

- **Cause:** the partial file stayed on disk, but no caller ever asked to continue it, and the entry
  had to be deleted before another try.
- **Fix:** while the app is open, `downloadModel` goes on by itself after a lost connection and stops
  after three tries without a new byte. Then, or after the app was closed, the card offers
  **Continue**. Before anything is appended, the server must say that it continues files and that the
  size is unchanged; the repository must still list the same SHA-256. The finished file is checked
  against that SHA-256 as before. A file without a published SHA-256 starts again from zero.

### 150. A new model loaded by itself on an engine it is too large for
**Status:** Fixed in source on `trip-build` (2026-12-27); not tried on a phone.

- **Cause:** the first installed model was always loaded with llama.cpp, whatever its size. A large
  expert model had to be kept from that by selecting a small model first.
- **Fix:** with no model selected, a new expert model gets its BigMoE entry and starts there, if the
  phone's NPU can run it. Any other model starts only if its file, with all parts, takes at most 60 %
  of the phone's memory (`lib/models/memory-fit.ts`; a choice, not a measurement). Otherwise nothing
  loads, and the card says why and what to use instead. The same rule holds for the model that
  replaces a deleted one and for automatic fallback. "Use this model" still works, after a question.

### 151. Importing a model showed no progress and could not be cancelled
**Status:** Fixed in source on `trip-build` (2026-12-27); not tried on a phone or with a USB stick.

- **Before:** the file was already copied straight from the picker's source, once, but without a
  check of the free space, progress, cancel or a clean-up after an abort.
- **Fix:** `LodnarbModelImportModule` checks the space, copies in 1 MB blocks, hashes on the way and
  reads the copy back. The copy has the ending `.importing` until it is complete; an abort removes
  it, and the next start removes what a killed app left. If the original lies on the phone's own
  storage and Android allows it, LODNARB offers to delete it. For a USB stick, an SD card or a cloud
  file it never does.
- **Note:** a FAT32 stick holds no file of 4 GB or more. exFAT does, if the phone can read it.

### 152. After a cold start the app ignored taps for seconds, then carried them all out
**Status:** Fixed in code, not measured on a phone.

- **Cause (from the code):** `initLlama` in llama.rn lists the processors before it hands the load to
  a worker. The first listing compiles every OpenCL program, on the JS thread that also handles taps.
- **Fix:** `lib/llm/llama-devices.ts` asks for the device list first, which does the same work on a
  worker. Both `initLlama` calls wait for it; a test refuses a call that does not.
- The load at a start waits until the first screen is drawn and the JS thread is free, at most four
  seconds (`lib/navigation/first-screen.ts`). The composer works from the first moment; a message
  sent early waits for the load, with the usual loading line.
- Screens are opened with `router.navigate`, which does nothing when that very screen is already in
  front. A test refuses `router.push`.
- Diagnostics → Startup has a time line: first screen, reacts to taps, first touch, model load begin
  and end, longest pause. The event log keeps one line of these numbers (`start_timeline`), so a bug
  report has them too.

### 153. The keep-alive service could take the app down in the background
**Status:** Fixed in code, not tried on a phone.

- Android restarts the sticky `LodnarbService` by itself and may refuse `startForeground` in the
  background. The exception was not caught. The service now ends itself; the next app start starts
  it again. The router service never enters the foreground and is not affected.

### 154. The message box cut every text at 1,000 characters
**Status:** Fixed in code, not tried on a phone.

- The limit is gone, also for text from the widget (200,000 there, against abuse by other apps).
- From 1,500 characters on, the box shows the tokens and the room that is left (`lib/context/room.ts`
  is the one calculation). A message that does not fit is not sent: the text stays, and the app
  offers to send it without older messages or to move it to a new chat.
- Unsent text is kept per chat (`lib/chat/drafts.ts`), and the box opens on the whole screen.
- A model that can take more context gets "Larger context" there as well. On BigMoE that memory is
  taken off the cache of experts before the engine starts (`contextExtraBytes` in `lib/bigmoe/tuning.ts`).

### 155. A model could only come from Hugging Face or from a file on the phone
**Status:** Added in code, not tried on a phone.

- Models → "Add from an address" (`lib/models/direct-address.ts`, `docs/models-over-usb.md`).
- **Known limit:** the redirect rules are checked just before each start. Expo's downloader itself
  follows redirects, so a server that changes its answer in that moment is not noticed. Android still
  refuses unencrypted traffic to anything but 127.0.0.1.

### 156. The quantization of many model files was "not known"
**Status:** Fixed in code, not tried on a phone.

- `lib/bigmoe/experts.ts` stopped at the vocabulary, but `general.file_type` often stands behind it.
  So GPU modes were grey, taking over a GenieX file was refused, and tested ordinary models were not
  recognised. It now reads on, about 10 MB, and keeps the answer per file (`gguf_facts:…`).
- A file that does not state it: the kind of most weights counts (`fileTypeFromWeights`). That is
  enough for the GPU modes, but not for the list of tested models. If that is unknown too, the
  takeover goes on with a note, and the GPU modes stay off.
- Entries made before are completed when their card is shown or their model is loaded.

### 157. A thinking limit cut the thought, and the model went on thinking in its answer
**Status:** Fixed in code, not tried on a phone.

- The engine ends the thinking at an exact token, in the middle of a word. A model that was not finished
  went on checking itself in the answer until the answer limit.
- LODNARB now ends it after a sentence with a closing one, and has the answer written on from there
  (`docs/CONTEXT-AND-THINKING.md`, "The end at the limit").
- An answer that still contains thinking says so and offers "Write only the final version".

### 158. An answer without an error could not be reported from the chat
**Status:** Fixed in code, not tried on a phone. "Report a problem" is under every answer of a local model.

### 159. A bug report named a context of 4,096 while the engine used 16,384
**Status:** Fixed in code, not tried on a phone. The report took the figure from the model's registry
row; it now asks the engine.

### 160. The NPU needed a second entry, and the engine had a misleading name
**Status:** Changed in code, not tried on a phone.

- Every suitable GGUF now has the NPU modes on its own card, and Automatic uses the NPU for tested and
  expert models (`docs/COMPUTE-MODES.md`, "One entry, two engines"). The texts say "NPU engine
  (Bestagon)"; the code and the saved forms keep `bigmoe`.
- A model on the NPU engine for one conversation or as a fallback: #161.

### 161. The NPU engine could not be used for one chat or as a fallback
**Status:** Changed in code, not tried on a phone.

- The rule came from the first version with one very large model. With GenieX gone, neither chats nor
  fallbacks had an NPU, and a fallback stopped after one step on the CPU.
- Now a chat and the list name any model in any mode, and the list runs to its end
  (`docs/model-execution-planner.md`, "The list of fallbacks").
- A smaller model was recommended only within one family, so an expert model had nothing to fall back
  to. Then the largest model with a smaller file is taken.
- **To look at on a phone:** the change of engine inside an answer, its memory, and the load times.

### 162. Diagnostics said "Built with NPU off" while the NPU engine ran
**Status:** Fixed in code, not tried on a phone.

- That switch is GenieX's, and is now called so. Diagnostics, its report and a bug report list the NPU
  engine (Bestagon), GenieX, GPU and CPU each by itself: built in, usable here, running now
  (`lib/diagnostics/engines.ts`).
- Also: llama.cpp was always called "CPU", also on the GPU; a model that a chat or a fallback ran on
  the app's other engine was reported as "BACKEND MISMATCH"; a fallback to the same model another way
  was not shown as a fallback.

### 163. LODNARB forbade what it only did not recommend
**Status:** Changed in code, not tried on a phone. Table and open rows: `docs/LIMITS.md`.

- Modes, large models, failed comparisons, untested fallbacks and many numbers were walls. Now they are
  offered with a warning, and numbers have an own value under Settings → Limits.
- **To look at on a phone:** an expert model with "NPU only"; the GPU with a quantization it has no code
  for; "not checked" under an answer after "Use anyway".

### 164. An answer was lost when Android closed the app while it was written
**Status:** Changed in code, not tried on a phone. `lib/chat/running-answer.ts`, `lib/diagnostics/app-ends.ts`.

- An answer reached the database only when it was finished. Now it is saved every 3 seconds (Settings →
  Limits) with its thinking. The next start shows what was there, why it ended, and "Continue" or
  "Answer again".
- The app comes back to the chat that was open and to the same place in it. Drafts were saved before.
- Android's reason for each end is counted under Diagnostics → "Ends of the app"; an end for low memory
  is told once. Ends of a merely cached app are only counted.
- Not covered: a spoken answer on the assistant's card. It is still saved when it is finished.

### 165. A chat with more than 50 messages opened with its oldest 50 only
**Status:** Changed in code, not tried on a phone.

- After a restart, or after another chat, the newer messages were missing on screen and in what the model
  was sent. They were always in the database.

### 166. Android closed the app for low memory without any warning from LODNARB
**Status:** Changed in code, not tried on a phone. `docs/LOW-MEMORY.md`.

- LODNARB now watches free memory itself, gives back the search model, and unloads the chat model in good
  time, also after 10 idle minutes in the background. The model stays selected.
- **To look at on a phone:** whether 700 and 300 MB are the right levels, with the NPU engine loaded and
  other apps open.

### 167. "NPU only" with a model larger than the phone's memory froze the whole phone
**Status:** Changed in code, not tried on a phone. The cause is not proven. Do not repeat it on a phone.

- A 21 GB expert model on "NPU only" asked for NPU memory for all of it on a phone with 15.5 GB. The engine
  sets no upper limit, and that memory can neither be swapped out nor taken back. LODNARB only compared
  free memory with a value that did not count it.
- Now the need is worked out before every start (`lib/bigmoe/npu-memory.ts`): grey if it exceeds the phone's
  memory less 3 GB, a warning with figures if it does not fit now. A thread in Kotlin ends the engine when
  memory runs short (`BigMoeGuard`), without waiting for JavaScript.
- A load leaves a mark (`lib/llm/load-mark.ts`). Found at the next start, nothing is loaded by itself and
  LODNARB offers another mode.
- **To check on a phone,** with a small model only: that the guard's limit does not end a load that fits.
- Later idea, not built: expert models on the NPU with the experts on the CPU (`exps=CPU`).

### 168. A changed mode was not used while the model stayed loaded
**Status:** Changed in code, not tried on a phone.

- A turn compared the loaded model with the selected one, but not the mode, so an answer still said
  "NPU + CPU" after "NPU only" was chosen. Now the next message loads the model again.
- **Not cleared up:** why Automatic took NPU + CPU for a 4B model that fits the NPU. It does so after a failed
  comparison with the CPU, or when "NPU + CPU" is the default for all models. The model's card names both.

### 169. Findings on the trip build
**Status:** Changed in code, not tried on a phone.

- The panel with live figures could not be dragged when the finger moved before the first redraw. Values
  that stood still or came and went now show their age. More colours, with own limits.
- The list of fallbacks showed empty groups of GenieX in an app without it. A saved choice stays visible.
- The chat jumped to the end during an answer although the user had scrolled up.
- On screen LODNARB unloaded the model when memory got scarce. Now it warns.

### 170. Memory of the NPU: refusals by guess, and long waits without a word
**Status:** Changed in code (brief 032), not tried on a phone.

- LODNARB refused or asked because little memory was free at that moment, although Android frees more when it
  is needed. Now the engine decides for each request, and its refusals are told in plain words.
- The guard ended a load 1 GB above Android's limit, so a load that fits could be ended. Its limit is now the
  engine's own critical level. **To check on a phone,** with a small model only.

### 171. A version tag publishes an app without the NPU engine
**Status:** Open (found 2026-12-28 by reading the workflows; neither has run on GitHub).

- `release.yml` builds the public profile but has no step for the Bestagon engine; only `public-apk.yml` has. Over
  an app with the engine, the release would take the NPU modes away. Data and models stay.
- Until then use *Public APK* for every app. `release.yml` also uses actions that are not GitHub's own in the job
  that holds the signing key.

### 172. GitHub's machine is shut down while it compiles the app
**Status:** Fixed; a test build passed on GitHub on 2026-12-29 (at least 4.2 GB stayed free, 0.7 GB of swap used).

- **Cause:** memory. The public app compiles llama.rn from source, and llama.rn links with link-time optimisation.
  Linking one of its seven engines takes 2.9 GB (measured on a PC). Ninja starts six jobs at once on GitHub's
  4 cores, about 17 GB on a machine with 16. In the second run free memory fell from 5.3 to 1.8 GB and the 3 GB of
  swap filled up within two minutes, right after the last source file; then the machine was gone. The disk had
  77 GB free. The first run ended at the same point.
- A limit on Gradle's own tasks did not help, because the links are started by ninja.
- **Fix:** `scripts/ci-prepare.sh`, used by both signing workflows: every native project links one library at a time
  (`scripts/ci-native.init.gradle`), and 12 GB of swap as a reserve. What is compiled stays the same.
- `scripts/ci-machine.sh` keeps writing memory and disk into the log every 30 seconds.
- A test build (REMOTE-DEVELOPMENT.md) shows such faults without the key and without an approval.

### 173. The first test build with music stopped after prebuild
**Status:** Fixed; a test build with music passed on GitHub on 2026-12-30 (`3db1ed6`).

- The check of the generated tree took every raised minSdk without GenieX for a leftover. Music needs exactly 27.
  Now that value is required with music, and stays an error without it.
- The tests of the same push failed in a suite that was not at fault: the timer of the startup watch
  (`lib/dev/startup-trace.ts`) outlived the test that started it. The watch can now be ended, and the tests do so.
- The next run stopped within seconds: `fetch-engine.js` loaded the app's plugin, which needs npm packages that the
  engine job does not have. The check is now in `plugins/bigmoe-engine-package.js`, and a test runs the script
  without packages.
- The third run made both engines (compiled and released Bestagon: the same files) and compiled the app, then
  Android's lint refused the backup rules: they excluded areas that their one `include` had already left out.
  The nine lines are gone, the protection is the same. Lint now runs on a PC first (RELEASING.md, "Lint on a PC").

### 174. The Music page of 0.4.1.18273 could not be used
**Status:** Fixed; the buttons, fields and downloads worked on a phone in 0.4.1.18841 (2026-12-30).

- No button had an effect: PTE's dispatcher refuses an action from a control that the template does not declare,
  and the page threw the refusal away. The components now call the host's handlers directly, and a refusal is shown.
- The style, lyrics and score fields were marked sensitive and masked like passwords.
- The page's tests had used a stand-in for the dispatcher. They now press the real buttons through the real one
  (`app/__tests__/music-page-066.test.tsx`).

### 175. The music engine of 0.4.1.18841 ended at the start of every song
**Status:** Fixed; a song was finished, played and another cancelled on a phone in 0.4.1.19055 (2026-12-30).

- The page said that the engine process ended without a result, half a second after "Make song". Android's log:
  `JNI DETECTED ERROR IN APPLICATION: mid == null in call to CallVoidMethodV`, from `StderrCapture::run`.
- `yue2_engine_jni.cpp` finds `LineListener.onLine` by its name and does not check the result. No Kotlin code calls the
  method, so R8 removed it. The AAR's own rule keeps only classes with native methods.
- Two rules in `app.json` keep the method in the interface and in the classes behind it. `public-apk-gate.js` reads the
  finished app's code and refuses one without it; it refuses 18841. The engine's own rule and check belong to YuE2-Android.

### 176. Small display faults on the Music page and the live figures
**Status:** Fixed; the Create tab and the parked tab were seen right on a phone in 0.4.1.19055 (2026-12-30). A greyed-out
Download button was not on screen there.

- The disabled "Download" buttons are blank: white text on white.
- The "Open Models" button and the Seed field with its hint reach past the right edge of their cards.
- The tab of the parked live figures is a blank white strip.

### 177. The chat was locked when no model was selected, and said that there was none
**Status:** Fixed; seen on a phone in 0.4.1.19528 (2026-12-30): with no model selected, a timer was set and a question
got the new notice. The banner for a chat with its own model was not looked at there.

- With models installed but none selected (an explicit "Unload" clears the selection, also for the next start), the chat
  said "No model yet — tap to download one" and the message field was disabled. So timers and other requests that need
  no model could not be typed either. A model chosen for this conversation did not unlock the field at once.
- The field is never locked for want of a model. The banner tells three cases apart: none installed, none selected, and
  this chat's own model, which loads with the next message or a tap. A message that no model can answer says so.

### 178. Songs that write their own score are slow
**Status:** Fixed in YuE2-Android (commit `d4ba331`); measured on a phone in 0.4.1.19678 (2026-12-30).

- The same 20 s song (Q5_K_M, same words and seed), before and after: 13 min 21 s and 2 min 23 s with "Full score", 59 s
  and 45 s with "Off (no ABC score)". Score token 409 ms and 53 ms, music token after a score 232 ms and 61 ms, without
  one 84 ms and 57 ms. The model wrote 1,621 score tokens before and 1,750 after, so the notes differ.
- A song that writes its score loaded the whole output layer. The NPU driver refuses a part of a quantized tensor, so
  that layer ran on the CPU at every token, in the music stage too. Now the score's rows and the music's rows are tensors
  of their own, and all 127 matrix products run on the NPU.
- Writing a score still takes most of the time. The notice in the form ("slow at the moment") is out of date.

### 179. A song's name had the time in UTC
**Status:** Fixed; seen on a phone in 0.4.1.19528 (2026-12-30).

- `defaultSongTitle` (`lib/music/songs.ts`) used the UTC date and hour, so the name could show another day than the
  phone. New songs get the phone's own time; songs that exist keep their names.

### 180. Changing one music sampling value switches "Guided" off for the others
**Status:** Fixed in code; not seen on a phone. Seen on a phone in 0.4.1.19678 (2026-12-30) and in the code.

- With "Guided" or "Score fidelity", a changed value of the music sampling (Top-k 60, for example) makes all the others
  fall back to the values of "Creative": `buildMusicJobRequest` (`lib/music/types.ts`) fills them from
  `semanticCreative`. The song then runs with temperature 1 instead of 0.75. The form shows the "Creative" values as
  defaults in every mode, and nothing says that the mode no longer counts.
- With no changed value the mode's own values are used.

### 181. A message names a "Convert ABC…" button that LODNARB does not have
**Status:** Fixed in code: the button is there now. Seen on a phone in 0.4.1.19678 (2026-12-30).

- "Use score length" with ordinary ABC says to convert it with "Convert ABC…" first. The text comes from YuE2, whose own
  app has that button.

### 182. Old memories were deleted without a word
**Status:** Fixed in code, tested over a real SQLite database; not seen on a phone. In every app up to 0.4.1.19678.

- Every start of the app lowered the confidence of each memory that had not been extracted again for 30 days by 10 %, and
  deleted it at 0.1: gone after 22 starts. Being used in a chat or edited by the owner did not count. Memories at or
  below 0.2 did not reach the prompt before that.
- Nothing fades or deletes memories any more; only the owner does. Age still counts in the order
  (`getTopMemories`, by `last_accessed`). What earlier versions had faded goes back to its full value once, at the first
  start. What they had deleted cannot be brought back.

### 183. Replacing a model file left a moment without any
**Status:** Fixed in code; not seen on a phone.

- The installed file was deleted before the checked download was moved into its place. If the app ended in between, or the
  move failed, there was no model. The move replaces the old file in one step on Android, so it is not deleted first.
- Rare: a download over a file that an installed model uses is refused before it starts (`runDownload`).

### 184. The newest words of an unfinished answer could be lost
**Status:** Fixed in code, tested over a real SQLite database; not seen on a phone.

- When the finished message could not be stored, or the app left the screen, while the text was just being saved, only
  that save was awaited. Words that came after its start were missing. It is saved once more now (`running-answer.ts`).

### 185. A song could start while a picture was being made
**Status:** Fixed in code, tested with both real stores; not seen on a phone. Never in an app that was given out.

- Songs and pictures both use the NPU, and only pictures claimed it. Now each claims it before the chat is put away and
  gives it back when the chat is back (`lib/engine-modules/npu-guard.ts`). A song is refused with the reason while a
  picture is made; a queued song waits and starts by itself. A picture is refused while a song runs or the queue is about
  to start one. Paused and finished songs, and a queue that is held or waits for the phone to cool, do not block pictures.
- Found with it: when the chat could not be put away for a queued song, giving the engine back started the next try at
  once, without end. The queue tries again at its next own check instead.

### 186. The song queue said that it waits for the phone to cool when it did not
**Status:** Fixed in code, tests pass; not seen on a phone. Seen on a phone in 0.4.1.24864 (2027-01-01).

- "Waiting for the phone to cool" was the text for every case without another reason, also at 28 °C while another song was
  being made. It now says that the songs wait for their turn, and names the heat only when the phone is hot.
- A pause puts the queue on hold, and the page did not learn it: the button still said "Hold queue", and nothing showed that
  the queue would not go on. The page now reads the queue again after every song, so "Queue is on hold." and the button to
  let it go on appear at once.

### 187. The public check looked for forbidden code only in files named .dex
**Status:** Fixed; tested with made-up files. No app is known that it let through.

- Android code under another name, also inside an archive in the app, was not searched for GenieX classes and LODNARB's NPU
  bridge. The check now knows code by its header as well as by its name.

### 188. A line of an error message could get into an automatic bug report
**Status:** Fixed in code, tested; not seen on a phone.

- Automatic reports keep the places in the code and leave out the error's words. Every line that began with "at " counted as
  a place, so a second line of a message could stay in. The message is now cut off first, and a line counts only with a file
  or address, a line and a column. Reports leave the phone only when the user shares them.

### 189. A repaired song was saved as MP3, and the song list named the wrong depth
**Status:** Fixed; seen on a phone in 0.4.1.25698 (2027-01-02): a FLAC song got a FLAC ending, and the list says FLAC24. Seen on a phone in 0.4.1.24864 (2027-01-01).

- "Fix" and "New ending" gave the engine no format, so a FLAC song got its new version as MP3. They now use the format that
  the song's file has. The original song was never changed.
- The list called every FLAC "FLAC16" and every WAV 16 bit, because it looked only at the file's ending. The depth now
  comes from the file's first bytes. Songs that are already in the list keep their old label.

### 190. The models for scores from recordings were called "Backbone (choose one)"
**Status:** Fixed in code; not seen on a phone. Seen on a phone in 0.4.1.24864 (2027-01-01).

### 191. No module could be installed
**Status:** Fixed; seen on a phone in 0.4.1.25698 (2027-01-02): install, second version, back to the first, remove.

- Every install ended with "Module check failed … makeDirectoryAsync … isn't writable". Modules live in `no_backup`, and
  Expo's file library creates nothing outside `files` and `cache`. The earlier tests replaced that library, so none saw it.
- Moving a module to its place and noting which version is in use now happen in native code, like the other module files.

### 192. Removing a module named one version and removed them all
**Status:** Fixed; seen on a phone in 0.4.1.27332 with one version installed (2027-01-02). First seen in 0.4.1.25698.

- Remove is meant to take every version. The question now names them all.

### 193. While a picture is made, the page says "denoise (298/298)"
**Status:** Fixed in version 0.1.1 of the image module, seen on a phone (2027-01-02). It was never a fault of the app.

- While its models load, the module reports the loaded parts as picture steps, so the progress looks finished at the start.

### 194. The Images page shows a memory warning in raw bytes, and keeps it
**Status:** Fixed; seen on a phone in 0.4.1.27332 (2027-01-02). First seen in 0.4.1.25698; the pictures were made all the same.

- With a chat model loaded, the page says "Projected reclaimable free 43823104 B below soft floor+headroom …". It should be
  one plain sentence. It also stays on the page after the picture, and under the next message.
- Fix: the page says "Memory is low (… free)" while the picture is made, and clears it at the end. Without a figure from
  the phone it says nothing.
- Of the same kind, fixed in code: a source that answered with an empty catalog said "Not checked yet (offline)".

### 195. "Check for modules" waits long without internet when a VPN is on
**Status:** Open, small. Seen on a phone in 0.4.1.27332 (2027-01-02).

- In airplane mode the page said "Checking…" for about 86 seconds and then "The server took too long to respond", not
  that the phone is offline. The date of the last check stayed, as it should.
- With a VPN on, the phone still reports a network, so each of the server's four addresses is tried for 20 seconds
  (`ModuleFileInstaller.openValidatedConnection`). One limit for all of them together would do.

### 196. Small faults in the look of the chat
**Status:** Open, small. Seen on a phone in 0.4.1.27332 (2027-01-02).

- In the opened details of an answer the row with the prompt tokens is squeezed into a very narrow column.
- "Copy" and "Close" in the window for selecting text are not quite at the same height.

### 197. With two image modules the user cannot choose one
**Status:** Open; built on the branch for module actions (docs/plans/module-actions.md). Seen on a phone in 0.4.1.27332 (2027-01-02).

- The Images page takes the first image module. To use the other one, the first must be removed, and its models go with it.

### 198. Without lyrics the music page expects a song of 30 seconds
**Status:** Open, small. Seen on a phone in 0.4.1.27332 (2027-01-02).

- The form said "Likely about 0:30 (0 words)". The song became 4:25 long and took almost 24 minutes, because the engine writes its
  own score first. Without words and without a score the length is not known; the page should say that.
- The check before the start still says "Lyrics are empty; for a song without words use an instrumental workflow". Empty lyrics are allowed now; the text comes from YuE2.

### 199. The window for converting a score cuts off its choices and hides its result
**Status:** Open. Seen on a phone with a larger font (1.15) in 0.4.1.27332 (2027-01-02).

- The choices stand in rows that do not wrap: "Instrumental" is cut off at the left and "Best effort" is not there at all.
- The result of "Convert" gets almost no height, so nobody can read whether it worked. Converting and "Apply to Score" do work.

## Existing parked issues

### 19. Ambiguous world-time follow-up can fall into old chat
**Status:** Parked

### 20. Back / Done during generation is intermittent
**Status:** Parked

### 21. Removing model A while model B is activating may unload B
**Status:** Parked / known race
