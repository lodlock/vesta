# Vesta — Bug / Investigation Backlog

_Last updated: 2026-09-22_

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
**Status:** Historical/intermittent reproduction — needs audit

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
**Status:** Fixed in commit `384dcf9` — device validated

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

**Desired:** audit the definition and the label of every token figure on the diagnostics/metadata surfaces, and either report them against a common basis or name them for what the runtime actually measures. Do not clamp the display to hide the disagreement.

## Model management / downloads

### 18. Original (CPU/GGUF) model downloader cannot resume an interrupted download
**Status:** Confirmed

Qwen3 1.7B CPU download failed repeatedly between roughly 40–80%, requiring a complete restart each time. The ninth attempt succeeded.

A resume token exists for a **user-initiated pause**, but a transfer that fails on its own does not continue from the bytes already on disk the way the GenieX hub pull does (`download-retry.ts` keeps and continues partials).

**Desired:** resumable recovery from failure on the GGUF path — continue from the partial file, with integrity verification still gating the promote step.

## Existing parked issues

### 19. Ambiguous world-time follow-up can fall into old chat
**Status:** Parked

### 20. Back / Done during generation is intermittent
**Status:** Parked

### 21. Removing model A while model B is activating may unload B
**Status:** Parked / known race
