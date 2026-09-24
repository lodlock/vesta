# Router backends — the selectable tool-routing lane

**Status: the lane is wired and routes real chat messages. Needle 3 is hosted;
FunctionGemma is declared, offerable and honestly unavailable until an Android
runtime for it exists.**

An admitted routing decision now executes: `processMessage` asks the selected
backend before it asks the chat model, and a grounded, non-destructive,
non-read tool runs through the existing dispatcher with **no generation at all**.
Everything else escalates to the model route unchanged — see §2a.

Vesta's tool routing is not one runtime. This document defines the backend
registry that makes it selectable, the canonical result every backend produces,
and — the part someone else has to implement — exactly what a router host must do
before a second engine can execute requests.

It is the runtime counterpart to `docs/router-model-contract.md`, which owns the
deployable artifact: manifests, versioning, verification, updates and rollback.
That document answers *what a router model is*; this one answers *how Vesta picks
one and talks to it*.

---

## 1. First, a correction worth making explicitly

Two things are easy to assume and are not true of this repository today, and every
plan built on them goes sideways.

**`lodlock/vesta-router` is not a runtime service.** It is a training and release
repository: corpora, tool schemas, training configuration, fine-tune and export
scripts, eval harness, promotion gates, release manifests and an update index. Its
seam with Vesta is **two JSON documents** — a manifest and an update index — plus
ordinary HTTPS GETs for release assets. It exposes no API, listens on no port and
runs no inference for the app. `docs/router-model-contract.md` §2 is the boundary.

**There is no network IPC between Vesta and anything.** The router host is an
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
| **Run** it on the phone and answer Vesta's Binder calls | **On-device, in `:router`.** A runtime linked into that process, with a JNI bridge of its own. Nothing on Ubuntu can do this job. |

An Ubuntu-side HTTP service is a perfectly good **development harness** — a way to
exercise the envelope and the corpus without a phone — and it is not a shippable
router. If one is built, it should speak the same normalized envelope as §4 so the
on-device host is a port rather than a rewrite.

---

## 2. What is selectable, and where the choice lives

```
user request
  → selected router backend            lib/router/preference.ts + lib/router/backends/
  → normalized proposal                RouterProposal        — the engine's output, in Vesta's terms
  → Vesta's grounding screen           lib/router/screen.ts   — shared, identical for every backend
  → canonical decision                 RouterDecision
  → existing validation / permission / tool execution path
```

| Backend id | Engine string | Artifact | Hosted today |
|---|---|---|---|
| `needle3` | `needle` | `.cact` | **yes** |
| `functiongemma` | `functiongemma` | `.litertlm` | no — see §5 |

**Neither is labelled best, recommended or preferred.** They have not been
benchmarked against each other, and a test asserts that neither label nor
description contains a word that implies a ranking
(`lib/router/__tests__/registry.test.ts`). `needle3` is the default because it is
the only backend whose engine this build hosts — a statement about what exists, not
a judgement.

**The choice is persisted** in the `config` table under `preferred_router`,
following the pattern `lib/llm/perf-config.ts` and `lib/models/download-retry.ts`
already use: one key, read at the moment a decision is needed rather than cached,
and normalized on the way out. A stored id this build no longer carries falls back
to the default instead of crashing or routing somewhere the user did not pick.

**The control** is Settings → *Tool routing (developer)*, gated behind
`VESTA_ENABLE_ROUTER=1` with the rest of the router surface, and it **stays there
for now**. The gate is not caution for its own sake and it is not stale either: a
default build links no router runtime at all, so `hostPresent()` is false, the lane
answers `unavailable` synchronously, and a control in the ordinary Settings flow
would still be a choice with no visible effect on the overwhelming majority of
builds. Ungating it is a decision to take once a router model ships with the app --
which needs the install path in section 6 — not a consequence of the lane being
wired.

### The ownership boundary, and why there are two result types

> **The router PROPOSES. Vesta DECIDES.**

A backend returns a `RouterProposal` — what the engine said, normalized — and
nothing more. Only `decide()` turns a proposal into a `RouterDecision`, because the
grounding screen, the missing-slot rule and normalization are Vesta's and must be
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
Vesta has no execution semantics for several actions in a turn — no ordering, no
partial-failure story, no single confirmation to show — and running the first would
act on something the user never saw.

### Which outcome a refusal becomes, and why the refusal KIND decides

`RouterCallVerdict.refusal` is a value, not a sentence, because the four kinds
belong to different people and cannot all produce the same outcome:

| Refusal kind | Whose problem | Outcome |
|---|---|---|
| `not-an-action` | nobody's — the router proposed `general_chat`, i.e. it classified the turn as conversation | `chat` |
| `missing-slot` | the user's — a required argument was not supplied | `ask` |
| `ungrounded` | the model's — the argument is present and the request contains nothing it could have come from | `ask` |
| `unknown-tool` | the build's — the router named a tool this app cannot dispatch, i.e. a model/app version skew | `error` |

That last row is the one worth stating. Reporting an unknown tool as a question the
user must answer would blame them for a version skew — and recovering the
distinction by matching English out of `reason` is how a guard acquires a dependency
on its own error prose.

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
| `ask` | Vesta refused to act, **and the turn escalates rather than ending** |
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

**The proposal line comes from Vesta's registry, not from the router.** A router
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
- **Two tools cannot be screened at all**, and that is stated rather than buried.
  `get_calendar_events` and `get_time` have no required arguments, so grounding can
  refuse nothing: for those, **classification is the only defence**, and the eval
  corpus has to carry the traps ("My calendar is a disaster this week.").

**Grounding is not correctness.** `"Set a timer for two hours."` answered with
`minutes: 2` is *grounded* — the user did say a duration — and wrong by a factor of
60. It is admitted, and it is caught by the dispatcher's normalization and measured
by the eval corpus. A per-tool fix-up here would turn a measurable defect into a
hidden one.

**Tool schema v1 is no longer reachable from the screen.**
`lib/router-spike/grounding.ts` survives as the spike's historical surface. A v1
model talking to this build gets `unknown-tool` for `control_light` and `open_app`,
and `missing-slot` for a `set_timer` carrying `duration_seconds` instead of
`minutes`. Both are refusals, and both escalate rather than acting.

---

## 3. Router protocol v2 — the wire


**The version moved from 1 to 2, and a release manifest must declare 2.**

v1 had `loadModel(path)`: it loaded whatever engine the `:router` process happened
to be built around, and nothing on the wire said which. Correct with one engine,
silently wrong with two — a request could be answered by an engine the caller did
not select and reported under the one it did.

v2 makes the engine **explicit and refusable**.

```aidl
interface IVestaRouter {
    int pid();
    String status();
    oneway void loadModel(String engine, String modelPath, IVestaRouterCallback callback);
    oneway void initRouter(String engine, String systemPrompt, String toolsJson,
                           String toolIndexPath, IVestaRouterCallback callback);
    oneway void complete(String engine, String input, int maxNewTokens,
                         int bufferCapacity, IVestaRouterCallback callback);
    oneway void reset(IVestaRouterCallback callback);
    oneway void simulateCrash(int delayMs);
}
```

The engine is named on **every** engine-running call rather than remembered from
the load, because a remembered mode can drift from what the caller believes and a
parameter cannot.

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

`RouterEngines` (`apps/mobile/native/android-router/RouterEngines.kt`) holds the
hosted list and the protocol version, read by **both** processes, so the "is it
available" answer and the "will you load it" answer cannot disagree.

---

## 4. The normalized completion envelope

**Vesta does not contain a parser per engine.** An engine's native output is its
own business — a grammar-constrained blob, a token stream with markers, a
function-call format that changes between model revisions. Teaching the app all of
them means rebuilding the app every time a runtime it does not own changes its
mind, and it means the second engine's quirks leak into the first engine's path.

So **the host normalizes**, and Vesta reads one schema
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

- **`tool` is a Vesta tool name** from the surface named by
  `compatibility.toolSchemaVersion` — i.e. `lib/tools/tool-registry.ts` for v2 —
  and `parameters` uses the argument names the dispatcher expects. Translating from
  the engine's own vocabulary is the host's job, not the app's.
- **No confidence field.** Not optional, not ignored: there is nowhere to put it,
  and a host that sends one has it dropped. See §2.
- **Omit what you did not measure.** A timing the host did not take is absent. `0`
  on a queue row reads as proof of no contention, and `0` on a rate row reads as
  perfect.
- **Do not send `raw` in ordinary production IPC.** Vesta does not ask for the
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
  requires it, and Vesta will not fall back to reading it in place of a
  `decision` it could not parse.

How Vesta reads it, all of it failing closed: a `decision` that is not an object,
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

| Code | Means | Vesta's response |
|---|---|---|
| `OK` | The engine ran and `decision` is readable. An empty `calls` under `OK` is a **successful classification of conversation** — a routing answer, not a failure. | `chat`, or `act`/`ask` once the screen has run |
| `ERR_ENGINE_UNSUPPORTED` | This host does not run the named engine, or another engine is already resident. A **compile-time / process fact**; nothing was loaded and nothing ran. | `error`, escalates |
| `ERR_ENGINE_FAILED` | The engine was hosted and loaded, and **inference or the runtime failed during the turn**. The selection was right; the run was not. | `error`, escalates |
| `ERR_MALFORMED_OUTPUT` | **Inference completed** and its output could not be parsed into a routing result. A finding about the engine, not about the transport. | `error`, escalates |

The transport codes — `ERR_SERVICE_DIED`, `ERR_TIMEOUT`, `ERR_BIND_FAILED`,
`ERR_REMOTE`, `ERR_MALFORMED_ENVELOPE` and the rest — are the main process's own
and are listed in the source. A host does not send them.

**Three rules, and they are the reason this table exists.**

1. **A failed run is never `OK` with an empty `calls`.** Downstream they are
   identical — Vesta escalates both to the model and the user sees no difference —
   which is exactly what makes the collapse tempting and exactly why it is wrong.
   A crashed engine and an engine that decided there was nothing to do are one row
   apart in a diagnostics screen, one line apart in a bug report and opposite
   verdicts in an eval run, and after the fact **nothing can separate them again**.
   This is the same rule the rest of Vesta follows for measurements: absent is a
   value, `0` is a claim, and here "no calls" is a claim.
2. **A runtime fault is never `ERR_ENGINE_UNSUPPORTED`.** That code asserts
   something about what the build hosts, and Settings, `probe()` and the
   `hostedEngines` report all read it that way. A fault reported under it sends a
   reader to the build configuration for a problem that is not there.
3. **`ERR_ENGINE_FAILED` and `ERR_MALFORMED_OUTPUT` are not interchangeable
   either.** "It did not run" and "it ran and produced nonsense" lead to different
   investigations — the first to the host's log and the runtime, the second to the
   model, the prompt and the eval corpus.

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

The `needle` engine returns its output as `raw` and Vesta parses it, in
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

## 5. What a FunctionGemma host must implement

Vesta's side is done. Everything below is the other side of the contract, and the
first three items are the ones without which nothing runs.

1. **A FunctionGemma runtime inside `:router`, with a JNI bridge of its own** —
   the way `NeedleNative` is one for Needle. It must be safe to call from the
   service's single worker thread, and it must not be touched from the main process
   (loading the library in the wrong process voids the whole design).
2. **A branch per engine in `VestaRouterService`.** `loadModel`, `initRouter` and
   `complete` dispatch on the engine name. The `else` arm is a refusal, not a
   fall-through — a `when` whose last branch catches an unknown engine would send
   it to whichever runtime happened to be written last.

   **And `submit()`'s availability gate has to become per-engine.** It currently
   reads `NeedleNative.available` and refuses *every* operation when the Needle
   library did not load — correct with one engine, and wrong the moment there are
   two, because a build whose Needle library is missing would refuse calls for an
   engine that is perfectly fine. The line is flagged in the source with a comment
   pointing here; it is the one existing line that must change, rather than a line
   to be added.
3. **`RouterEngines.HOSTED` gains `functiongemma`** — and only once (1) and (2)
   exist. Naming an engine that is not linked in makes the app report a backend as
   available and refuse it at the moment the user tries to use it.
4. **Return the normalized envelope of §4**, with `decision`, not `raw` — and
   report a failed run or unreadable output with the codes of §4a rather than as
   an empty decision.
5. **A release manifest** per `docs/router-model-contract.md` §5, with:
   - `runtime.engine: "functiongemma"`, and `engineVersion` / `minEngineVersion`
     that the host reports and can compare;
   - `artifact.filename` = `vesta-router-<version>.litertlm`, derived by
     `routerArtifactFilename(version, engine)` — Vesta hard-codes no model
     filename for any engine, and `defaultModelFile()` returns null for every
     engine but Needle so a caller supplies an absolute path;
   - `artifact.sha256`, always. An unverifiable artifact is not installable;
   - `compatibility.requiredRouterProtocolVersion: 2`;
   - `compatibility.toolSchemaVersion: 2`;
   - `evaluation` with `evaluatedArtifactSha256` equal to `artifact.sha256` for a
     `stable` build.
6. **Eval results on the deployable artifact**, against the metrics and gates in
   `docs/router-model-contract.md` §10 — including the safety three
   (`falsePositiveActionRate`, `missingSlotExecutionRate`,
   `staleContextMisuseCount`), which are not traded against accuracy.
7. **Conversation state stays Vesta's.** The host is given what it may use and is
   reset between independent decisions. The spike found an engine reaching back
   into earlier turns to fill a slot the current prompt left empty
   (`staleContextMisuseCount`, gated at zero).

### What a FunctionGemma host must *not* do

- **Do not send a confidence score**, and do not treat one as a gate.
- **Do not normalize units.** `"two hours"` → `minutes: 2` is *grounded* and wrong
  by a factor of 60; Vesta's dispatcher normalizes and the eval corpus measures.
  A per-tool fix-up wrapped around the model turns a measurable defect into a
  hidden one.
- **Do not fall back to another engine**, ever, for any reason.
- **Do not send model prose as a tool name.** An unparseable proposal must arrive
  as an unparseable proposal.
- **Do not report a failure as a decision.** A failed run is `ERR_ENGINE_FAILED`
  and unreadable output is `ERR_MALFORMED_OUTPUT` — never `OK` with an empty
  `calls`, and never `ERR_ENGINE_UNSUPPORTED`. See §4a.
- **Do not send `raw` in an ordinary production reply.** Vesta does not ask for it
  and has nowhere to put it on a chat turn. The raw output, the parse status and the
  parse errors belong in the host's own debug and evaluation record, beside the
  input that produced them — see §4.

---

## 6. What is done, and what is left

Done — Vesta side, and routing real messages:

- the backend registry, the persisted `preferred_router` choice and the Settings
  control;
- the canonical `RouterProposal` → screen → `RouterDecision` pipeline;
- **tool schema v2 grounding** (§2b), derived from `lib/tools/tool-registry.ts`;
- **the orchestrator call site** (§2a) — one, in `processMessage`, before the
  model-loaded check;
- **execution through the shared dispatcher** — confirmation gate, parameter
  normalization and the temporal guard, none of them duplicated;
- router protocol v2 on the wire, with the §4a code vocabulary — `ERR_ENGINE_UNSUPPORTED`,
  `ERR_ENGINE_FAILED`, `ERR_MALFORMED_OUTPUT` — and no fallback;
- the normalized-envelope reader, backend-neutral and failing closed.

Left, and none of it blocks Needle:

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
6. **Everything in §5**, for FunctionGemma specifically.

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
| `lib/router/decide.ts` | proposal → decision. Pure; no transport, no database |
| `lib/router/route.ts` | host gate → selected backend → proposal → decision |
| `lib/router/backends/needle3.ts` | the Needle adapter — the only Needle-aware file |
| `lib/router/backends/functiongemma.ts` | the FunctionGemma adapter — no parser, no filename, no raw text |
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
VESTA_ENABLE_ROUTER=1 npx expo prebuild --platform android --clean
./gradlew :app:compileDebugKotlin     # BUILD SUCCESSFUL — AIDL v2 + all router Kotlin
./gradlew :app:assembleDebug          # BUILD SUCCESSFUL — includes libvesta_needle_jni.so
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

Not verified here, and not verifiable off-device: that any of this behaves correctly
at runtime. `ERR_ENGINE_UNSUPPORTED`, the `hostedEngines` report and an engine
mismatch after a load all need the device procedure in
`docs/experiments/needle-router-service-spike.md`.
