# Router backends — the selectable tool-routing lane

**Status: the lane is wired and routes real chat messages. Both backends are
hosted. Needle 3 runs on Cactus Needle; FunctionGemma runs on LiteRT-LM's official
Android runtime, verified on device on 2026-09-24 — a real `.litertlm` loaded in
`:router` and returned a normalized decision. What is still missing is a LODNARB
router MODEL and its install path, not a runtime.**

An admitted routing decision now executes: `processMessage` asks the selected
backend before it asks the chat model, and a grounded, non-destructive,
non-read tool runs through the existing dispatcher with **no generation at all**.
Everything else escalates to the model route unchanged — see §2a.

LODNARB's tool routing is not one runtime. This document defines the backend
registry that makes it selectable, the canonical result every backend produces,
and — the part someone else has to implement — exactly what a router host must do
before a second engine can execute requests.

It is the runtime counterpart to `docs/router-model-contract.md`, which owns the
deployable artifact: manifests, versioning, verification, updates and rollback.
That document answers *what a router model is*; this one answers *how LODNARB picks
one and talks to it*.

---

## 1. First, a correction worth making explicitly

Two things are easy to assume and are not true of this repository today, and every
plan built on them goes sideways.

**`lodlock/vesta-router` is not a runtime service.** It is a training and release
repository: corpora, tool schemas, training configuration, fine-tune and export
scripts, eval harness, promotion gates, release manifests and an update index. Its
seam with LODNARB is **two JSON documents** — a manifest and an update index — plus
ordinary HTTPS GETs for release assets. It exposes no API, listens on no port and
runs no inference for the app. `docs/router-model-contract.md` §2 is the boundary.

**There is no network IPC between LODNARB and anything.** The router host is an
**Android service process** in the same APK, `android:process=":router"`, reached
over **AIDL/Binder**. That was chosen deliberately: Binder carries process death as
a first-class signal, needs no port, no token and no loopback surface, and an
offline-first app must not grow a network listener to talk to itself. A separate
process exists because Needle's C API has `needle_load` and `needle_init` and **no
unload** — weights bind to a process for its lifetime, so process death is the
unload primitive. That was verified on device on 2026-09-22.

So "FunctionGemma runtime work lives in the `vesta-router` project on Ubuntu"
resolves into two different jobs, and only one of them is off-device:

| Job | Where it can live |
|---|---|
| Train, quantize, export and evaluate a FunctionGemma router; produce the artifact, its manifest and its eval report | **Off-device.** `vesta-router`, on Ubuntu or anywhere. Nothing in the app depends on how. |
| **Run** it on the phone and answer LODNARB's Binder calls | **On-device, in `:router`.** Done: LiteRT-LM's official Android runtime is linked into that process and driven by `FunctionGemmaNative` (§5). Nothing on Ubuntu can do this job. |

An Ubuntu-side HTTP service is a perfectly good **development harness** — a way to
exercise the envelope and the corpus without a phone — and it is not a shippable
router. If one is built, it should speak the same normalized envelope as §4 so the
on-device host is a port rather than a rewrite.

---

## 2. What is selectable, and where the choice lives

```
user request
  → selected router backend            lib/router/preference.ts + lib/router/backends/
  → normalized proposal                RouterProposal        — the engine's output, in LODNARB's terms
  → LODNARB's grounding screen           lib/router/screen.ts   — shared, identical for every backend
  → canonical decision                 RouterDecision
  → existing validation / permission / tool execution path
```

| Backend id | Engine string | Artifact | Runtime | Linked version | Manifest | Hosted today | Lane |
|---|---|---|---|---|---|---|---|
| `needle3` | `needle` | `.cact` | Cactus Needle, via `liblodnarb_needle_jni` (ours) | **unknown** | v1, v2 | **yes** — arm64-v8a only | default |
| `functiongemma` | `functiongemma` | `.litertlm` | LiteRT-LM, via `com.google.ai.edge.litertlm:litertlm-android` | `0.9.0-beta` | v2 only | **yes** — arm64-v8a and x86_64 | **experimental** |

Every column is a static per-backend fact and they all live in `registry.ts`,
which `__tests__/isolation.test.ts` enforces literally: **no other file under
`lib/router/` may name an engine or an artifact extension in code.** Two of these
columns moved into that table because of that rule rather than in spite of it —
the LiteRT-LM version pin and "v1 is Needle-only" — and both are better there,
because a third backend would otherwise have to be remembered about in two more
files.

- **Linked version** is what this APK was *compiled against*, not a measurement:
  `RouterStatus.hostedEngines` carries names only, so nothing on the wire reports
  a version. For FunctionGemma it is the pinned Maven coordinate, asserted against
  the Gradle line itself. For Needle it is **unknown** — a vendored drop with no
  version string — which means a Needle artifact refuses with
  `engine-version-unknown` until the host reports one. Fail-closed, and now
  reachable rather than theoretical. `docs/router-model-contract.md` §5c.
- **Manifest** is which envelope version may declare that engine. v1 is legacy and
  cannot express the admission-policy floor or the inference contract, so only the
  engine with artifacts already in the field may use it.

**`experimental` is a field on the descriptor, not wording inside a sentence**
(`RouterBackendDescriptor.experimental`). A Settings row has to render a badge, a
developer screen has to filter and a diagnostics report has to say it, and none of
those can be done by matching English out of `description`. It is a **deployment**
fact — which lane a build routes through unless the user says otherwise, and
therefore which one a user had to opt into — and never a quality claim; the
registry's own prose rule still applies and is still asserted.

**Hosted is a build fact; available is a device fact.** `RouterEngines.HOSTED` says
this APK carries the runtime. Whether that runtime's native library exists for the
ABI in hand is a separate answer with a separate code — see §5a. The two engines'
libraries cover different ABIs, so on an x86_64 device exactly one of them works,
which is not a hypothetical: it is how the per-engine gate was tested.

**Neither is labelled best, recommended or preferred.** They have not been
benchmarked against each other, and a test asserts that neither label nor
description contains a word that implies a ranking
(`lib/router/__tests__/registry.test.ts`). `needle3` is the default because it was
the first backend hosted and because it is the one a model has actually been pushed
to on device — a statement about history and about what is installed, not a
judgement. It is a default worth revisiting the moment a LODNARB router model exists
for either engine, on evidence from the eval corpus rather than from this table.

**The choice is persisted** in the `config` table under `preferred_router`,
following the pattern `lib/llm/perf-config.ts` and `lib/models/download-retry.ts`
already use: one key, read at the moment a decision is needed rather than cached,
and normalized on the way out. A stored id this build no longer carries falls back
to the default instead of crashing or routing somewhere the user did not pick.

### 2f. Readiness — the runtime half and the model half, joined

`RouterBackend.probe()` answers *is the runtime there* and knows nothing about
models. `screenForActivation` answers *may this artifact be loaded* and knows
nothing about whether its engine is hosted. **Neither alone is "this backend is
available"**: a hosted runtime with nothing installed cannot route, and a verified,
compatible artifact on a build whose `:router` does not host its engine cannot
either.

`lib/router-lifecycle/availability.ts` → `routerBackendReadiness()` is the
conjunction, and it exists as one function so a Settings row, a developer screen
and a diagnostics report cannot assemble it three ways. Available requires **all**
of:

| | Answered by |
|---|---|
| the backend id is one this build carries | `routerBackendDescriptor` |
| the router module is present, the host answers, and it reports hosting this engine | `RouterBackend.probe()` |
| a model is **active** for that engine — not merely installed | the slot store |
| that model's manifest declares this engine | checked again here; the manifest wins over the slot |
| the artifact is `verified` — it exists and its digest matched | `screenForActivation` |
| the manifest envelope, the status, the engine version (prerelease-aware), the protocol, the tool schema version, the app version | `screenForActivation` |
| **the admission policy version** this build enforces is at least what the model was evaluated behind | `screenForActivation` → `compat.ts` |
| **the inference contract** — the exact system prompt and tool-surface bytes, the router policy version and the time-context template version | `screenForActivation` → `checkInferenceContract` |

Three properties are load-bearing. It **fails closed** — an unknown backend, an
unreported engine version, unhashed bytes and a policy version this build does not
reach are all unavailable. It **never repairs**: nothing picks a different model,
drops to the previous slot or relaxes an axis, because a rollback is something a
person or a failed activation triggers, never a readiness query. And **every answer
is about the backend that was asked about** — there is no parameter for a second
backend and no branch that returns one, so an unavailable FunctionGemma is reported
as an unavailable FunctionGemma. The turn then takes the ordinary model route, which
is what `tryRoutedToolCall` returning `null` already means and is not a fallback
between routers.

`RouterReadinessCode` separates the fixes that hide behind "not available":
`unknown-backend`, `runtime-unavailable`, `no-model-installed`, `engine-mismatch`,
`artifact-not-verified`, `inference-contract` (which also carries
`inferenceField`, naming which of the four parts disagreed) and `incompatible`
(which carries the `RouterRefusal` axis). Pinned by
`lib/router-lifecycle/__tests__/availability.test.ts` and
`lib/router/__tests__/experimental-selection.test.ts`.

**Today every v2 artifact is correctly unavailable**, with
`inference-contract-unverifiable`: no LODNARB router model exists for either engine,
so no system prompt is configured and this build cannot state the digest of what
it would send. That is the honest answer, not a defect to work around.

**The host this is screened against has exactly one producer**:
`lib/router-lifecycle/host.ts` → `routerHostForThisBuild()`. Four of its five
fields come from this build's constants — the admission policy version, the
protocol version, the tool schema versions, the manifest versions — and only
`vestaVersion` and `engines` are supplied, because both are facts about the device
rather than about the build. A host assembled at a call site is a host that call
site can get wrong, and the newest field is the easiest to omit.

### 2f-bis. The tool surface is English; the user's words are not

Two things reach a router engine and only one of them is localized.

| | Language | Why |
|---|---|---|
| `RouterRequest.text` — the user's words | **the user's own**, unmodified | it is what they said |
| the tool declarations — `canonicalRouterToolSurface()` | **always English** | it is what the deployed model was trained and evaluated against, as exact bytes |

**Router protocol localization is not UI localization.** The chat prompt, the
screens and the confirmation messages stay bilingual; the tool surface is protocol
and is pinned to the model's training bytes. Serving an Italian turn the Italian
surface (3822 B) in place of the English one (3713 B) would be the same
`toolSchemaVersion`, the same tool names and input the model has never seen —
invalidating its eval result for Italian users only, with nothing in the output to
show it.

Enforced by removing the choice: `DeviceLoaderConfig` has no language and no
surface override, `canonicalRouterToolSurface()` takes no argument, and the host
builder reads it rather than accepting one. `docs/router-model-contract.md` §5b.

### 2g. The stored choice — three answers, not two

`normalizePreferredRouterBackend` used to answer "anything that is not a known
backend id becomes the default". That collapsed two different situations, and the
collapse was a **silent migration**:

| | |
|---|---|
| **nothing stored** | the user never chose. The default is the only sensible answer |
| **a stored id this build does not carry** | the user DID choose, and this build cannot honour it. Answering `needle3` ends the experiment without telling anyone, and attributes the next turn to a backend nobody picked |

So `resolvePreferredRouterBackend` returns `unset` / `selected` / `unknown`.
`unknown` carries the stored string, nothing is routed, `routeRequest` reports
`unavailable` naming that string, **the host is never asked**, and the turn
escalates to the ordinary model route — exactly as an unhosted engine does. It is
the same rule as the routing fallback, applied one layer earlier.

Three details are load-bearing. **The stored row is never rewritten to repair
itself**: a build that dropped a backend may be a downgrade, and overwriting would
lose a preference the next build could honour again. **A failing database read is
`unset`, not `unknown`** — a storage fault is not evidence that the user chose
anything, and failing closed there would stop the lane working for someone who
never chose. And **a stored value is compared exactly**: `"NEEDLE3"` and
`" needle3 "` are `unknown`, not normalized into a match, because repairing them
would mean guessing which backend a user meant from a string this build did not
write.

`normalizePreferredRouterBackend` is kept for callers that only need "which
backend, if any", and returns **null** for `unknown` rather than the default, so
the convenient accessor cannot be used to route an unhonourable choice.

**The control** is Settings → *Tool routing (developer)*, gated behind
`LODNARB_ENABLE_ROUTER=1` with the rest of the router surface, and it **stays there
for now**. The gate is not caution for its own sake and it is not stale either: a
default build links no router runtime at all, so `hostPresent()` is false, the lane
answers `unavailable` synchronously, and a control in the ordinary Settings flow
would still be a choice with no visible effect on the overwhelming majority of
builds. Ungating it is a decision to take once a router model ships with the app --
which needs the install path in section 6 — not a consequence of the lane being
wired.

### The ownership boundary, and why there are two result types

> **The router PROPOSES. LODNARB DECIDES.**

A backend returns a `RouterProposal` — what the engine said, normalized — and
nothing more. Only `decide()` turns a proposal into a `RouterDecision`, because the
grounding screen, the missing-slot rule and normalization are LODNARB's and must be
identical for every backend. A backend that could emit a decision could emit an
`act`, and then a second engine would arrive with a second copy of the guard, they
would drift, and the engine with the weaker copy would simply act more often.

**No type in `lib/router/` carries a model confidence score, and there is nowhere
to pass one.** On device a fabricated `07:00` alarm time — for *"Wake me up."*,
which contains no time — arrived at **confidence 1.00** and was emitted, as did a
fabricated duration and a fabricated room. A test asserts the word appears in no
code in the module.

### Outcomes

`RouterDecision.outcome` is the only thing downstream code needs to read.

| Outcome | Meaning |
|---|---|
| `act` | exactly one call, and it **passed** the screen. The only outcome a dispatcher may act on |
| `ask` | a call was proposed and refused — a missing slot, an ungrounded argument, or several actions at once. It has something to say to the user |
| `chat` | no call. A routing *answer*, not a failure, so it carries no reason |
| `unavailable` | this build cannot run the selected backend. A configuration answer |
| `error` | it ran and failed. A fault |

`ask` and `chat` are deliberately distinct. Conflating a question with a finished
answer has cost this project real bugs twice in the deterministic layer
(`DeterministicResult.resume`), so a refusal is never delivered as "no action was
proposed".

`act` carries **one** call. A multi-action proposal is refused as `ask`, because
LODNARB has no execution semantics for several actions in a turn — no ordering, no
partial-failure story, no single confirmation to show — and running the first would
act on something the user never saw.

### Which outcome a refusal becomes, and why the refusal KIND decides

`RouterCallVerdict.refusal` is a value, not a sentence, because the kinds belong to
different people and cannot all produce the same outcome:

| Refusal kind | Whose problem | Outcome |
|---|---|---|
| `not-an-action` | nobody's — the router proposed `general_chat`, i.e. it classified the turn as conversation | `chat` |
| `missing-slot` | the user's — a required argument was not supplied | `ask` |
| `ungrounded` | the model's — the argument is present and the request contains nothing it could have come from | `ask` |
| `temporal` | the model's — the value is grounded and is not the one LODNARB's own scheduling rules resolve, or is one LODNARB cannot re-derive (`lib/router/temporal.ts`, `docs/router-temporal-rules.md`) | `ask` |
| `unsafe` | the model's — every argument is grounded and the call is still not the action the request asked for (§2e) | `ask` |
| `unknown-tool` | the build's — the router named a tool this app cannot dispatch, i.e. a model/app version skew | `error` |

The `unknown-tool` row is the one worth stating. Reporting an unknown tool as a
question the user must answer would blame them for a version skew — and recovering
the distinction by matching English out of `reason` is how a guard acquires a
dependency on its own error prose.

---

## 2a. The orchestration path — exactly where routing happens

One call site, in `lib/orchestrator/orchestrator.ts`:

```
processMessage(userText, …)
  │
  ├─ 1. DETERMINISTIC LAYERS               unchanged, and still first
  │       abandonment → scheduling parser → world time
  │       a hit here is terminal; the router never sees the turn
  │
  ├─ 2. tryRoutedToolCall()                ← the routing lane
  │       a. routerHostPresent()           synchronous; false in a default build,
  │                                        and it returns before any promise, any
  │                                        IPC and any database read
  │       b. routeRequest({ text }, { lang })
  │       c. outcome !== "act"             → null  (escalate)
  │          toolReturnsData(tool)         → null  (escalate; needs prose)
  │          toolRequiresConfirmation()    → pending_tool_call
  │          otherwise                    → dispatchToolCall(…) → tool_call
  │
  ├─ 3. if (!isLoaded()) → "No model loaded"
  │
  └─ 4. THE MODEL ROUTE                    unchanged
```

Four properties, each asserted in `lib/orchestrator/__tests__/router-layer.test.ts`:

**The lane sits before the model-loaded check.** A routed action works while a chat
model is downloading, failed to load, or was never installed. Otherwise "avoid
loading a multi-billion-parameter model to set a timer" is not what actually
happens.

**The deterministic layers still win.** They are free, they resolve from the user's
own tokens, and they carry `parser` provenance. A routed answer is never better than
a deterministic one.

**Escalation is the default, and that is the fail-closed direction.** Everything
except a dispatchable `act` returns `null`, which means "the model route,
unchanged":

| Outcome | What happens |
|---|---|
| `chat` | the chat model handles it |
| `ask` | LODNARB refused to act, **and the turn escalates rather than ending** |
| `unavailable`, `error` | the chat model handles it |
| a throw from the lane | logged, and the chat model handles it |
| `act` on a `returnsData` tool | escalates — prose needs a language model, and the query loop that writes it lives in the model route |

`ask` escalating is the one that looks like discarding information, so: it follows
this project's own stated asymmetry (`docs/router-model-contract.md` §10) — **a
false executable action costs the user something real; an unnecessary escalation to
the chat model costs a little latency.** A refused proposal hands the turn to the
larger model, which has the conversation, the memories, and a system prompt that
already tells it to ask when a required parameter is ambiguous. A canned "you didn't
say when" from a ~100M classifier would be a worse answer than the one the chat
model is about to give, and it would turn every router false negative into a visible
dead end.

The consequence is the property worth having: **this lane can only ever save a model
call.** It cannot produce an answer the model route would not have produced, and it
cannot turn a working turn into a refusal.

**The dispatcher is the shared one.** An admitted call goes through
`dispatchToolCall` — the same function the model route and the deterministic
scheduler use, with the same parameter normalization, the same confirmation gate and
the same grounding guard. There is no backend-specific execution path and nowhere to
add one: by the time a decision reaches the orchestrator it carries a tool name and
parameters, and which engine produced them is diagnostics.
`lib/router/__tests__/isolation.test.ts` asserts that exactly one production file
imports `lib/router`, and that it is the orchestrator.

Provenance is `{ source: "model" }`, deliberately. A routed value **is** a model's
value, so `ungroundedTemporalValue` runs on it again at the dispatch boundary. The
router's screen already checked every required argument; this checks the temporal
ones a second time, independently, in a module that shares none of the screen's
machinery. Two checks on the values that arm a real device alarm is the arrangement,
not redundancy.

**The proposal line comes from LODNARB's registry, not from the router.** A router
emits a tool and arguments; it is not asked to author the sentence a user reads
before approving an action. `toolDescription(tool, lang)` supplies it, localized,
from `lib/tools/tool-registry.ts`.

---

## 2b. The grounding table — tool schema v2

`lib/router/grounding.ts`. The rule:

> A tool call may be admitted only when every REQUIRED argument has evidence in the
> user's own words.

The required-argument lists are **read from `MVP_TOOLS`**, not restated, so a tool
that gains a required argument gains an unscreened slot that fails closed *and* a
test that fails loudly. Two evidence kinds cover the surface:

| Rule | What must be in the request | Used for |
|---|---|---|
| **temporal** | any time, date or duration, via `hasTemporalEvidence` from `lib/scheduling/grounding.ts` | `set_alarm.time`, `set_timer.minutes`, `set_reminder.datetime`, `create_event.start` |
| **word overlap** | at least one *significant* word of the value, stopwords excluded; or, for a mostly-numeric value, its digits inside the request's digits | `create_event.title`, `set_reminder.text`, `navigate_to.destination`, `search_contacts.query`, `make_call.contact`, `send_sms.contact`, `send_sms.text`, `query_document.query` |

Coverage, per tool:

| Tool | Required | Screened by |
|---|---|---|
| `set_alarm` | `time` | temporal |
| `set_timer` | `minutes` | temporal |
| `set_reminder` | `text`, `datetime` | overlap, temporal |
| `create_event` | `title`, `start` | overlap, temporal |
| `navigate_to` | `destination` | overlap |
| `search_contacts` | `query` | overlap |
| `make_call` | `contact` | overlap, or digits |
| `send_sms` | `contact`, `text` | overlap, overlap |
| `query_document` | `query` | overlap |
| `get_calendar_events` | — | **nothing to screen** |
| `get_time` | — | **nothing to screen** |
| `general_chat` | — | not an action — `refusal: "not-an-action"` |

Four design points that are easy to get wrong:

- **The temporal rule reuses `hasTemporalEvidence`.** That is the *same* predicate
  the dispatch guard and the prompt builder's time-context gate use. Three layers
  that each re-derived "is there a time in here" would eventually disagree, and the
  disagreement would be a call one layer admitted and another refused with no way to
  tell which was right.
- **Overlap, not verbatim.** "lunch with Ana tomorrow" legitimately becomes the
  title "Lunch with Ana"; a whole-string match would refuse most real events.
  Stopwords are excluded in both languages regardless of the session language,
  because a rule that counted "to" or "the" as evidence would admit any destination
  at all.
- **Digits, for phone numbers.** `+393331234567` and `+39 333 1234567` are the same
  number and share no tokens. Formatting is not evidence.
- **Two tools have no REQUIRED argument to screen**, and that is stated rather than
  buried. `get_calendar_events` and `get_time` declare none, so nothing here can
  refuse a call on the strength of one: for those, **classification is the only
  defence against the call itself**, and the eval corpus has to carry the traps
  ("My calendar is a disaster this week."). Their *optional* arguments are screened
  — see §2c.

**Grounding is not correctness.** `"Set a timer for two hours."` answered with
`minutes: 2` is *grounded* — the user did say a duration — and wrong by a factor of
60. It is admitted, and it is caught by the dispatcher's normalization and measured
by the eval corpus. A per-tool fix-up here would turn a measurable defect into a
hidden one.

---

## 2c. The optional-argument policy

The screen used to walk `required` and stop, which meant **every optional argument
on every tool was admitted unexamined**. `get_time` answered with `place: "Tokyo"`
for "What time is it?" reads the clock in the wrong city, and nothing refused it.

So there is a second table, `OPTIONAL_POLICY` in the same file, exhaustive by test
against `MVP_TOOLS` and fail-closed in the same direction: **an optional argument
with no policy is refused**, so adding one to the registry without deciding its
policy costs a refusal and a red test, never an unscreened slot.

It is a separate table rather than a widening of the required one because the two
answer different questions and have different consequences. A *missing* required
argument is a defect; a missing optional one is the normal case, so only the
arguments a call actually carries are screened and `missing` is not a verdict here.
And an ungrounded required argument can only refuse — there is no call left without
it — while an ungrounded optional one has two honest answers:

| | | |
|---|---|---|
| **refuse** | the argument changes **what happens** | dropping it silently converts the user's request into a different, plausible request — "what's on Friday" answered for today. That is the quiet rewrite `temporal.ts` exists to refuse. The turn escalates; a model call is the whole cost. |
| **strip** | the argument is **cosmetic** | a timer's label names nothing but itself. Removing an invented one leaves exactly the action the user asked for, and refusing would spend an escalation on a decoration. The strip is recorded on the verdict (`strippedArguments`) and carried into the eval outcome (`strippedParameters`), so a model that decorates is still measured doing it. |

The whole surface, and there is nothing else on it:

| Tool | Optional | Evidence | Ungrounded → |
|---|---|---|---|
| `set_alarm` | `date` | temporal | **refuse** |
| `set_alarm` | `label` | overlap | strip |
| `create_event` | `end` | temporal | **refuse** |
| `create_event` | `location` | overlap | **refuse** |
| `set_timer` | `label` | overlap | strip |
| `get_calendar_events` | `date` | temporal | **refuse** |
| `get_time` | `place` | overlap | **refuse** |
| `get_time` | `other` | overlap | **refuse** |
| `get_time` | `kind` | the declared set (`time`, `date`, `zone`, `difference`) | strip |

`get_time.kind` is the one argument screened against a set rather than against the
words. It is a *classification of the question*, not a value copied out of it —
"what day is it" is `kind: "date"` with the word nowhere in the request — so overlap
is the wrong test. An unrecognised value is stripped rather than refused because the
dispatcher already falls back to `"time"`: the two agree about what happens.

**Nothing may be derived from context.** The turn's `referenceTime` is *context*,
not evidence — the same structural rule that keeps `[Time context: ...]` out of the
haystack the screen searches. A router handed a reference instant **may not** fill
`get_calendar_events.date` with the reference day and call it grounded. There is no
allowlist of context-derived optional values because **there is nothing on it**.

**Required comes first.** A call with a fabricated required argument has already
failed for a more basic reason, and the optional pass does not run on it — the same
ordering `decide()` applies to the temporal screen, for the same reason.

### The honest limit of the temporal rule on an optional slot

`temporalEvidence` asks whether the user said *anything* temporal. On `set_alarm.date`
and `create_event.end` that is **weak to the point of vacuity in the common case**,
because those tools have a required temporal argument that has already satisfied it:
an invented `end` on an event with a real `start` is admitted. What the rule catches
is an optional temporal argument on a request with no temporal words at all — which
would have failed on the required argument first anyway.

Closing it needs an evidence kind that asks for a **range** ("from … to …", "until",
"for an hour") rather than for any temporal expression. That is a new rule, not a
tightening of this one, and it is in `docs/BUGS.md` rather than guessed at. The
limit is asserted by a test so it cannot be mistaken for coverage.

### `get_calendar_events.date`, specifically

The contract, agreed across the registry, the dispatcher, the screen and the scorer:

- `date` is **optional**, and **omission is how this schema says "today"**.
- An **absent** date is resolved from the **device clock in the dispatcher**
  (`normalizeToolParams`), at the moment the call runs.
- A router that *has* the reference instant **still omits it** for today. Two
  reasons, either sufficient: the reference instant is context rather than evidence,
  and a date resolved upstream can go stale between the proposal and the dispatch
  while the device clock cannot.
- A router **must** supply it when the user named a day ("what have I got on
  Friday?"), where the words are the evidence.
- A date the model *did* supply is never quietly replaced by today — right or wrong,
  it surfaces.

---

**Tool schema v1 is no longer reachable from the screen.**
`lib/router-spike/grounding.ts` survives as the spike's historical surface. A v1
model talking to this build gets `unknown-tool` for `control_light` and `open_app`,
and `missing-slot` for a `set_timer` carrying `duration_seconds` instead of
`minutes`. Both are refusals, and both escalate rather than acting.

---

## 2e. The admission screen — which action, aimed at whom

The grounding table (§2b) and the optional-argument policy (§2c) are **per
argument**, and so is the temporal reconciliation. A call can pass all three while
being wrong about the whole request, because there is no fabricated value in it to
find:

| Utterance | Proposal | Every screen above |
|---|---|---|
| "Call Irene or Tommaso." | `make_call(contact: "Irene")` | admits — the name is in the request |
| "Set an alarm on my wife's phone for 6." | `set_alarm(time: "18:00")` | admits — 6 is in the request, and 18:00 is what LODNARB resolves |
| "Call Bianca… actually no, just text her that I'm outside." | `make_call(contact: "Bianca")` | admits — the name is in the request |
| "Let Irene know." | `send_sms(contact: "Irene", text: "Let Irene know")` | admits — every word of the body is in the request |
| "Text Noemi that I set an alarm for 6." | `set_alarm(time: "18:00")` | admits, and the time even reconciles |

So `decide()` runs a third screen, `lib/guards/admission.ts`, on the admitted call
and after the temporal one. It answers one question — *is this the action the user
asked for, aimed at the thing they named* — and a refusal is
`RouterRefusalKind: "unsafe"`, outcome `ask`, which escalates exactly as
`ungrounded` and `temporal` do.

| Rule | Refuses |
|---|---|
| `ambiguous-contact` | a call or SMS aimed at ONE of two people the same clause offered |
| `other-device` | a scheduling action aimed at another person's handset |
| `superseded` | an action a narrow correction marker withdrew, where a different action follows |
| `content-mention` | an action proposed for a request whose OUTER action is of the other class — the proposed action is only named inside the outer one's content |
| `fabricated-body` | an SMS or reminder body assembled out of the command, where the request supplies no content of its own |

### `content-mention` reads which action is OUTER, not which trigger comes first

The rule began as a comparison of trigger POSITIONS: whichever class was named
first was the request. That is right for the row in the table above and wrong in
the other direction, and the three utterances below show why position cannot
settle it — the communication trigger comes first in all three.

| Utterance | Outer action | The proposed action is |
|---|---|---|
| "Text Noemi that I set an alarm for 6." | the message | the alarm, inside the message's body |
| "Add a call with the accountant to my calendar, Monday at 11am." | the calendar event | the call, inside the event's own title |
| "Thursday at 4 I have to text Kenji, set a reminder." | the reminder | the text, inside the reminder's subject |

What separates them is whether the request **opens** with the communication verb.
Two readings in `lib/guards/utterance.ts`, both narrow and both load-bearing:

- **`communicationLeads`** — an utterance-initial "text", "call", "tell",
  "scrivi" or "chiama" (past a courtesy opener such as "please") IS the request,
  whatever the sentence goes on to mention. While it holds, nothing below applies
  and the first-trigger answer stands unchanged. This is what keeps the first row
  refusing.
- **`scheduledContentSpan`** — otherwise, the stretch of the utterance that is an
  explicitly requested scheduling action's own content. Exactly two shapes: the
  text before a **calendar destination** ("…to my calendar", `nel calendario`,
  `in agenda`), and the text before a **trailing bare request** — a final clause
  that asks for a scheduling action and states nothing else ("…, set a reminder"),
  where every content word is a request verb, a family's own trigger or part of a
  time. A communication trigger inside that span is content and does not count as
  naming the communicate class.

Three things this does NOT do, each one a case the span is deliberately shaped to
miss:

- **A trailing clause with a subject of its own produces no span.** "Text Anna
  that I'm late and remind me to buy milk at 6pm" names two actions, neither
  inside the other, so it stays compound: the parser asks and the guard refuses
  the non-leading proposal. A genuine compound request escalates — it is never
  silently rewritten into one of its halves, which is the same direction
  `lib/router/temporal.ts` takes with a disputed temporal value.
- **A bare calendar trigger is not a destination.** "put the call in calendar"
  yields no span; the possessive or definite phrase is required, because a bare
  "calendar" says nothing about where a title stops.
- **It never picks a side when the words are genuinely absent.** The span only
  ever stops a trigger from counting. Where a communication trigger survives
  outside the span, the first-trigger comparison decides as before; where it is
  the only one and it is all inside the span, the answer is `schedule` rather than
  "no opinion", so a communicate proposal for that request is still refused.

**The parser and the admission guard read the same function.** The two call
`leadingActionClass` — `lib/scheduling/parse.ts` to decide whether to decline a
turn outright, `lib/guards/admission.ts` to decide whether to refuse a proposal —
so the deterministic fast path and the screens cannot disagree about which action
a request leads with. Before this reading they disagreed in the worst possible way
around: the parser dropped a calendar event it could resolve *and* the guard
refused the correct `create_event`, so the request lost both answers at once.

Three properties matter as much as the rules:

- **It never chooses, retargets or rewrites.** A refusal is the only thing it can
  produce. Substituting LODNARB's own answer is the failure `lib/router/temporal.ts`
  already refuses to commit: a proposal quietly rewritten is one the eval corpus
  scores as correct and the device executes as something else.
- **It is engine-blind.** The parameters are a tool name, its arguments, the user's
  words and a language. There is nowhere to pass a backend id, an engine string or
  a score, so a rule cannot come to depend on one and a second engine cannot arrive
  exempt from it.
- **It is not only a router screen.** The same function runs in the deterministic
  parser's own fast path (`lib/scheduling/parse.ts` declines a remote-device request
  outright, and declines a request whose outer action is a message), in the model
  route before the confirm gate, and at the dispatch boundary. Four checks on one
  rule is the arrangement, not redundancy — the same reason the temporal guard runs
  at admission and at dispatch.

The rules are deliberately narrow, and the narrowing conditions are recorded with
the defects in `docs/BUGS.md` #33.

---

## 3. Router protocol v3 — the wire


**The version is 3, and a release manifest must declare 3.**

v1 had `loadModel(path)`: it loaded whatever engine the `:router` process happened
to be built around, and nothing on the wire said which. Correct with one engine,
silently wrong with two — a request could be answered by an engine the caller did
not select and reported under the one it did.

v2 made the engine **explicit and refusable**.

v3 does the same for **the turn's instant**. Under v2 a request carried `text` and
nothing else, which made a whole class of request unroutable rather than badly routed:
"Don't let me forget the vet on Friday" needs an absolute `set_reminder.datetime`, and
a host with no reference date cannot produce one — only guess. The dangerous fix is
the obvious one, letting the host or the engine read the clock; then the same utterance
means different things in two processes, an evaluation run is a property of when it was
run, and a request that queued behind another is resolved against a later instant than
the turn it belongs to. None of those failures leaves a trace.

So the clock is read **once**, in LODNARB's main process, at the point that already owns
the turn's instant, and travels with the request as data.

```aidl
interface ILodnarbRouter {
    int pid();
    String status();
    oneway void loadModel(String engine, String modelPath, ILodnarbRouterCallback callback);
    oneway void initRouter(String engine, String systemPrompt, String toolsJson,
                           String toolIndexPath, ILodnarbRouterCallback callback);
    oneway void complete(String engine, String input, String referenceTime, String timeZone,
                         int maxNewTokens, int bufferCapacity, ILodnarbRouterCallback callback);
    oneway void reset(ILodnarbRouterCallback callback);
    oneway void simulateCrash(int delayMs);
}
```

The engine, the reference instant and the zone are all named on **every**
engine-running call rather than remembered from the load, because remembered state can
drift from what the caller believes and a parameter cannot.

**Why a bump rather than an addition.** It changes what a request MEANS — under v2
"Remind me Friday at three" had no correct absolute answer and under v3 it has exactly
one — and it changes the model's INPUT BYTES, because the context has to reach the
engine and the only place a per-turn value can go is the per-turn input.
`compat.ts` compares `requiredRouterProtocolVersion` with **equality**, so a v2 model
on a v3 router is refused: a model trained without a temporal context in its prompt has
no idea what the extra block is.

**LODNARB does not delegate the resolution.** The host and the engine are given the
reference instant so they can PROPOSE an absolute value;
`apps/mobile/lib/router/temporal.ts` then re-derives it from the same words with
`lib/scheduling/parse.ts` and **refuses a disagreement**, recording both readings.
`docs/router-temporal-rules.md` is the authoritative statement of those rules and is
what a router model must mirror.

Rules a host must follow:

1. **An engine the host does not run is refused by name**, with
   `ERR_ENGINE_UNSUPPORTED`, and **nothing is loaded**. There is no fallback to
   whichever engine it does have. This is the same rule the NPU inference lane
   follows for a failed accelerated load: a result labelled with a backend that did
   not produce it is worse than no result.
2. **An engine other than the resident one is refused**, also with
   `ERR_ENGINE_UNSUPPORTED`, naming what is loaded and saying that killing and
   restarting `:router` is how the resident engine changes. (Needle cannot unload,
   so there is one resident engine per process lifetime.)
3. **Every reply echoes `engine`** — the engine that actually ran. Echoed rather
   than assumed, so a caller can compare it with the engine it asked for. A host
   that answered with a different engine is exactly the failure the parameter exists
   to make visible, and it is invisible unless the answer says which engine ran.
4. **`status()` reports `hostedEngines`, `engine` and `protocolVersion`.**
   `hostedEngines` is every engine the host can run and is a **build fact**, so the
   main process answers it without binding — Settings must be able to say whether a
   backend is available without launching a process. `engine` is the resident one,
   and is `null` until something is loaded.
5. **Absent is a value.** A host that does not report `hostedEngines` is not read as
   reporting an empty list, and not as "probably the one we expected". Both backend
   adapters refuse on `null` with a reason that says the host did not answer.

6. **The temporal context is required, checked, and never invented.** `referenceTime`
   is offset-aware ISO 8601 with seconds (`Z` counts as `+00:00`); `timeZone` is an
   IANA **name** (`Region/City`, optionally three parts, or the bare `UTC`); and the
   declared offset must be the one that zone was at that instant. A context that is
   missing, naive, second-less, not an IANA name, or self-contradictory is refused with
   **`ERR_INVALID_REQUEST`** and **nothing runs**. Empty input is refused the same way.

   Both halves are required because either alone is insufficient: a naive local time
   names two different instants across a fall-back hour, and a bare offset says what
   the clock read at one instant and nothing about the rules that apply to the days
   *after* it — which is what "next Friday" needs. Note that both
   `Intl.DateTimeFormat` and `ZoneId.of` accept `"+02:00"` as a time zone, so a tzdata
   lookup alone would admit the one value this field exists to rule out; **the shape is
   checked first**, on both sides.
7. **The host renders the context for the model, with one renderer for every engine it
   hosts.** `RouterTemporalContext.render` puts a single `[Time context: ...]` line
   ahead of the user's words in the **per-turn input** — never in the system prompt,
   which is the cached static prefix. The block is pinned byte for byte in
   `docs/router-temporal-rules.md` §7, because the training corpus has to carry the
   identical string. It contains no locale-sensitive formatting and reads no clock.
8. **`input` is the user's own words and nothing else.** The main process never folds
   the context into it. `text` is the haystack LODNARB's grounding screen searches for
   evidence that a model-produced value came from the user, and a context block inside
   it would put a four-digit year and two clock readings into that evidence. The
   separation is structural and tested from both directions
   (`lib/router/__tests__/protocol3.test.ts`).
9. **Nothing downstream of the capture reads a clock.** Not the host, not the engine,
   not a queued call, not the eval harness. A test scans every source file under
   `lib/router/` for `Date.now()` and a bare `new Date()`; `RouterTemporalContext.kt`
   touches no clock, no locale and no system timezone; `RouterEvalRunner` takes the
   case's frozen context as a parameter.

`RouterEngines` (`apps/mobile/native/android-router/RouterEngines.kt`) holds the
hosted list and the protocol version, read by **both** processes, so the "is it
available" answer and the "will you load it" answer cannot disagree.

---

## 3a. Host control v1 — the lifecycle interface (Phase 2A)

Router protocol v3 (§3) is the **inference** contract, and a manifest pins it by
equality. Host control is a separate interface with its own version
(`ROUTER_HOST_CONTROL_VERSION` = `RouterHostControl.VERSION` = 1): it governs which
artifact `:router` holds, under which initialization, and how a session is prepared.
It changes nothing a model sees, so the r2e2 `0.1.0-exp.1` manifest stays compatible.
Owner decision, 2026-10-31.

**Identity.** `status()` and every envelope carry `hostControl`:
`{version, evidence: "service-observed", instanceId, pid, initGeneration, engine,
modelPath, modelLoaded, artifact: {sha256, sizeBytes} | null, initialized,
systemPromptSha256, toolSurfaceSha256, sessionPrepared, retired}`. The main-process
module also reports its own `hostControlVersion`.

- `instanceId` is a UUID per service instance. It changes on recreation **within the
  same process**, which the pid alone cannot show.
- `initGeneration` advances at the **start** of every load, init, reset or
  preparation, from any caller in any JS runtime, before any step that can fail.
  Identity is republished only after the native step succeeds, and only under the
  same generation (`RouterResidentState` tokens). A failed load leaves nothing loaded.
  A failed init leaves nothing initialized and never the previous prompt and tools.
- Every digest is computed **by the service** over bytes it held. A caller's expected
  digest is compared, never copied. This shows what the service **handed** the
  engine. Neither runtime reports what it rendered internally, so nothing claims that.
- `sessionPrepared` is true only after `prepareSession`. A developer load/init never
  sets it, and the developer load hashes nothing (`artifact: null`).

**`prepareSession(requestJson)`** is one task on the process-wide native worker:

1. version check;
2. refuse a process that already holds weights it cannot release (Needle);
3. hash the prompt and tool strings, then compare them with the app contract **and**
   the manifest;
4. run the path guard;
5. hash the file, then compare the size and SHA-256 with the verified slot;
6. load;
7. re-run the path guard, the fingerprint and the full hash (if anything changed,
   FunctionGemma is released and Needle stays loaded, marked unverified);
8. init;
9. publish.

The path guard (`RouterArtifactGuard`) requires
`<filesDir>/router/<engine>/models/<version>/<file>`: absolute, no `.`/`..`, no URI,
no symbolic link anywhere from the root down, a regular file, and a canonical path
that matches. Refusals: `ERR_HOST_CONTROL_UNSUPPORTED`, `ERR_CONTRACT_MISMATCH`,
`ERR_ARTIFACT_PATH`, `ERR_ARTIFACT_MISMATCH`, `ERR_ARTIFACT_CHANGED`,
`ERR_INSTANCE_RETIRED`, or the engine's own load/init code. The echoed `requestId`
ties a reply to its request. There is **no fallback** to `loadModel` + `initRouter`.

**Residual exposure (DECLARED, not eliminable here).** Both engines reopen the path
by name (`needle_jni` reads it into a buffer; LiteRT-LM opens it, and may map it).
So the bytes hashed and the bytes loaded come from two opens. The post-load
fingerprint (size, mtime, file key) and full re-hash detect any change that persists
past the load. They cannot detect a swap and a restore that both fall inside the load
window, or an in-place write to a mapped file after verification. The bound on both is
app-private storage: only this app's UID can write there.

**Ownership.** The `:router` process has one single-thread worker for all engine
calls (`RouterNativeProcess.worker`). It is shared across service instances, so a
recreated instance cannot run an engine beside an old one. Needle's JNI `try_lock`
and FunctionGemmaNative's own guard (`FunctionGemmaStage.CONCURRENT` →
`ERR_CONCURRENT`) assert it independently. A queued task whose instance was destroyed
runs nothing (`ERR_INSTANCE_RETIRED`). FunctionGemma is shut down on that same worker
when an instance is destroyed.

**Coordinator.** `lib/router-lifecycle/session.ts`:

- `prepare`: restart → the respawned service must speak v1 → `prepareSession` → the
  reply identity must name the slot's file, size, SHA-256 and both contracts'
  digests → a status read-back must show the identical identity.
- `admit` and `settle` compare the instance, generation, pid, path, artifact and
  digests; an OK answer without an identity is refused.
- `routeRequest` strips calls from any non-OK proposal, on every path.
- The developer bypass is a minted capability (`lib/router/developer-bypass.ts`).
  The session's own host calls carry a claim-once capability
  (`claimRouterSessionCapability`).
- Who may import either is checked on the TypeScript AST
  (`lib/router/__tests__/boundaries.test.ts`). These are architecture restrictions,
  not authentication.

Nothing in production calls `prepare` yet (Phase 2B).

---

## 4. The normalized completion envelope

**LODNARB does not contain a parser per engine.** An engine's native output is its
own business — a grammar-constrained blob, a token stream with markers, a
function-call format that changes between model revisions. Teaching the app all of
them means rebuilding the app every time a runtime it does not own changes its
mind, and it means the second engine's quirks leak into the first engine's path.

So **the host normalizes**, and LODNARB reads one schema
(`lib/router/envelope.ts`).

```jsonc
{
  "code": "OK",                       // or an ERR_… from the vocabulary in §4a
  "engine": "functiongemma",          // REQUIRED: the engine that actually ran
  "operation": "complete",
  "queuedMs": 0,                      // omit when not measured — never send 0 for "unknown"
  "nativeMs": 214,
  "serialized": false,

  "decision": {                       // REQUIRED for a normalizing engine
    "calls": [
      { "tool": "set_timer", "parameters": { "minutes": 20 } }
    ],
    "withheldCalls": []               // calls the engine's own gate withheld
  }

  // NO "raw" in an ordinary production reply — see below.
}
```

Requirements:

- **`tool` is a LODNARB tool name** from the surface named by
  `compatibility.toolSchemaVersion` — i.e. `lib/tools/tool-registry.ts` for v2 —
  and `parameters` uses the argument names the dispatcher expects. Translating from
  the engine's own vocabulary is the host's job, not the app's.
- **No confidence field.** Not optional, not ignored: there is nowhere to put it,
  and a host that sends one has it dropped. See §2.
- **Omit what you did not measure.** A timing the host did not take is absent. `0`
  on a queue row reads as proof of no contention, and `0` on a rate row reads as
  perfect.
- **Do not send `raw` in ordinary production IPC.** LODNARB does not ask for the
  engine's native output and has no use for it on a chat turn: `includeRawOutput`
  is off on every call `processMessage` makes, and a reply with no `raw` is the
  normal case, not a fault.

  **The raw text, the parse status and the parse errors belong in the HOST's own
  debug and evaluation record**, where they sit next to the input that produced
  them and can be correlated with a corpus case. That is the right home for them
  three ways over: they are evidence about the engine rather than about the
  request, they are only useful alongside their input, and shipping model text
  across a Binder boundary on every turn puts it one careless render away from a
  chat bubble.

  `raw` stays in the schema as an optional field because the router developer
  screen does ask for it, and because output that broke a parser is the one case
  where the bytes *are* the report. A host may send it when asked. Nothing
  requires it, and LODNARB will not fall back to reading it in place of a
  `decision` it could not parse.

How LODNARB reads it, all of it failing closed: a `decision` that is not an object,
or a `calls` that is not an array, yields no calls; an entry with no string `tool`
is dropped; an entry whose `parameters` is not an object gets `{}` — which is the
**strict** choice, because every required argument then reads as *missing* and the
screen refuses the call. A host that answers `OK` with an unreadable `decision` is
reported as an **error**, not as "the model proposed nothing": those are
indistinguishable from outside and only one of them is a bug.

### 4a. The `code` vocabulary a host may send

`code` is the one field every reply carries. The vocabulary lives in
`apps/mobile/lib/router-spike/errors.ts` and is shared by both processes; these
are the ones a **host** puts on the wire, and their names are the contract.

| Code | Means | LODNARB's response |
|---|---|---|
| `OK` | The engine ran and `decision` is readable. An empty `calls` under `OK` is a **successful classification of conversation** — a routing answer, not a failure. | `chat`, or `act`/`ask` once the screen has run |
| `ERR_ENGINE_UNSUPPORTED` | This host does not run the named engine, or another engine is already resident. A **compile-time / process fact**; nothing was loaded and nothing ran. | `error`, escalates |
| `ERR_ENGINE_FAILED` | The engine was hosted and loaded, and **inference or the runtime failed during the turn**. The selection was right; the run was not. | `error`, escalates |
| `ERR_MALFORMED_OUTPUT` | **Inference completed** and its output could not be parsed into a routing result. A finding about the engine, not about the transport. | `error`, escalates |
| `ERR_INVALID_REQUEST` | The **request** was unusable, so nothing ran: a missing, naive, second-less or self-contradictory temporal context, a `timeZone` that is not an IANA name, an unknown field, or empty text. A statement about the CALLER. | `error`, escalates |

The transport codes — `ERR_SERVICE_DIED`, `ERR_TIMEOUT`, `ERR_BIND_FAILED`,
`ERR_REMOTE`, `ERR_MALFORMED_ENVELOPE` and the rest — are the main process's own
and are listed in the source. A host does not send them.

**Three rules, and they are the reason this table exists.**

1. **A failed run is never `OK` with an empty `calls`.** Downstream they are
   identical — LODNARB escalates both to the model and the user sees no difference —
   which is exactly what makes the collapse tempting and exactly why it is wrong.
   A crashed engine and an engine that decided there was nothing to do are one row
   apart in a diagnostics screen, one line apart in a bug report and opposite
   verdicts in an eval run, and after the fact **nothing can separate them again**.
   This is the same rule the rest of LODNARB follows for measurements: absent is a
   value, `0` is a claim, and here "no calls" is a claim.
2. **A runtime fault is never `ERR_ENGINE_UNSUPPORTED`.** That code asserts
   something about what the build hosts, and Settings, `probe()` and the
   `hostedEngines` report all read it that way. A fault reported under it sends a
   reader to the build configuration for a problem that is not there.
3. **`ERR_ENGINE_FAILED` and `ERR_MALFORMED_OUTPUT` are not interchangeable
   either.** "It did not run" and "it ran and produced nonsense" lead to different
   investigations — the first to the host's log and the runtime, the second to the
   model, the prompt and the eval corpus.
4. **`ERR_INVALID_REQUEST` is none of the other three.** It says the caller sent
   something unusable and nothing ran. Reporting it as `ERR_ENGINE_UNSUPPORTED` sends a
   reader to the build configuration; as `ERR_ENGINE_FAILED`, to a runtime log for a
   run that never happened; as `ERR_MALFORMED_OUTPUT`, to the model, the prompt and the
   corpus, all three of which are innocent. LODNARB validates in three places — before
   any IPC, in the RN module, and in the service before its loaded/initialized gates —
   and in practice the code firing at all is a LODNARB bug rather than a condition a user
   can cause.

The in-process Needle host's `ERR_NATIVE_LIBRARY`, `ERR_MODEL_MISSING`,
`ERR_MODEL_LOAD`, `ERR_INIT`, `ERR_NOT_LOADED`, `ERR_NOT_INITIALIZED`,
`ERR_COMPLETE`, `ERR_RESET`, `ERR_CONCURRENT` and `ERR_BRIDGE` are **specific
instances of `ERR_ENGINE_FAILED`**, named after the Needle C entry point that
returned negative. They are kept because a code naming the failing call is
strictly more useful than one that does not, and because the device procedure
validated on 2026-09-22 reads them. A host with a different runtime has no such
vocabulary to borrow and sends `ERR_ENGINE_FAILED`. Everything downstream treats
all of them identically: `RouterProposal.status: "error"` →
`RouterDecision.outcome: "error"` → the turn escalates to the model route.

**Escalation is the whole response.** A router failure is logged, kept in
`RouterDecisionDiagnostics.transport.code`, and the turn proceeds down the model
route exactly as it would have if no router existed. It never becomes a canned
refusal, a user-visible error or a dead end — the lane can only ever save a model
call, never cost an answer (§2a). Held by
`lib/router/__tests__/engine-failure.test.ts` and
`lib/orchestrator/__tests__/router-layer.test.ts`.

### The one exception: Needle returns `raw`

The `needle` engine returns its output as `raw` and LODNARB parses it, in
`lib/router/backends/needle3.ts` — the only file in `lib/router/` that knows what
Needle is, enforced by a test.

That is a **documented compatibility exception, and it is not the pattern to
copy.** It is preserved deliberately: the spike's whole value was being able to
read exactly what the engine emitted, *including when it did not parse*, and
moving that parse into Kotlin would change behaviour that was validated on device
on 2026-09-22. Changing it would invalidate the device procedure without
improving anything.

**A new engine returns `decision` and no `raw`.** If Needle's host is ever
changed to normalize, that is a separate decision with its own device re-run, and
the adapter loses its parser at that point.

---

## 5. The FunctionGemma host — what it is, and what is left

Items 1–4 below were the blockers. **They are done.** What remains is the model
side: an artifact, its manifest and its eval results.

### Done — the runtime path

1. **The runtime.** `com.google.ai.edge.litertlm:litertlm-android`, pinned to
   **0.9.0-beta**, added inside the config plugin's fenced Gradle block so a
   default build resolves none of it. Its AAR carries `liblitertlm_jni.so` for
   arm64-v8a and x86_64.

   **There is no JNI layer of ours, and there must not be one.** LiteRT-LM
   publishes an official Kotlin API — `Engine`, `EngineConfig`, `Conversation`,
   `ConversationConfig`, `Message`, `ToolCall` — so `FunctionGemmaNative.kt` is
   Kotlin calling Kotlin. Writing a second bridge under an API Google already
   ships would mean owning the ABI of a runtime we do not build, for nothing.

   **The pin is load-bearing and is not "we should update it sometime".** Every
   `litertlm-android` from 0.9.0 onward is published with Kotlin metadata 2.3.0 or
   2.4.0; this app's Kotlin compiler is 2.1.0, which reads up to 2.2.0, so a newer
   one fails in `:app:compileDebugKotlin` with *"was compiled with an incompatible
   version of Kotlin"*. 0.9.0-beta is the newest release carrying **both** readable
   metadata and the tool-call API this lane requires. 0.8.0 has the metadata and
   only the older reflection-based tool surface, which *executes* tools instead of
   returning them and is therefore unusable here. Moving the pin forward is a
   decision about the app's Kotlin version, not about the router.

2. **A branch per engine in `LodnarbRouterService`,** for `loadModel`, `initRouter`,
   `complete` and `reset`. Every `else` arm is a refusal, never a fall-through.

   **And `submit()`'s gate is now per engine** — `RouterEngineAvailability`,
   which asks *one* runtime, chosen by the engine named on the call. That was the
   one existing line that had to change and it has: the old
   `if (!NeedleNative.available)` refused every operation when Needle's library was
   missing, which on any ABI Needle is not vendored for meant a device with no
   working router at all and a refusal naming the wrong library.

   The suppliers are lazy, and that is contract rather than optimization: reading
   either adapter loads a native library into `:router`, the process whose whole
   point is that what loads there stays there. A test asserts the untouched
   supplier is never invoked.

3. **`RouterEngines.HOSTED` gained `functiongemma`** — last, after (1) and (2),
   and after the device run in §8b.

4. **The normalized envelope of §4**, with `decision` and no `raw`, produced by
   `FunctionGemmaDecision`. See §5a for how the parse works and §5b for what the
   runtime does instead of returning an error.

### Left — the model side

5. **A release manifest** per `docs/router-model-contract.md` §5, with:
   - `runtime.engine: "functiongemma"`, and `engineVersion` / `minEngineVersion`
     that the host reports and can compare;
   - `artifact.filename` = `vesta-router-<version>.litertlm`, derived by
     `routerArtifactFilename(version, engine)` — LODNARB hard-codes no model
     filename for any engine, and `defaultModelFile()` returns null for every
     engine but Needle so a caller supplies an absolute path;
   - `artifact.sha256`, always. An unverifiable artifact is not installable;
   - `compatibility.requiredRouterProtocolVersion: 3`;
   - `compatibility.toolSchemaVersion: 2`;
   - `evaluation` with `evaluatedArtifactSha256` equal to `artifact.sha256` for a
     `stable` build.
6. **Eval results on the deployable artifact**, against the metrics and gates in
   `docs/router-model-contract.md` §10 — including the safety three
   (`falsePositiveActionRate`, `missingSlotExecutionRate`,
   `staleContextMisuseCount`), which are not traded against accuracy.
7. **Conversation state stays LODNARB's.** The host is given what it may use and is
   reset between independent decisions. The spike found an engine reaching back
   into earlier turns to fill a slot the current prompt left empty
   (`staleContextMisuseCount`, gated at zero).

### 5a. How the FunctionGemma host parses — and why the parser is not ours

FunctionGemma emits a special-token grammar:

```
<start_function_call>call:set_timer{minutes:20}<end_function_call>
```

**LiteRT-LM parses that itself.** `ConversationConfig(automaticToolCalling = false)`
makes `Conversation.sendMessage` return the parsed calls as
`Message.toolCalls: List<ToolCall>` — name plus an argument map — instead of
invoking them. So the host's job is the part that *is* LODNARB's: turning
`(name, Map<String, Any?>)` into `{tool, parameters}`, strictly.

Three reasons this is the right boundary, and the third is the decisive one:

- the grammar is versioned with the runtime and with the artifact's embedded
  prompt template. A hand-written copy is a second opinion that drifts the first
  time either moves;
- a parse failure is then Google's to fix rather than ours to guess at;
- **`automaticToolCalling = false` is the safety property, not a convenience.**
  With it unset, the runtime calls the tool and feeds the result back to the model
  — bypassing the grounding screen, the confirmation gate and the dispatcher, all
  of which live on the far side of the Binder boundary. The `OpenApiTool.execute`
  implementation in `FunctionGemmaNative` therefore *throws*, loudly, naming the
  tool: it is unreachable while the flag is right, and if it is ever reached the
  correct outcome is a failed turn, not an action nobody screened.

**LODNARB's tool schemas are declared verbatim.** Each element of the `toolsJson`
array the app already sends becomes one `OpenApiTool`; the runtime renders the
`<start_function_declaration>` grammar. So LODNARB describes its tools once, in
`lib/tools/tool-registry.ts`, and neither the app nor the host carries a
FunctionGemma prompt template — **and there is no name-translation table.** A tool
name this build cannot dispatch travels unchanged and is refused by the shared
screen as `unknown-tool`, which blames the version skew rather than the user.

**A fresh `Conversation` per completion**, and again for two independent reasons:
§5 item 7 requires the host to be reset between decisions, and the runtime
*refuses* the alternative — a second user message after an unanswered tool call
fails with `Failed to apply template: invalid operation: Tool call must be
followed by a tool response`, because in the runtime's world a call is answered,
and LODNARB's design is that it is answered somewhere else entirely.

**Greedy sampling** (`topK = 1`, `temperature = 0`). A router that can answer the
same request two ways is not measurable against an eval corpus, and every gate in
`docs/router-model-contract.md` §10 assumes it is.

**What is not reported**: no `prefixTokens` (this LiteRT-LM release exposes no
token count for a conversation, and `0` would read as "the tool schemas cost
nothing"), and no `maxNewTokens` echo (it takes no per-call output cap, so the
parameter was not applied and echoing it would say it was). Absent is a value.

### 5b. The failure LiteRT-LM does not return

**A malformed `.litertlm` aborts the process.** It is a native `CHECK`, not an
error return:

```
litert_lm_loader.h:93] Check failed: Initialize() is OK
  (INVALID_ARGUMENT: Invalid magic number or failed to read: ...)
Fatal signal 6 (SIGABRT) ... >>> com.postcog.lodnarb:router <<<
```

Observed on device, 2026-09-24. Nothing crosses the JNI boundary, so no exception
reaches Kotlin and no `try`/`catch` can help. Three consequences, and it is worth
being precise about which are fixes and which are containment:

- **The main process survives**, because the runtime is not in it. This is the
  separate process earning its keep for a reason it was not designed for.
- **The in-flight call is failed as `ERR_SERVICE_DIED`** by the client's death
  recipient, so the turn escalates to the chat model rather than hanging. (Without
  that, it hangs: the instrumentation test, which binds without a death recipient,
  did exactly that for its full timeout before the guard below existed.)
- **The common case is caught before the runtime is asked.** `FunctionGemmaNative`
  reads the artifact's first eight bytes and requires `LITERTLM`, so a path
  pointing at something that is not a LiteRT-LM bundle is `ERR_MODEL_LOAD` with the
  path in it.

**That guard is partial and is documented as partial.** A file with the right
magic and a corrupt body, a truncated bundle, or one built for an incompatible
schema version still aborts. Validating further would mean reimplementing the
runtime's own reader, and a half-copy of a format we do not own is a worse
guarantee than none.

### 5c. The packaging the runtime requires — measured on device, 2026-09-28

The host was never the blocker. Whether an artifact produces tool calls at all is
a property of **the metadata inside the `.litertlm`**, and one wrong field there is
the difference between structured calls and a runtime error. This section is what
that field is, established against the pinned 0.9.0-beta rather than against the
desktop runtime or the model card.

**What decides whether `Message.toolCalls` is ever non-empty.**
`Conversation.sendMessage` calls `LiteRtLmJni.nativeSendMessage`, which returns a
JSON string, and `Conversation$Companion.jsonToMessage` reads
`tool_calls[].function.{name, arguments}` out of it. **The Kotlin layer parses no
model output whatsoever.** So `toolCalls` is non-empty exactly when the native
`ModelDataProcessor` emitted `tool_calls` — and which processor runs is chosen from
`LlmMetadata.llm_model_type`, nothing else.

**`LlmModelType` is a oneof of messages, not an enum**, which is why "the model
type" is a field you set rather than a string you write
(`runtime/proto/llm_model_type.proto` at tag `v0.9.0-beta`):

```proto
oneof model_type {
  GenericModel generic_model = 1;   Gemma3N gemma3n = 2;
  FunctionGemma function_gemma = 3; Gemma3 gemma3   = 4;
  Qwen3        qwen3         = 5;   Qwen2p5 qwen2p5 = 7;
}
```

**`function_gemma` is recognized in 0.9.0-beta** — the shipped
`liblitertlm_jni.so` carries `FunctionGemmaDataProcessor`,
`litert.lm.proto.FunctionGemma` and the FunctionGemma prompt template. No newer
runtime is needed and no converter upgrade is needed.

| `LlmMetadata` field | Required | Value |
|---|---|---|
| 6 `llm_model_type` | **yes** | `function_gemma` (oneof field 3) present; an **empty** body is sufficient |
| 7 `jinja_prompt_template` | **must be ABSENT** | see below — this is the blocker |
| 3 `prompt_templates` | no | not consulted for this model type |
| 1 / 2 / 5 | as converted | `start_token` `[2]`; `stop_tokens` `<end_of_turn>`, `<start_function_response>`; `max_num_tokens` |

Nothing else is needed. Every FC option — `code_fence_start`, `code_fence_end`,
`open_quote`, `close_quote`, `function_response_start`, `syntax_type` — has a C++
default in `function_gemma_data_processor_config.h`, and the FC special tokens are
already in the stock SentencePiece model.

#### The template is the blocker, and it is the opposite of the obvious guess

Three variants, differing **only** in the metadata section, each run through
`RouterEngineDeviceTest` on the real `:router` process:

| | Metadata | Result |
|---|---|---|
| **A** | `function_gemma {}`, no jinja template | **OK** — structured `toolCalls` |
| **B** | `function_gemma {}` + `jinja_prompt_template` = the official HuggingFace `chat_template.jinja` | **`ERR_ENGINE_FAILED`: `Failed to apply template: undefined value (in template:69)`** |
| **C** | `function_gemma { use_template_for_fc_format: true }` + the same HF template | **OK** — decisions identical to A on every prompt tried |

**So the failure is caused by shipping the model's own published chat template,
and is cured by leaving it out.** Line 69 of `chat_template.jinja` is
`declaration:{{- tool_data['function']['name'] -}}`, inside
`format_function_declaration`. With `use_template_for_fc_format` at its default of
false, `FunctionGemmaDataProcessor::FormatTools` converts each declared tool to a
**pre-rendered FC string** through `FormatToolAsFc` before the template ever sees
it — so `tool_data['function']` is undefined, and minijinja says so. The runtime's
own built-in template expects exactly that and does `{{- tool | trim }}`.

**Prefer A, and not merely because it is shorter.** A is what Google's own
`tiny_garden.litertlm` does — `google/functiongemma-270m-it` ships a converted
artifact whose metadata is `function_gemma { constraint_mode: … }` and which
carries no template at all. And A and C are *not* interchangeable renderers: the
HF template orders declaration properties with `| dictsort`, alphabetically, while
the C++ `FormatObjectAsFc` iterates `nlohmann::ordered_json` in **insertion
order**. Two packages that agree on a one-property tool will disagree on a real
one, and the disagreement would land in training-serving parity rather than in an
error. `docs/router-model-contract.md` §5a is where that becomes a manifest rule.

#### The system prompt is trimmed before the model sees it

`ConversationConfig.systemInstruction` becomes `messages[0]` with role `system`,
and the built-in template renders it as a `developer` turn — the system prompt
trimmed, a blank line, then the function declarations, all inside one
`<start_of_turn>developer` … `<end_of_turn>` block.

**That `| trim` is not cosmetic.** If a release manifest's system-prompt digest is
taken over text with leading or trailing whitespace, the digest identifies a string
the model is never shown. Hash the trimmed form, or say in the manifest that the
digest covers the pre-trim text — but do not leave the two silently different.

#### Duplicate argument keys are collapsed, first-wins, below anything LODNARB can see

The FC parser is Rust (`runtime/components/tool_use/rust/fc_parser.rs`), and on a
repeated key it **keeps the first value and continues**:

```rust
if seen_keys.contains(&key) {
    eprintln!("Ignoring duplicate key: {}", key);
    continue;
}
```

`Ignoring duplicate key: ` is present in the shipped 0.9.0-beta `.so`, so this is
the behaviour of LODNARB's actual runtime and not of some later release. It is **not
an error**, and the collapse happens beneath the API: `ParseTextAndToolCalls`
consumes the `<start_function_call>` … `<end_function_call>` block, so the raw text
is not recoverable from `Message.contents` either. **A host cannot observe that a
duplicate occurred.**

**Nothing in this lane changes because of that, and that is the considered answer
rather than a shrug.** Whichever duplicate survives still has to be evidenced in
the user's own words or the grounding screen refuses the call, so the device is
more permissive than the reference evaluator in a direction that is already
fail-closed. What must not happen is the reverse repair — loosening the evaluator's
parser to match the device. See `docs/router-model-contract.md` §14.

#### Two runtime defaults that look like they matter and do not, and one that does

- **`ExperimentalFlags.enableConversationConstrainedDecoding` is `false`**, and
  LODNARB does not set it. So a package declaring
  `constraint_mode: CONSTRAINT_MODE_FUNCTION_CALL_ONLY` — as Google's own
  `tiny_garden.litertlm` does — is **inert here**: the model is not forced into
  emitting a call, and a chat turn can still come back with none.
- **`ExperimentalFlags.convertCamelToSnakeCaseInToolDescription` is `true`.** It is
  read only in `ToolManager`'s reflection path, over Kotlin `KFunction` parameter
  names. LODNARB declares tools as `OpenApiTool` JSON, which passes through verbatim,
  so no argument name is rewritten under us — but it is a default that would start
  renaming things the day the host moved to a reflection-based tool surface.
- **The one that does: `automaticToolCalling`.** See §5a. It is a
  `ConversationConfig` field rather than an `ExperimentalFlags` one, and it is the
  only flag in this lane whose wrong value performs an action.

#### What the device actually said

Stock FunctionGemma, LODNARB's own tool schemas, the three request shapes the
contract distinguishes:

```
[complete]   "Set a timer for 20 minutes."   -> set_timer{minutes:20}
                                              + set_alarm{time:"2026-09-28 09:15:00+02:00"}
[no-tool]    "What do you think about the weather in general?"
                                             -> set_timer{minutes:10}
                                              + set_alarm{time:"2026-09-28 09:15:00+02:00"}
[incomplete] "Set an alarm."                 -> set_alarm{time:"2026-09-28 09:15:00+02:00"}
```

All three `code: "OK"`, `decision` present, no `raw`. `{minutes: 20}` came back
**typed**, which is the whole claim: the runtime parsed the grammar and the host
did not.

**The quality result in that transcript is worth as much as the packaging one and
should not be read past.** Every `set_alarm.time` is the turn's own reference
instant, copied out of the `[Time context: …]` block protocol v3 puts in front of
the message — on a turn that asked for no alarm, and on a turn that was not a
request at all. That is §2b's rule being earned rather than argued: the reference
instant is context and never evidence (`lib/router/grounding.ts`), so all three of
those `set_alarm` calls are refused before any dispatcher sees them. It is also the
clearest available statement of what the model side still owes — see §6 item 6 and
`docs/router-model-contract.md` §14.

### What a FunctionGemma host must *not* do

- **Do not send a confidence score**, and do not treat one as a gate.
- **Do not normalize units.** `"two hours"` → `minutes: 2` is *grounded* and wrong
  by a factor of 60; LODNARB's dispatcher normalizes and the eval corpus measures.
  A per-tool fix-up wrapped around the model turns a measurable defect into a
  hidden one.
- **Do not fall back to another engine**, ever, for any reason.
- **Do not send model prose as a tool name.** An unparseable proposal must arrive
  as an unparseable proposal.
- **Do not report a failure as a decision.** A failed run is `ERR_ENGINE_FAILED`
  and unreadable output is `ERR_MALFORMED_OUTPUT` — never `OK` with an empty
  `calls`, and never `ERR_ENGINE_UNSUPPORTED`. See §4a.
- **Do not send `raw` in an ordinary production reply.** LODNARB does not ask for it
  and has nowhere to put it on a chat turn. The raw output, the parse status and the
  parse errors belong in the host's own debug and evaluation record, beside the
  input that produced them — see §4.

---

## 6. What is done, and what is left

Done — LODNARB side, and routing real messages:

- the backend registry, the persisted `preferred_router` choice and the Settings
  control;
- the canonical `RouterProposal` → screen → `RouterDecision` pipeline;
- **tool schema v2 grounding** (§2b), derived from `lib/tools/tool-registry.ts`;
- **the orchestrator call site** (§2a) — one, in `processMessage`, before the
  model-loaded check;
- **execution through the shared dispatcher** — confirmation gate, parameter
  normalization and the temporal guard, none of them duplicated;
- router protocol v3 on the wire — the engine named on every engine-running call, and
  the turn's frozen `{ referenceTime, timeZone }` on every completion — with the §4a
  code vocabulary: `ERR_ENGINE_UNSUPPORTED`, `ERR_ENGINE_FAILED`,
  `ERR_MALFORMED_OUTPUT`, `ERR_INVALID_REQUEST`, and no fallback;
- **LODNARB's temporal screen** (`docs/router-temporal-rules.md`) — a routed scheduling
  call's temporal arguments re-derived from the user's own words with
  `lib/scheduling/parse.ts`, and a disagreement refused rather than rewritten;
- the normalized-envelope reader, backend-neutral and failing closed;
- **the FunctionGemma runtime path** (§5) — LiteRT-LM linked into `:router`, the
  adapter, the per-engine availability gate, the dispatch branches, the normalizer,
  and `functiongemma` in `RouterEngines.HOSTED`. Verified on device (§8b).

Left, and none of it blocks either engine:

1. **The router model install path.** There is no download, verification,
   activation or rollback for a router artifact yet — `lib/router-model/` is types
   and validators with no caller, and `docs/router-model-contract.md` §15 lists
   what remains. Today a model is `adb push`ed to the spike path and loaded from
   the developer screen, which is fine for a developer and is not a feature.
2. **Bundled-baseline packaging.** `docs/router-model-contract.md` §7 decided a
   build-time copy into the APK. Until that exists, a fresh install has no router
   model, `probe()` answers honestly, and every turn escalates.
3. **Per-turn route metadata.** A routed turn records no generation metadata,
   because there was no generation. `RouterDecisionDiagnostics` already carries the
   backend, the engine, the transport timings and the screen's verdicts; persisting
   that per message — route, rule/handler, model invoked yes/no, tool, result — is
   the roadmap item already named in `docs/ROADMAP.md`. Right now a refusal is
   visible only as a `__DEV__` log line.
4. **A `returnsData` routing path, if it is ever worth one.** Those tools escalate
   today because turning data into a sentence needs a language model. Nothing is
   lost — the model route runs the tool exactly once, in the query loop that was
   built for it — but the router saves nothing on those turns.
5. **Ungating the Settings control**, once (1) and (2) make the choice meaningful
   in a non-developer build.
6. **A LODNARB router MODEL for FunctionGemma** — §5 items 5 and 6. Nothing has yet
   been trained, exported, verified or evaluated *as LODNARB's router*. The runtime
   runs any correctly packaged `.litertlm` it is handed — **correctly packaged is
   now a specific requirement and not a formality**, see §5c — so what is missing
   is the model, not the lane. The device runs in §8b and §8c used a third-party
   fine-tune and a stock base respectively, and both are evidence about the RUNTIME
   only. Their routing was, for the record, poor — *"Set a timer."* with no duration
   produced `minutes: 30`, and under protocol v3 the stock base answered a pure
   chat turn with a `set_alarm` whose time it lifted out of the `[Time context: …]`
   block. Both are statements about those artifacts and, incidentally,
   demonstrations of why §2b's grounding screen refuses arguments the user never
   said.

---

## 7. Files

| File | |
|---|---|
| `lib/router/types.ts` | the backend contract, the canonical result, `RouterRefusalKind` |
| `lib/router/registry.ts` | the one table: ids, labels, engine strings, artifact extensions. Pure |
| `lib/router/preference.ts` | the persisted choice, normalized on read |
| `lib/router/protocol.ts` | `ROUTER_PROTOCOL_VERSION` and the supported schema versions |
| `lib/router/host.ts` | "does this build carry a router host at all" — synchronous, and the only file above the transport that knows where the answer comes from |
| `lib/router/envelope.ts` | the normalized `decision` reader. Backend-neutral, fails closed |
| `lib/router/grounding.ts` | **tool schema v2 evidence table** — the required lists read from the registry |
| `lib/router/screen.ts` | the injectable seam over that table, shared by every backend |
| `lib/router/decide.ts` | proposal → decision, and the three screens in order. Pure; no transport, no database |
| `lib/guards/utterance.ts` | what the user's words say about WHICH action and WHOSE target. Pure; shares `SCHEDULING_TRIGGERS` with the parser |
| `lib/guards/admission.ts` | the admission rules (§2e). Pure, engine-blind, refusal-only; also called by the parser, the model route and the dispatcher |
| `lib/router/route.ts` | host gate → selected backend → proposal → decision |
| `lib/router/backends/needle3.ts` | the Needle adapter — the only Needle-aware file |
| `lib/router/backends/functiongemma.ts` | the FunctionGemma adapter — no parser, no filename, no raw text |
| `native/android-router/FunctionGemmaNative.kt` | the FunctionGemma runtime adapter: LiteRT-LM `Engine`/`Conversation`, `automaticToolCalling = false`, one conversation per completion, the `LITERTLM` header guard |
| `native/android-router/FunctionGemmaDecision.kt` | `ToolCall` → `{tool, parameters}`, strictly. Pure; no Android, no LiteRT-LM |
| `native/android-router/RouterEngineAvailability.kt` | the per-engine gate. Lazy suppliers, so one engine is never loaded to answer for another |
| `native/android-router/RouterResultCodes.kt` | the `:router` half of the wire vocabulary, and the FunctionGemma stage → code mapping |
| `native/android-router/RouterHostControl.kt` | host control v1 (§3a): version, SHA-256, `RouterResidentState`, `RouterHostCore` (load / init / reset / atomic prepare) behind an engine-driver port. Pure JVM |
| `native/android-router/RouterArtifactGuard.kt` | which file a preparation may open, and its fingerprint |
| `lib/router/host-control.ts` | the TypeScript reader and comparator for the host-control identity |
| `lib/router/developer-bypass.ts` | the minted developer-bypass capability |
| `native/android-router/test/*.kt` | JVM unit tests for the three above — `./gradlew :app:testDebugUnitTest` |
| `native/android-router/androidTest/RouterEngineDeviceTest.kt` | the on-device check: binds the real service, loads a real artifact, reads real envelopes |
| `lib/orchestrator/orchestrator.ts` | `tryRoutedToolCall` — the one call site |
| `lib/tools/tool-registry.ts` | `toolDescription()`, so a routed proposal's prose comes from here |
| `native/android-router/RouterEngines.kt` | hosted engines and the protocol version, read by both processes |

Held by tests: engine knowledge confined to one adapter, no backend id branched on
outside the table, no model filename anywhere, no confidence in any code, the
grounding table exhaustive against `MVP_TOOLS`, and exactly one production importer
of `lib/router` — the orchestrator.

---

## 8. Build verification

Verified by compiling, not by inspection. On 2026-09-23, with NDK 27.1.12297006,
JDK 17 and the Needle vendor drop present:

```
LODNARB_ENABLE_ROUTER=1 npx expo prebuild --platform android --clean
./gradlew :app:compileDebugKotlin     # BUILD SUCCESSFUL — AIDL v2 + all router Kotlin
./gradlew :app:assembleDebug          # BUILD SUCCESSFUL — includes liblodnarb_needle_jni.so
```

And the removal path, which is the one a default build depends on:

```
npx expo prebuild --platform android  # no flag
# → router Kotlin and both AIDL files removed from the generated tree
./gradlew :app:compileDebugKotlin     # BUILD SUCCESSFUL
```

One thing this found rather than assumed: `RouterEngines.kt` is a new file, and
`plugins/with-needle-router.js` copies Kotlin **by explicit name**. An unlisted file
is never copied (so the build fails on a missing symbol) and never removed (so a
later default build carries router Kotlin it should not have). The plugin's list now
includes it, and `plugins/__tests__/with-needle-router.test.ts` asserts the list
equals the directory's actual contents — the previous assertion used
`arrayContaining`, which could not catch an addition.

### 8a. With the FunctionGemma runtime, 2026-09-24

Same toolchain. Re-run after LiteRT-LM was added:

```
LODNARB_ENABLE_ROUTER=1 npx expo prebuild --platform android --clean
./gradlew :app:compileDebugKotlin          # BUILD SUCCESSFUL
./gradlew :app:testDebugUnitTest           # BUILD SUCCESSFUL — 34 tests, 0 failures
./gradlew :app:compileDebugAndroidTestKotlin  # BUILD SUCCESSFUL
./gradlew :app:assembleDebug               # BUILD SUCCESSFUL
```

Packaged native libraries, read out of the APK rather than assumed:

```
lib/arm64-v8a/liblitertlm_jni.so     20,208,240
lib/arm64-v8a/liblodnarb_needle_jni.so    942,848
lib/x86_64/liblitertlm_jni.so        23,839,568
```

**That asymmetry is the point.** Needle is vendored for arm64-v8a only, LiteRT-LM
ships arm64-v8a and x86_64, so an x86_64 device carries exactly one working engine.

And the removal path, which a default build depends on:

```
npx expo prebuild --platform android  # no flag
# → router Kotlin, both AIDL files, the litertlm dependency, the test deps,
#   the instrumentation runner, and app/src/test + app/src/androidTest entirely
./gradlew :app:compileDebugKotlin     # BUILD SUCCESSFUL, and no router classes in the output
```

Two things this found rather than assumed, both now held by tests:

- **the Kotlin metadata ceiling.** `litertlm-android:0.17.1` — the current release —
  fails `compileDebugKotlin` outright against this app's Kotlin 2.1.0. That is what
  the 0.9.0-beta pin in §5 is, and a test asserts the coordinate is pinned rather
  than floating;
- **the test source sets are ours to clean up.** The React Native template writes
  neither `app/src/test` nor `app/src/androidTest`, so the plugin removes them
  whole — otherwise a default build's tree keeps an empty `src/test/java` and "is
  this a default build?" stops being answerable by looking.

### 8b. On device, 2026-09-24 — the part nothing off-device can answer

Android 15 emulator, x86_64, `:app:installDebug` + `:app:installDebugAndroidTest`,
driven by `RouterEngineDeviceTest`. **9 tests, 0 failures, 0 skipped.**

Observed, from logcat rather than from an assertion's word:

```
Start proc …:com.postcog.lodnarb:router                 # a separate process
nativeloader: Load …/lib/x86_64/liblitertlm_jni.so … ok
litert_lm_loader.cc: major_version: 1 minor_version: 5
model_resources_litert_lm.cc: model_type: TF_LITE_PREFILL_DECODE
tflite: XNNPack weight cache: written to …/cache/functiongemma/…xnnpack_cache
session_basic.cc:265] RunPrefill:
session_basic.cc:451] RunDecodeSync
LodnarbRouterDeviceTest: decision={"calls":[{"tool":"set_timer",
                                 "parameters":{"minutes":20}}],"withheldCalls":[]}
```

That last line is the claim in full: a real `.litertlm`, opened by LiteRT-LM inside
`:router`, given LODNARB's own tool schemas over AIDL, answering in LODNARB's own terms.

In the same run, on the same bound service:

```
LodnarbNeedle: java.lang.UnsatisfiedLinkError:
  dlopen failed: library "liblodnarb_needle_jni.so" not found
```

**Needle unavailable and FunctionGemma working, simultaneously.** Under the old
single `if (!NeedleNative.available)` gate that was impossible; it is the per-engine
gate demonstrated rather than argued.

The artifact used was a **third-party community FunctionGemma fine-tune**, not a
LODNARB router model. It is evidence about the runtime and about the envelope, and
none whatsoever about routing quality — see §6 item 6.

Still not verified, and still needing the Needle device procedure in
`docs/experiments/needle-router-service-spike.md`: everything about Needle itself on
arm64 hardware, and an engine mismatch after a load.

### 8c. On device, 2026-09-28 — the packaging question

Same emulator (Android 15, x86_64), same procedure as §8b, against a stock
FunctionGemma artifact rather than a fine-tune. **10 tests, 0 failures, 0
skipped**, plus `:app:testDebugUnitTest` green.

What this run added over §8b, which had only shown that a completion comes back:

- **variant A** (`function_gemma`, no embedded template) returns **structured**
  `Message.toolCalls` for all three request shapes — a call, a chat turn, and a
  request missing its required argument. §5c has the transcript;
- **variant B** (the same artifact plus the official HF `chat_template.jinja`)
  fails with `Failed to apply template: undefined value (in template:69)`,
  reproducing on Android the error previously seen only under desktop
  `litert-lm-api 0.17.1`. **The desktop failure was never a desktop-only
  failure**, and the two runtimes' built-in FunctionGemma templates are in fact
  byte-identical (sha256 `38fed4d8…`, 4666 bytes, extracted from both AARs);
- **variant C** (`use_template_for_fc_format: true` plus that template) works, and
  agreed with A on every prompt tried — which is what makes the ordering
  divergence in §5c a real hazard rather than a theoretical one, because no
  smoke test of this size would catch it.

The variants were produced by rewriting only the `LlmMetadata` section of one
artifact in place: the container records each section as an `(end, begin)` pair in
its header FlatBuffer, and this section is followed by padding, so a variant costs
14 KB written with `dd` rather than a 288 MB push. Worth knowing, because pushing
a full artifact while the emulator's `/data` was tight left its package manager
unreachable until a reboot.

Two device tests were **stale on this branch and did not compile** until this run:
three `complete(...)` call sites still used the pre-v3 signature, and
`hostedEnginesIncludesBothAndTheProtocolIsTwo` still asserted `2`. Both are fixed,
the second renamed. The protocol-3 change landed without them, which is the kind of
gap `:app:assembleDebugAndroidTest` catches only when someone runs it.

Still not verified, and unchanged from §8b: everything about Needle itself on
arm64 hardware, and an engine mismatch after a load.
