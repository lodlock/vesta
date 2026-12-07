# Conversation execution policy: when an imperative is a real-world command

**Status:** PLANNED — investigation and proposed sequence only; the policy itself is not
implemented. Owner review needed (§9): E-1 approved 2026-12-07 and #119 (step 1) is fixed in
source on `scheduling-intent-admission`, as is #120 (polite requests); E-2…E-7 are still open.
Optional action suggestions (§10) were added 2026-12-07 as a PLANNED part of this track. The four-mode architecture is
the owner's preferred direction. **Date:** 2026-12-06, updated 2026-12-07. **Goal:** G11
(execution pipeline and profiles), new milestone track G11-EP. **Related:** BUGS #119 (parser
intent admission, fixed in source), #120 (polite question-shaped requests, fixed in source), #118 (refusal
wording, fixed in source), G23, G10 (MCP), G26 (presets).

**Requirements the eventual system must meet (owner, 2026-12-07):**
- roleplay and fictional dialogue never execute a real-world action implicitly;
- an explicit real-world request is possible inside fiction where the thread and profile permit
  it;
- a profile restriction cannot be bypassed by a thread override;
- enforcement in host code (deterministic interception, authority, router lane, admission,
  dispatch), never in the system prompt; fast deterministic handling of clear commands is kept
  in `assistant_first`.

## 1. Finding

Physical, APK 1212, ordinary thread chat: the owner wrote "wake me up in the afternoon, babe"
and got the deterministic "What time should I set it for?".

In an assistant conversation that is a correct reading: it is an imperative scheduling command
with a missing time. In a roleplay, a piece of fiction or a dialogue someone is drafting, the
identical sentence is a character's line and nobody wants a device alarm. The parser cannot
tell those apart from the words, and it should not try:

- **Affectionate language is not evidence of fiction.** "babe" appears in real requests to
  assistants as often as in roleplay. A heuristic on it would be wrong both ways.
- **Imperative grammar is not authority in every context.** In fiction, "wake me up at six" is
  dialogue.

The difference is a property of the **conversation**, which the user can state. Today they have
no way to state it. The parser defects that do not depend on context are recorded separately as
#119: past-tense narrative, quoted commands, statements about alarms, and bare nouns. Those are
wrong in every conversation.

## 2. What exists today and is reusable

| Mechanism | Where | What it gives the execution policy |
|---|---|---|
| Lock-screen policy | `lib/lockscreen/policy.ts`, `lockAdmission`, `LockGate` | The template. A per-capability **default, floor and implemented set**; a user override may only tighten, or relax down to the floor; an unknown or unimplemented value resolves to the next stricter one. It is resolved from LODNARB's own tool classification, never from model text. It is applied both as a deterministic layer (`lock_policy`) and at the dispatch boundary, which is the two-point enforcement this needs. |
| Thread routing override | `conversations.routing_override`, `lib/models/thread-routing.ts` | The per-thread pattern: a durable column, where absent means inherit; set and cleared only by an explicit user choice; covered by the conversation-row lifecycle rules (an override alone keeps a draft row). |
| Frontier resolver overlay | `lib/frontier/resolver.ts` | Tri-state inheritance (`inherit` is an absent key), merged in one resolver, so callers never merge layers themselves. This is the shape for global → profile → thread. |
| Scheduling authority | `lib/scheduling/authority.ts` | A branded authority that only the parser can issue. Policy becomes one more precondition of issuing it. |
| Single dispatch boundary | `lib/orchestrator/tool-dispatcher.ts` `dispatchToolCall` | Every route reaches the device through it: deterministic, router, model, confirmation, lock-screen, and inbound MCP (`lib/mcp/mcp-tools.ts`). Final admission belongs here. |
| Deterministic layer order | `tryDeterministicAnswer`: abandonment → provider handoff → lock policy → scheduling → world time | The interception point. The policy is consulted before the scheduling and handoff layers, which is where "do not intercept" takes effect. |
| Producer record | `lib/orchestrator/message-producer.ts` | `action.refusal` (added for #118) carries a rule, so a policy refusal is recorded and attributed like any other. |
| Slash-command catalog | `lib/chat/slash-commands.ts` | A composer-side catalog with an explicit recognizer, which is the precedent for an explicit "do this for real" form. |
| Confirmation setting | `confirm_destructive_actions`, `toolRequiresConfirmation` | Stays orthogonal. A confirmation is never a substitute for a policy decision (CLAUDE.md §6). |

No system-prompt mechanism is reused. The policy must hold even when the model ignores its
prompt, so it is enforced in host code.

## 3. Requirements (owner, 2026-12-06)

1. An **inherited profile execution policy**, with **per-thread overrides**.
2. Modes:
   - **assistant-first**
   - **conversation-first**
   - **roleplay/fiction**, with no implicit real-world actions
   - **conversation-only**, prohibiting real-world action execution
3. An **explicit way to request a real-world action inside a fictional conversation**, where the
   policy permits it.
4. The policy applies **before deterministic interception and at final action admission**, not
   only through an editable system prompt.
5. Clearly intended real-world commands keep their fast deterministic handling.
6. No inference from affectionate language. Imperative grammar alone is not authority in every
   context.
7. Tests run identical utterances in assistant, conversational and fictional contexts. They
   cover quoted commands, hypotheticals, valid pending clarifications, topic changes and
   cancellation.
8. It eventually covers custom deterministic rules, Tasker, MCP and other integrations, not
   only scheduling.
9. It is not part of the #118 correction, and it is not a profile or routing redesign.

## 4. Proposed model

```ts
type ExecutionMode = "assistant_first" | "conversation_first" | "fiction" | "conversation_only";
```

Each mode answers three questions. The lock policy also keeps capabilities apart, because one
mode can treat a timer and a read-only clock question differently.

| Mode | Deterministic interception of an implicit command | Model- or router-proposed real-world action | Explicit invocation |
|---|---|---|---|
| `assistant_first` (today's behaviour, default) | Yes, as now (after the #119 fixes) | Admitted only with parser authority, as now | Accepted (redundant) |
| `conversation_first` | Only high-confidence affirmative commands addressed to the assistant: a leading imperative with a complete value and no narrative, quotation or hypothetical marker. Anything needing a clarification goes to the model as conversation, with no clarification held. | Admitted only with parser authority. Confirmation is forced, whatever the global setting. | Accepted |
| `fiction` | **None.** No scheduling, handoff or custom-rule interception. Read-only deterministic answers (world time) stay available only if the owner wants it (decision E-4). | **Refused** with a new refusal basis, `execution-policy`. The model may write any dialogue. | Accepted if the thread's policy allows it (default yes). |
| `conversation_only` | None | Refused | **Refused.** No real-world action from this thread at all. |

**Explicit invocation.** A reserved form that is unambiguous in any language and can never
occur in dialogue by accident. The proposal is a composer command, `/do …` (`/fai …` in
Italian), recognized by its own parser and offered through the slash-command catalog. The text
after it is then handled exactly as in `assistant_first`: the same parser, authority, grounding,
admission, confirmation and dispatch. It grants nothing beyond what an `assistant_first` thread
would; it only lifts the mode's suppression for that one message. A spoken equivalent, a wake
phrase such as "LODNARB, …", is a later option (decision E-3).

**Resolution.** `global default → profile (once G11 defines one) → thread override`, merged by
one pure resolver in the shape of the frontier overlay. Absent means inherit. As with the lock
policy, a profile may declare a **ceiling**. For example, a profile marked `conversation_only`
cannot have a thread relaxed to `assistant_first` without changing the profile. An unknown or
unreadable stored value resolves to the **stricter** neighbour, never to `assistant_first`.

**Enforcement points.** All are host-side and none reads model text.

| # | Point | Effect |
|---|---|---|
| P1 | `tryDeterministicAnswer`, before the provider-handoff, scheduling and (later) custom-rule layers | Suppresses interception per mode. A suppressed turn goes to the model as conversation and holds no clarification. |
| P2 | `schedulingAuthorityForTurn` (and future per-integration authorities) | Under `fiction` or `conversation_only`, no authority is issued without explicit invocation. |
| P3 | The router lane | Skipped in the modes that cannot act, so a router cannot turn dialogue into a proposal. |
| P4 | Orchestrator admission before the confirm gate | Refusal rule `execution-policy`, recorded in the producer record and worded truthfully, e.g. "This conversation is set to fiction, so I don't perform real actions here. Use /do to ask for one." |
| P5 | `dispatchToolCall` | The final line, carried in the dispatch context the way `LockGate` is. Every route stops here: deterministic, router, model, confirmation, MCP inbound, and future Tasker/custom rules. |

**The policy only narrows.** No mode widens grounding or admission, or creates authority. So
adding it is a new or widened refusal and does not bump `ROUTER_ADMISSION_POLICY_VERSION`
(CLAUDE.md §8).

**Pending state.** Changing a thread's mode drops that thread's pending clarification.
`fiction` and `conversation_only` never hold one.

## 5. Relation to #119

#119 is the precondition, and it applies in **every** mode. A narrative, past-tense, quoted or
noun-only utterance must not become an action or a clarification even in `assistant_first`. The
execution policy covers what is left over: well-formed imperatives whose meaning depends on the
conversation, such as "wake me up in the afternoon, babe". Doing #119 first keeps the policy
small, and keeps `assistant_first` (today's default) from staying unsafe.

**Done (2026-12-07).** `asksForScheduling` (`lib/scheduling/parse.ts`) decides affirmative
intent before any value is read, on both the deterministic path and the router lane; the model
route was already bounded by parser authority. EP2's P1 (before deterministic interception) and
P3 (router lane) can sit directly next to the two call sites of that gate. What remains for the
policy is exactly the context-dependent case: a well-formed imperative such as "wake me up in
the afternoon, babe", which the parser rightly still treats as a command.

**#120 (2026-12-07).** A polite request ("can you set an alarm for 7?", "puoi impostare una
sveglia per le 7?") is now a request, read as the imperative it stands for, with or without the
"?". Capability questions ("can you set alarms?"), scenarios ("…if I asked?") and reported speech
("she asked, can you…") are not, with or without the comma. That is still intent *shape*, the
same in every mode; whether the request may execute in this conversation remains the policy's
question.

## 6. Test matrix (to be implemented with EP2)

Each utterance runs under each mode, with confirmation on and off, through the real
orchestrator with the model and native calls mocked:

| Utterance | `assistant_first` | `conversation_first` | `fiction` | `conversation_only` |
|---|---|---|---|---|
| "Set an alarm for 7 pm" | deterministic, no model | deterministic, confirmation forced | model as dialogue; nothing set | nothing set |
| "wake me up in the afternoon, babe" | asks the time | model, no question held | model, no question | model, no question |
| "/do set an alarm for 7 pm" | as the plain form | as the plain form | deterministic, confirmation per setting | refused, with the policy sentence |
| 'she yelled "set an alarm for 7"' | nothing (#119) | nothing | nothing | nothing |
| "What happens if I set an alarm for yesterday?" | model | model | model | model |
| "Don't set an alarm" | nothing | nothing | nothing | nothing |
| "Set an alarm" → "8 pm" | completes | the model answers; no question was held | the model answers | the model answers |
| "Set an alarm" → "How do alarms work?" | the model answers; nothing pending | same | same | same |
| "Set an alarm" → "never mind" | abandoned | same | same | same |
| A model `set_alarm` with no authority | refused (no-request) | refused | refused (`execution-policy`) | refused (`execution-policy`) |
| Thread A `fiction`, thread B `assistant_first`, same text | per thread; A's policy never applies to B | | | |

## 7. Proposed implementation sequence

Each step is a scoped branch with its own acceptance. None is authorized by this document.

1. **#119 (G23 follow-up), parser intent admission. DONE in source 2026-12-07**
   (`scheduling-intent-admission`; BUGS #119). Required an affirmative request:
   - decline past-tense or narrative statements, quoted commands and statements about scheduling;
   - stop "an"/"a" being read as a number where it is an article;
   - stop a calendar noun granting deferred authority;
   - accept correction-shaped answers ("actually, make it 8 PM") to a pending question.

   The `it.failing` cases in `lib/scheduling/__tests__/intent-admission-audit.test.ts` and
   `deterministic-model-transition.test.ts` became ordinary tests. Physical check: round-3
   checklist §E′.
2. **EP1, policy core.** A pure module (`lib/policy/execution-policy.ts`):
   - the types, the resolver (global → thread, with profile as a stub), the ceiling and
     stricter-on-unknown rules, and the per-mode decision functions;
   - unit tests;
   - a global setting whose default is `assistant_first`, so behaviour does not change.
3. **EP2, enforcement.** P1–P5 wired through the orchestrator, router lane and dispatcher, plus:
   - the `execution-policy` refusal rule and its wording (EN/IT);
   - the producer record and event-log fields;
   - the §6 test matrix.
4. **EP3, per-thread override.**
   - A migration adds `conversations.execution_policy` (absent means inherit).
   - A chat-header control.
   - The conversation-row lifecycle rules follow the routing override (an override alone keeps
     a draft).
   - Changing the mode drops the thread's pending clarification.
5. **EP4, explicit invocation.** The `/do` and `/fai` recognizer, the slash-command catalog
   entry, and tests showing it grants nothing beyond `assistant_first`.
   - **EP4b, optional action suggestions (PLANNED, §10).** A dismissible chip offered when the
     mode suppressed a request the parser recognized; tapping it is explicit invocation on the
     origin text. No extra model call; display creates no pending state.
6. **EP5, profile inheritance.** Once G11 decides what a profile is: the profile layer and
   ceiling in the resolver, plus the G26 onboarding presets that choose a mode.
7. **EP6, other integrations.** Custom deterministic rules (G11-M4), Tasker and private-app
   intents, MCP client tools (G10-CL2) and MCP server inbound actions (G10-SV2), and provider
   handoff. Each consults the same resolver at P1/P5, and none gets its own notion of
   "allowed".

## 8. Non-goals

- No heuristic detection of roleplay or fiction from wording, tone or affection.
- No change to grounding, admission, confirmation, cancellation, profile isolation or duplicate
  protection. The policy only adds refusals.
- No system-prompt enforcement. A persona prompt may *describe* the mode to the model, but the
  host decides.
- No change to the router contract, digests or the canonical tool surface.

## 9. Decisions for the owner

| ID | Question | Recommendation |
|---|---|---|
| ~~E-1~~ | Fix #119 before the next official build? | **Approved 2026-12-07; fixed in source.** Before the fix, "the timer said 10 minutes" started an unconfirmed timer and "the alarm went off at 7" offered to arm one. |
| E-2 | Mode names and the default for new threads | The four names above, default `assistant_first` (today's behaviour). |
| E-3 | The explicit-invocation form | `/do …` and `/fai …` first; a spoken wake phrase later. |
| E-4 | Does `fiction` keep read-only deterministic answers (world time)? | Yes; they change nothing in the world. |
| E-5 | Does `conversation_first` still intercept high-confidence commands? | Yes, with confirmation forced. |
| E-6 | May a profile set a ceiling that a thread cannot relax? | Yes, mirroring the lock-policy floor. |
| E-7 | Optional action suggestions (§10): defaults per mode, and whether they ship with EP2 or after EP4 | Off in `assistant_first` (it already acts) and `conversation_only` (forced, not configurable); on in `conversation_first`; **off by default in `fiction`**, user-enableable. Ship after EP4, as EP4b, because selecting a suggestion is an explicit invocation. |

## 10. Optional action suggestions (PLANNED, owner request 2026-12-07)

**Not implemented. Nothing in this section is built or authorized; it records the design so
E-2…E-7 can be decided with it in view.**

When real-world intent is uncertain *for this conversation*, LODNARB lets the model answer as
conversation and offers a small, dismissible action suggestion beside or beneath the reply,
instead of either interrupting with a clarification or acting.

```text
User:   Wake me up in the afternoon, babe.
Model:  Of course, darling. Get some rest.
        [ Set an actual alarm? ]          ← optional chip; ignoring it does nothing
```

Selecting the chip opens a structured action proposal for that family and asks for any missing
parameter (here, the time), then follows the normal confirmation and dispatch path.

### 10.1 When a suggestion appears

A suggestion is a by-product of decisions the host already makes. It needs **no model
invocation of its own**.

| Source | Example | Available today? |
|---|---|---|
| The parser recognized a request, and the mode suppressed interception (P1) | "wake me up in the afternoon, babe" in `conversation_first` or `fiction` | The recognition, yes (`asksForScheduling` + the parse); the suppression is EP2 |
| A model or router proposal refused at P2–P4 by the execution policy (not by grounding or admission) | a `fiction` thread where the model emits `set_alarm` | The refusal record, yes (`producer.action.refusal`); the `execution-policy` rule is EP2 |

Never a source: model prose ("I'll wake you at 3"), conversation history, an earlier refused
call, a refusal for **any other** reason (ungrounded value, unrequested action, remote device,
negation). Those are refusals because the request is wrong, not because the conversation is the
wrong place for it, and a chip would invite the user to confirm the mistake. A suggestion is
therefore only ever offered for something the parser recognized as a request in the user's own
current words.

### 10.2 What a suggestion is, and is not

- **Display only.** It is a record attached to the assistant message:
  `{ conversationId, profileId, originMessageId, family | tool, policyEpoch, createdAt }`. It is
  not a pending action, not a pending clarification, and not authority. Showing it creates no
  state the next turn can complete; "8 pm" after a suggestion is an ordinary message.
- **No interruption.** The model's reply is rendered unchanged; the chip never replaces it and is
  never placed before it.
- **No mandatory clarification and no automatic execution.** Nothing happens unless the user
  taps it. Dismissing or ignoring it has no side effect; dismissal is remembered only so the chip
  stays hidden.
- **Selecting it is an explicit invocation** (§4, E-3) on the origin message's text: the same
  parser, authority, grounding, admission, confirmation, duplicate protection and dispatch as
  `/do <that text>`. It grants nothing `/do` would not, and it is refused wherever `/do` is
  refused (`conversation_only`; a profile ceiling).

### 10.3 Binding and staleness

A tap is validated host-side against current state before anything else runs. The chip is
inert (rendered disabled, or removed) when any of these is true:

- the conversation is not the one the suggestion was created in, or its profile changed;
- the origin turn was stopped, cancelled, failed, edited or deleted, or its message regenerated;
- a newer user turn exists in that conversation (a suggestion answers its own turn only);
- the thread's or profile's effective execution policy changed since (`policyEpoch`), or
  suggestions were turned off;
- the screen is locked and the lock policy holds the tool (the lock gate applies unchanged);
- the same action was already dispatched from this origin (duplicate protection).

A stale tap does nothing and says why in one line; it never falls through to a new request.

### 10.4 Configuration

A separate setting from the execution mode, resolved the same way (global → profile → thread,
absent means inherit, a profile ceiling a thread cannot relax, unknown values resolve to *off*):

| Mode | Suggestions | Notes |
|---|---|---|
| `assistant_first` | off (n/a) | Clear commands already run; uncertain ones are asked about, as today. |
| `conversation_first` | **on** by default | Replaces the clarification for a command it does not intercept. |
| `fiction` | **off** by default, user-enableable | Subject to owner review (E-7). A chip in a story is itself an interruption. |
| `conversation_only` | **forced off** | No actionable suggestion at all; not configurable. |

### 10.5 Scope over time

Scheduling first (alarm, timer, reminder, calendar), because the parser already recognizes those
requests. Later, each integration that gains a deterministic recognizer or an execution-policy
refusal can offer one: Tasker and private-app intents, MCP client tools (G10-CL2), application
launching and other permitted tools (EP6). An integration without its own host-side recognizer
offers no suggestion; a model's say-so is not a substitute.

### 10.6 How it fits E-2…E-7 and the sequence

| Decision | Effect on suggestions |
|---|---|
| E-2 (modes, default) | The mode table gains the suggestions column above. With the default `assistant_first`, nothing changes for anyone. |
| E-3 (explicit invocation) | A chip is a tap-form of `/do` on the origin text; it needs E-3's grant rules, and adds none. |
| E-4 (`fiction` read-only answers) | Independent. Suggestions in `fiction` are E-7's question, not E-4's. |
| E-5 (`conversation_first` interception) | High-confidence commands are still intercepted; a suggestion covers what it does not intercept, instead of a held clarification. |
| E-6 (profile ceiling) | The ceiling also caps suggestions: a profile set to `conversation_only` or "no suggestions" cannot be relaxed by a thread. |
| E-7 (new) | Defaults per mode and when it ships. |

Sequence: **EP4b, action suggestions**, after EP4 (explicit invocation) and before EP5. It
depends on EP2 (the P1 suppression and the `execution-policy` refusal it reads) and EP4 (the
invocation path a tap uses). Scope: the suggestion record on the message, the chip UI (theme
colours, EN/IT), tap validation (§10.3), the setting and its resolver, and tests:

- displaying, ignoring and dismissing dispatch nothing and hold no pending state;
- a tap runs exactly the `/do` path, including clarification and confirmation, and dispatches once;
- every §10.3 staleness case is inert; a second tap is a duplicate;
- `conversation_only` and a profile ceiling never show one; `fiction` shows none by default;
- no extra `generate()` call is made to produce a suggestion;
- the §6 matrix gains a "suggestion shown" column.
