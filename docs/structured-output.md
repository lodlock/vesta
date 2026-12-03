# Structured output: the three channels, and what may be shown

**Current.** How one generation's raw text becomes a reasoning block, a tool
call and a chat answer — and why those are three channels rather than one
string with rules applied to it in several places.

Source of truth: `apps/mobile/lib/orchestrator/output-channels.ts` (pure),
`response-parser.ts`, `tool-loop.ts`, `turn-trace.ts`, and the branch logic in
`orchestrator.runTurn`.

---

## 1. The three channels

| Channel | What it is | May it be shown as the assistant's answer? |
|---|---|---|
| **reasoning** | The model's own thinking, delimited by a marker pair the model's format publishes (`THINKING_MARKER_PAIRS`) | Only inside the Thinking block, and only where LODNARB's policy allows reasoning at all |
| **protocol** | The structured tool-call payload | **Never.** Not complete, not partial, not fenced |
| **prose** | What is left | Yes. This is the only channel that becomes ordinary assistant text |

`classifyOutput(raw)` returns all three plus two composites:

- `visible` — reasoning removed, payload **intact**. What a parser wants, and
  what `stripThinkTags` returns.
- `display` — the raw text with the payload's span removed and **nothing else
  touched**. What a persisted message should carry: reasoning markup survives
  byte-for-byte, because the Thinking UI and `observedThinkingBlock` both read
  it back out of stored content.

It is a pure function of accumulated text. Call it on every prefix of a stream
and it never puts payload bytes in `prose`.

---

## 2. Classify up front; never show and then erase

The rule: **a span that could still be protocol is withheld from prose until it
is decided.**

This replaced an arrangement with no protocol channel at all. `StreamingBubble`
rendered the accumulated raw text with a display-only think split, and
`onStreamReset` — which wipes the bubble — is called on only two paths (the
read/query loop and the malformed-JSON retry). So:

- an ordinary `set_alarm` streamed `{"tool":"set_alarm","parameters":{"time":"07:`
  into the chat bubble character by character, and left it there until the
  final message replaced it;
- a reasoning turn showed a literal `<think>` for as long as the block stayed
  open, which while streaming is **every** reasoning turn until the close tag
  arrives. That is `docs/BUGS.md` #6, and it is why it reproduced
  "intermittently".

Both are closed by classification rather than by more reset calls, because a
reset is a race with rendering and classification is not.

### What opens a candidate

A `{` that begins the visible text or begins a line, optionally behind a
` ``` ` / ` ```json ` fence — the three shapes a model actually emits a call
in. Deliberately **not** "anywhere a `{` appears": a brace inside a sentence is
prose, and withholding the rest of a sentence because it mentioned one would be
a new way to lose the user's answer. A complete payload at the end of a
sentence is still found, by the same balanced scan `parseResponse` uses, so the
two cannot disagree about the same bytes.

### What a candidate resolves to

| Candidate | Verdict |
|---|---|
| complete · parses · is a tool call | **protocol**, with the normalized call |
| complete · parses · **not** a tool call | ordinary JSON **prose**, preserved, and the scan continues past it |
| complete · does not parse · carries a `"tool"` key | **protocol**, defect `unparseable` |
| complete · does not parse · no `"tool"` key | prose; the scan continues |
| **incomplete** (never closed) | **protocol**, defect `incomplete`, withheld. `toolKeySeen` says whether a tool key had arrived |

`toolKeySeen` is the only honest separator between a truncated **tool call** and
a truncated **JSON blob**, and the orchestrator branches on it: with a tool key
the correction retry runs; without one there is no evidence a call was
attempted, so the turn says the reply was cut off and generates nothing more.

An incomplete candidate is withheld **even without a tool key**, because the
alternative is the EOS-during-partial-JSON leak. The cost is narrow and stated:
a turn whose ordinary JSON answer was truncated by the token limit now reports
that it was cut off instead of showing the fragment.

### Reasoning, and the case that leaked

| Shape | Read as |
|---|---|
| `<think>…</think>` | the block is the inside |
| orphan **close** | everything up to the last close tag is reasoning (long-standing `stripThinkTags` behaviour) |
| orphan **open** | everything after the opener is reasoning, and there is no answer yet |

The third fell through untouched before, returning the whole string as content.

### Where the block LIVES after the turn completes (#64, #67)

Separating the channels is not the same as keeping them. `display` — the raw
text with the payload's span removed — is what a **prose** turn persists, so
its reasoning markup survives byte-for-byte and `ChatBubble` finds the block in
`content`. Every other render source replaces that text:

| Render source | Visible text | Where the reasoning was |
|---|---|---|
| `model-prose` | the raw text | **in `content`** |
| `tool-result` | the tool's confirmation or its result | the streaming buffer only |
| `tool-confirmation` | the proposal's own sentence | the streaming buffer only |
| `guard-refusal` | `lib/guards/`'s sentence | the streaming buffer only |
| `loop-protection` | the ledger's sentence | the streaming buffer only |
| `protocol-failure` | "the reply was cut off" | the streaming buffer only |

So the block the user watched stream was discarded the moment the buffer was
cleared. Physically observed on a QAIRT `general_chat` turn: 766 characters of
reasoning, protocol hidden, tool executed, `general chat ✓` rendered, Thinking
block gone.

`Message.reasoning` is the fix, and it is **presentation state, not a channel**:

* the orchestrator tracks `renderedReasoning` beside `renderSource` — the two
  are decided by the same pass at the same point — and attaches it only where
  `renderSource !== "model-prose"`, because a prose turn would otherwise draw
  the block twice;
* it is the reasoning TEXT, marker-free, capped at
  `MAX_RETAINED_REASONING_CHARS` (4000). A collapsible block, not a transcript;
* it is a **sibling of `content`**, on the terms `Message.failure` and
  `Message.generation` already are, so §7's rule holds unchanged: every path
  that turns messages into a prompt reads `content`, and reasoning replayed
  into history (#54) is not widened by one byte;
* it IS **persisted**, in `messages.reasoning` (migration 14). The first
  version of this fix held it in memory only, on the argument that a migration
  whose content is raw chain-of-thought is a decision about storing reasoning;
  the device settled it the other way (`docs/BUGS.md` #67). Two reasons. A
  block that is there until you navigate away and then gone is worse than one
  never offered — physically observed, 986 characters, QAIRT Qwen3 0.6B. And
  the decision to store reasoning had already been taken: the `model-prose` row
  of the table above persists its markers inside `content`, so this column stops
  the OTHER five rows being exceptions rather than introducing anything new.
  A prose turn still stores NULL here; absent stays absent, and an empty block
  has one representation.

`ChatBubble` prefers the block `content` carries itself and falls back to the
sibling, so there is one Thinking UI and it stays collapsible.

---

## 3. Per-backend pipeline: the matrix

Read off the code, not the design. The important result is the **last column**:
the raw text differs in what it contains, never in how it has to be read, so one
classifier serves all three lanes and there is nowhere to add a per-lane case.

| | `qualcomm_npu` (QAIRT) | `geniex_llama_cpp` | `llama_cpp` (llama.rn) |
|---|---|---|---|
| token stream | `onNpuToken` device event per token, raw | the same bridge and event | llama.rn `TokenData.token`, raw |
| are `<think>` delimiters literal in the stream? | **yes** | **yes** | **yes** |
| reasoning and payload share one stream | yes | yes | yes |
| `BackendGenerateResult.content` | `result.text` — **no** reasoning filtering | `result.text` — no filtering | llama.rn's `result.content`, reasoning-filtered when it recognises the format |
| `reasoningContent` | `""` | `""` | `result.reasoning_content` — **plumbed into `CompletionResult` and consumed by nothing** |
| thinking switch | `applyChatTemplate(..., enableThinking, ...)`, `attested: false` | same, `attested: false` | `enable_thinking` template variable, `attested: true` |
| prompt per turn | tail only after turn 1 | tail only after turn 1 | the full array, every call |
| repetition penalty reaches it | **no** | **no** | yes — `penaltyRepeat: 1.1`, `penaltyLastN: 256` |
| stop sequences reach it | **no** | **no** | yes (`stop`) |
| parser / channel path | identical | identical | identical |

Two facts in that table are findings rather than design:

1. **`reasoningContent` is dead.** llama.rn reports a separated reasoning
   channel and LODNARB plumbs it as far as `CompletionResult.reasoningContent`,
   then reads it nowhere. LODNARB re-derives reasoning from the raw text instead.
   That is not wrong — one classifier across three lanes is the point, and two
   of them report nothing — but the field should either be used as a
   cross-check on llama.rn or dropped, not left as an unread claim.
2. **No anti-loop sampler control reaches the GenieX lanes.** See §5.

---

## 4. Which branch the orchestrator takes

One classification per pass, reused by the parse decision, the rendered text
and the trace. Reading the same bytes with three predicates in three places is
how they came to be prose in one and protocol in another.

```
channels = classifyOutput(raw)
  protocol.call                        → handleToolCall        (tool path)
  protocol incomplete, no tool key     → "the reply was cut off"  (NO retry)
  protocol defect (any other)          → correction retry, once
  otherwise                            → prose: content = channels.display
```

`handleToolCall` in order: the admission guard (`lib/guards`) → the loop ledger
→ read/query loop, or the confirm gate (with the contact screen), or dispatch.
Every one of those outcomes is recorded on the pass.

**`general_chat` is not special.** It parses through the same channel, is
admitted by the same ledger, dispatches through the same `dispatchToolCall`, and
is traced identically. Its `message` field becoming visible prose is the tool's
own schema, not an exception to the channel rules.

### Failure behaviour

- A malformed or incomplete payload **never** becomes a successful tool call,
  and `asToolCall` repairs exactly four things (§6) and nothing else.
- A payload with protocol intent is **not** silently shown as prose. It gets the
  correction retry or an honest "cut off" sentence.
- Genuinely ordinary JSON is **preserved as prose**, and the distinction is the
  `"tool"` key plus a successful `asToolCall` — stated in §2's table rather than
  left to a heuristic.
- The raw bytes stay in the turn trace (bounded, process-local) so the evidence
  survives the honest failure.

---

## 5. Tool-loop policy

`lib/orchestrator/tool-loop.ts`. Pure and **backend-neutral by construction**:
the inputs are a tool name, arguments and a raw fingerprint, and there is
nowhere to pass a lane. That matters because the loop was observed on one lane
(`docs/BUGS.md` #3) and a rule written against it would not have protected the
others.

One ledger per logical user turn.

| Rule | Fires when | Result |
|---|---|---|
| `repeat-in-turn` | the same tool with the same normalized arguments is admitted twice in one turn | refused, with the fingerprint |
| `hop-limit` | `MAX_TOOL_HOPS_PER_TURN` (2) dispatches have already been admitted | refused |
| `identical-payload` | a pass produces raw output byte-identical to an earlier pass this turn | the retry stops and says so |

What it must never do, and is tested not to: refuse the same tool with
**different** arguments (a timer and its earlier warning are one request), or
refuse the same call on a **later** turn (the ledger is per turn). A call the
admission guard already refused does not consume a hop.

The fingerprint sorts object keys at every depth, because key order is a
property of how a model serialized JSON and not of what the call does.

### The two different loops, and which one this bounds

- **Between generations, inside one turn** — bounded here, deterministically.
- **Inside a single generation** — degenerate decoding that re-processes the
  same material until the token limit or a failure ends it. Per-turn accounting
  cannot see inside one `generate` call. The control for that is the sampler's
  repetition penalty, and `DEFAULT_GENERATE`'s `penaltyRepeat: 1.1` reaches
  **llama.rn only**: `BackendGenerateOptions` carries no penalty field,
  `NpuGenerateOptions` has none, and `LodnarbNpuModule.generate` builds
  `SamplerConfig()` with `temperature` and `topP` alone. Closing that half is a
  bridge + Kotlin change and needs confirmation that GenieX's `SamplerConfig`
  exposes a repetition penalty at all — the AAR is not vendored, so it cannot
  be checked from this repository.

### BUGS #47, stated honestly

The retry appends `{ role: "assistant", content: raw.slice(0, 800) }` so a
runaway first attempt cannot re-seed itself. On llama.rn, handed the whole array
every call, that works. On both GenieX lanes the incremental template renders
only the messages **after** the last assistant turn, so the truncated copy is
never sent and the model is still attending to the full bad output resident in
its KV.

The cap is therefore still a no-op on those two lanes, and this milestone did
**not** fix that — a correct fix is a reset plus a full re-render, which belongs
to the session-state-parity work (#44–#46). What changed is that the lanes are
no longer unprotected: `identical-payload` notices that the correction changed
nothing and stops, on every lane, and says that is why.

---

## 6. Parser hardening

`asToolCall` (in `output-channels.ts`) is the one normalization boundary every
parse route passes through. It repairs exactly four things:

- `tool` must be a non-empty **string**, or it is not a tool call;
- `parameters` absent, `null`, a non-object or an **array** becomes `{}` — the
  honest reading of "the model named a tool and supplied no arguments"
  (`docs/BUGS.md` #40);
- a top-level **array** is not a tool call;
- `message` is kept only when it is a string.

Everything else survives intact and is refused downstream **by name**: an
unknown tool (`validateParams` → `Unknown tool: …`), a wrongly-typed argument, a
schema-invalid value, a bad format. Repairing those here would hide what the
model actually emitted from the only layer that reports it.

Covered and tested: missing tool name · unknown tool name · parameters omitted
/ null / wrong type / empty / array · markdown fences · multiple JSON objects ·
prose before and after the payload · truncated JSON · a valid JSON object that
is **not** a tool call · a nested `"tool"` key.

Duplicate keys are `JSON.parse`'s own last-wins, and nothing here depends on
which wins: the normalized call is what is dispatched and it is what the trace
records.

---

## 7. What goes back into model history

`orchestrator.runTurn` replays, per stored assistant message:

- `content` verbatim, plus `\n[Tool: <name> → success|failed: <error>]` when the
  message has both a `toolCall` and a `toolResult`;
- a `Message.failure` bubble is **skipped** — LODNARB's own record of a turn that
  produced no answer is not model output and is not replayed as one.

Two consequences worth knowing:

1. **For a tool turn, `content` is the confirmation sentence**, so the payload
   itself never enters history. Good — but the reasoning that preceded it does
   not either, which is `docs/BUGS.md` #7 (reasoning lost across a tool
   boundary) and is **not** fixed here.
2. **For a prose turn, `content` keeps the reasoning markup**, so `<think>…
   </think>` is replayed to the model on every later turn. Upstream templates
   strip prior reasoning; LODNARB sends plain strings, so it does not. Stripping
   it would be pure and would stay replay-stable, but it changes the KV prefix
   of every existing conversation once — a prompt-stability decision, recorded
   here rather than taken as a side effect.

The read/query follow-up and the correction retry append **synthetic** turns
that are never persisted, so neither can drift from the displayed history.

---

## 8. Diagnostics

Diagnostics → *Recent turns (raw → parsed → rendered)*. Process-local, never
persisted, never reaching the model (`turn-trace-isolation.test.ts`).

Per turn: the reasoning status of the loaded model (status, meaning, evidence
source, user-controllable, switch sent, seen reasoning before), and what LODNARB
asked the runtime about reasoning this turn — `on`, `off`, or **nothing was
sent** and the model's own template default stood, which is a different fact.

Per pass: raw fingerprint and length · reasoning detected, its size, its marker,
and whether the block closed · the payload's state (`none` / `complete` /
`incomplete` / `unparseable`) and size · prose size · **payload hidden from
ordinary prose** · the parse · the tool name, its argument fingerprint, its hop
number, the loop verdict and the execution outcome · the session scope · tokens.

Per turn's rendering: which **channel** the text came from — `model-prose`,
`tool-result`, `tool-confirmation`, `guard-refusal`, `loop-protection`,
`protocol-failure`, `deterministic`, `router-lane`, `no-model`, `turn-failure`.
`OrchestratorResponse.type` cannot answer that: `{ type: "text" }` is model
prose on one path and a refusal sentence LODNARB wrote on three others.

**No raw chain-of-thought is recorded for diagnostics.** The channel record
keeps a boolean, a character count and the marker name — enough for "did it
reason", "how much" and "was the payload hidden". (`rawPreview` is a different,
pre-existing field: the raw bytes, bounded, which is what "raw → parsed →
rendered" means.)

---

## 9. Files

| File | What it is |
|---|---|
| `lib/orchestrator/output-channels.ts` | **Pure.** The three channels, the candidate rules, the spans, and `asToolCall` |
| `lib/orchestrator/response-parser.ts` | `parseResponse`'s three routes, unchanged; `stripThinkTags` and `looksLikeToolAttempt` over the channels |
| `lib/orchestrator/tool-loop.ts` | **Pure.** The per-turn ledger, the fingerprint, the three rules, the user sentence |
| `lib/orchestrator/turn-trace.ts` | The per-pass channel and tool records, and the render source |
| `lib/diagnostics/turn-trace-report.ts` | The section, and the loaded model's reasoning status |
| `components/ChatBubble.tsx` | `splitReasoning` for both the live stream and a stored message; `Message.reasoning` as the fallback block; the payload notice |
| `lib/orchestrator/types.ts` | `WithRetainedReasoning`, `MAX_RETAINED_REASONING_CHARS` and `Message.reasoning` |
| `lib/orchestrator/__tests__/retained-reasoning.test.ts` | The retained block: tool turn, confirm card, prose turn, the bound, and the two prompt-isolation claims |
| `lib/orchestrator/__tests__/output-channels.test.ts` | The channels, the per-prefix no-leak property, and agreement with `parseResponse` |
| `lib/orchestrator/__tests__/structured-output-pipeline.test.ts` | The pipeline end to end through `processMessage` |
| `lib/orchestrator/__tests__/tool-loop.test.ts` | The ledger: what it refuses, and what it must never refuse |
