# Vesta — Context Brief for Claude Code

**Operating context for every Claude Code session on this repository.**

This file describes the CURRENT fork. Where it disagrees with the code, **the code
wins** — and the disagreement is a bug in this file, worth fixing in the same session.
Historical material that is no longer current lives in [Legacy / historical
context](#legacy--historical-context) at the bottom, clearly labelled as history.

---

## What Vesta is, and which Vesta this is

Vesta is a local-first AI personal assistant that runs entirely on-device (Android
phone/tablet). Users chat in natural language to execute system actions (alarms,
calendar, reminders, timers, navigation, calls, SMS, contacts), query personal
documents (RAG), and have ordinary conversations — with no account, no telemetry and
no inference off the device.

**Tagline:** *Intelligence that never leaves home.*
**Named after:** the Roman goddess of the hearth — the sacred fire that never goes out.

**This repository is a substantially extended fork** of
[RisorseArtificiali/vesta](https://github.com/RisorseArtificiali/vesta) (`upstream`),
published at `lodlock/vesta` (`origin`). The orchestrator, tool system, prompt
architecture and the app itself started upstream, and the MIT licence and copyright
are preserved unchanged. Upstream provenance is kept deliberately — history is not
rewritten, attribution stays in `README.md` — but **this fork has its own roadmap**
(`docs/ROADMAP.md`) and its own bug backlog (`docs/BUGS.md`), and neither is upstream's.

Work here is planned and described in the fork's own terms.

---

## Terminology rules for current work

1. **Do not label current work `V1`/`V2`/`V3`/`V4`/`V5`.** Those labels belong to the
   original project's historical prompt-layout experiments (see [Legacy](#legacy--historical-context)).
   They are not a release or version scheme, and reusing them makes history unreadable.
   Describe current work descriptively instead — e.g. *conditional time-context routing*,
   *time-context salience fix*, *current prompt-routing change*.
2. **`Fase 0…6` are historical phase labels too.** `docs/GAMEPLAN.md` records them as the
   project's original phase plan; they are useful for reading history, not for scoping
   new work. New work is scoped against `docs/ROADMAP.md` and `docs/BUGS.md`.
3. **Mark anything not yet built as PLANNED.** This file mixes implemented architecture
   with intended architecture on purpose; a reader must never have to guess which is which.

---

## Current architecture

```
React Native + Expo app (TypeScript)
  │
  ├─ Deterministic pre-model layer (TS) — answers or acts WITHOUT any model
  │    abandonment → scheduling parser → world time
  │
  └─ Orchestrator (TypeScript)
      ├─ Router backend registry (lib/router) — user-selectable tool routing, one
      │    canonical RouterDecision, one shared grounding screen, no fallback
      ├─ Prompt builder (static system prompt + conditional per-message time context)
      ├─ Tool registry (declarative JSON schemas injected into the prompt)
      ├─ Response parser (tool-call JSON vs prose; reasoning/<think> handling)
      ├─ Tool dispatcher (validation, normalization, grounding guard,
      │    action-admission guard, confirm gate)
      ├─ Conversation manager (history window, session boundaries)
      └─ Memory + knowledge + document retrieval
          │
          ▼
      Backend registry (lib/llm/backends) — THREE inference lanes, not one runtime
      ├─ qualcomm_npu      — GenieX / QAIRT, AI Hub context bundles on Hexagon HTP
      ├─ geniex_llama_cpp  — GenieX's own llama.cpp, GGUF, CPU / GPU / NPU / hybrid
      └─ llama_cpp         — llama.rn (llama.cpp) on CPU; the floor, always available
          │
          ▼
Native layer (Kotlin, Android)
  ├─ llama.rn — llama.cpp bindings (chat context + second embed context)
  ├─ GenieX bridge (opt-in build flag; no Qualcomm code in a default build)
  ├─ SystemActionsModule — Android Intents / ContentResolver
  ├─ MCP server (NanoHTTPD, loopback-bound, token-gated, off by default)
  └─ VestaService — Foreground Service (keep-alive notification; no auto-unload)
          │
          ▼
Local storage
  ├─ SQLite (messages + per-message generation metadata, conversations, config,
  │          memories, pending_extractions, models, documents, chunks with
  │          embedding BLOBs, knowledge_files, mcp_clients)
  ├─ .gguf model files (Vesta-owned) and GenieX-owned bundles (runtime-owned)
  └─ prefix session cache (KV state on disk; cold-start win)
```

RAG retrieval is a brute-force cosine scan in TypeScript over embedding BLOBs — there is
no `sqlite-vec`, because Expo's SQLite cannot load extensions.

---

## Runtimes and backends

Vesta no longer has "a runtime". It has a **backend registry** (`lib/llm/backends/`) with
three lanes that are *not* interchangeable, and a **routing** module
(`lib/llm/backends/routing.ts`) that decides which lane a model belongs to.

| Lane (`ModelBackendId`) | Runtime | Artifact | Compute | Portability |
|---|---|---|---|---|
| `qualcomm_npu` | Qualcomm GenieX + QAIRT plugin | AI Hub context bundle (`geniex_bundle` / `qairt_context`, w4a16) | Hexagon HTP / NPU | **Per-SoC.** A bundle built for SM8850 is unusable elsewhere — refused, not slow |
| `geniex_llama_cpp` | GenieX's llama.cpp plugin | GGUF the GenieX model manager owns | CPU / GPU / NPU / hybrid, selectable and persisted (`lib/models/geniex-compute.ts`) | Portable file, runtime-owned by name |
| `llama_cpp` | llama.rn (llama.cpp) | GGUF | CPU | Runs anywhere; the fallback floor |

Rules that are load-bearing, not stylistic:

- **Routing asks the registry row first.** `InstalledModel.backend` is written at install
  or import and is a fact about the *file*, not about this boot. A declared row is bound to
  its lane: either that lane loads it or the load fails in that lane's own words. Capability
  (`supports()`) decides only for undeclared rows, because `supports()` is a moving answer
  (the GenieX lane is false until its runtime probe completes — on a cold start that used to
  silently drop an accelerated model onto the CPU).
- **Capabilities differ by lane, and the differences matter.** llama.cpp reports
  prompt-eval wall time and KV-reuse token counts; the GenieX lanes report TTFT and a
  prefill rate but no prompt-eval wall time. QAIRT keeps a stateful KV cache with an
  append-only `n_past` and renders only the tail of the message array after its first turn,
  so **every generation must declare its `conversationId`** or it is appended onto another
  conversation's context with no error.
- **The two GenieX lanes share ONE native session, and one scope owns EVERYTHING about
  it.** `qualcomm_npu` and `geniex_llama_cpp` both drive a single `LlmWrapper` through the
  same `npuGenerate` / `npuResetSession` bridge, so every fact about what it holds is a
  fact about one shared resource and lives in
  `lib/llm/backends/geniex-session-scope.ts` rather than in either backend: the owner, the
  lane, the dirty flag and its reason, whether the session's history was trimmed, and which
  rule the last decision applied. Any per-instance copy is a second resource that can
  contradict the first — which is what `docs/BUGS.md` #44–#46 were, after `geniex_llama_cpp`
  tracking nothing at all had been #39. **Seven rules, in order:** `dirty` → `empty`
  (nothing this process put there; the wrapper renders the whole array anyway, so a reset
  buys nothing) → `full-render-required` (the caller declared its array is not a
  continuation of what the session produced — the correction retry, #47) →
  `lane-changed` (what a one-hop fallback performs inside one conversation with the same id
  throughout) → `unowned` (**only a non-empty conversation id may reuse**; `null`,
  `undefined` and `""` all reset, because two unowned passes — a background extraction, or
  two assist turns — are not one conversation) → `conversation-changed` → `reuse`. Reuse is
  the common answer and must stay so: resetting every turn trades a contaminated cache for
  a full re-prefill on every message.
  **One dirty rule, one wording.** `GENIEX_DIRTY_REASONS` names every event that makes the
  session unsafe — Stop pressed, a `canceled: true` result, a generation that threw
  anywhere in the body, a reset that did not confirm, a teardown that did not confirm
  release — and both lanes mark all of them. `clearGenieXScope()` is the only thing that
  clears the flag, and `noteGenieXScopeTurn` deliberately does NOT: `stopGeneration()` is
  outside the engine lock, so a Stop landing during an awaited native reset is a mark that
  must survive the turn that follows it.
  **A trimmed session keeps reusing, and says so.** An overflow retry drops the oldest
  messages and never the final one, so the KV stays a valid prefix of the array Vesta sends
  and the incremental render is still correct; re-rendering in full would re-send an array
  already known not to fit and be re-trimmed every turn. `historyTrimmed` on the scope is
  therefore reported, not paid for, and is a different question from the run record's
  per-turn `historyTrimmed`.
  A lane that retains conversation state MUST define `resetSession()`:
  `resetConversationSession()` returns a `ConversationResetOutcome`, and a stateful lane
  without the method is `unsupported-by-backend` rather than a silent success. QAIRT's context length comes from the bundle's own
  graph metadata and cannot be configured; the model row's `contextSize` reaches nothing there.
- **NPU execution through QAIRT is verified on device**, and the claim is bounded on
  purpose: GenieX offers no post-hoc attestation, so a run is labelled NPU only when the
  QAIRT plugin registered, the session was created with `runtime_id = "qairt"` and
  `compute_unit = "npu"`, and the Qualcomm backend's own wrapper produced the tokens.
  `computeAttested: false` is surfaced in diagnostics. There is **no silent CPU fallback**
  from a failed NPU load — the error propagates.
- **The Qualcomm binaries never enter the repository.** The NPU lane is an opt-in build
  (`VESTA_ENABLE_NPU=1`); a default build contains no Qualcomm dependency and no bridge.
  See `docs/NPU-BACKEND.md` (licensing, setup, error codes, session semantics, sampler
  support) and ARCHITECTURE ADR-021/ADR-022.

---

## Models

There is **no single "the" phone model** any more. Vesta supports multiple installed
models across multiple backends, with one selected at a time.

- **Installed** — a row in the `models` table (`lib/models/model-registry.ts`) with its own
  `state` (`idle`/`checking`/`downloading`/`paused`/`verifying`/`ready`/`error`/`canceled`),
  `backend`, `artifact`, `targetSoc`, `trust`, integrity baseline and bundle file list.
- **Selected** — `is_active` on the row. A row can be selected while nothing is loaded.
- **Loaded** — a live runtime session, which is a question for the *engine*
  (`getModelInfo().loaded`, `loadedBackendId()`, `sessionMatches()`), never for the registry.
  Asking the registry "is it loaded?" is how a session gets built for a model nobody asked for.
- **Thread model** — a conversation's OWN model choice, the *thread routing override*
  (`conversations.routing_override`, `lib/models/thread-routing.ts`). Durable routing
  INTENT for one conversation, persisted as the exact `ExecutionTarget` (the fallback
  profile's own `FallbackSelection` identity + pinned compute + lane), set from the chat's
  model picker or from the fallback confirmation, and removable ("return to default").

**Five concepts, never merged:** global primary = global user preference (`is_active`);
fallback profile = persistent fallback policy; thread override = durable per-conversation
routing intent; sticky fallback = process/session execution state (serial-keyed); loaded
model = current physical runtime state. Setting or clearing a thread override writes one
conversation row and nothing else — never the selection, never the profile.

**Routing precedence for a chat turn:** the conversation's override, else the global primary
(and the stickiness policy around it) — `lib/llm/conversation-routing.ts`, which delegates
to `nextTurnRoute` for a default conversation. The override is the REQUESTED target, not a
resident-session hint: a turn in an overridden thread replaces whatever else is resident,
and only a sticky fallback whose failed primary IS that target keeps it off it. A default
conversation does not inherit a session another conversation's routing opened
(`other-thread-session` → it loads the global primary), while a fallback the PROFILE chose
for the global primary is still inherited exactly as before. The load runs INSIDE the
turn's engine claim (`ProcessOptions.prepareEngine` → `lib/llm/thread-target.ts`), pinned,
cold, after the deterministic layers. A saved target that no longer resolves exactly
refuses the turn with the reason — nothing is substituted and the override is not cleared.
"Another conversation's session" is decided without comparing model ids — the SELECTED ROW
on another conversation's lane is still that conversation's — and a default conversation
with nothing resident loads the global primary inside the turn. A Stop during that in-turn
load ends the turn before any generation. A failed routing READ is `unreadable` (refused,
re-read next turn), never default. The fallback confirmation belongs to the conversation
that asked: drawn only there, declined by a Stop only from there. A durable thread choice
needs an explicit user choice (`askBeforeFallback` on); an automatic fallback writes none,
and stall option C never rewrites the override.
See `docs/model-execution-planner.md` → *Thread routing override*.

Where models come from: the in-app RAM-aware GGUF catalog (`lib/models/catalog.ts` —
Qwen3 1.7B, Qwen3 4B Instruct 2507, Qwen3 8B, plus Nomic Embed v1.5 for RAG), any
HuggingFace GGUF repo, a local `.gguf` import, the GenieX hub listing filtered to this
device's chipset (`lib/models/npu-hub.ts`, `npu-catalog.ts`), or a manual bundle import.

Embedding stays on llama.cpp in a second context (`lib/llm/embed-engine.ts`).

Do not restate old per-model RAM/speed tables as current fact: measured numbers belong in
`docs/FASE0-RESULTS.md` (historical benchmark) and in diagnostics from the device itself.

---

## Request pipeline (implemented)

```
user message
  │
  ├─ 1. DETERMINISTIC PRE-MODEL LAYER  (lib/orchestrator/orchestrator.ts →
  │      tryDeterministicAnswer / processDeterministic)
  │      a. abandonment marker — "…actually, forget it" ends the turn, nothing downstream runs
  │      b. scheduling parser (lib/scheduling/parse.ts) — timers, alarms, reminders,
  │         events resolved from the user's OWN tokens; asks rather than guessing when
  │         ambiguous; emits tool calls directly (lib/scheduling/intent-to-tool.ts)
  │      c. world time (lib/time/world-time.ts) — clock/zone questions from the device's
  │         IANA database, because a 4B model recalling UTC offsets is confidently wrong
  │      → a hit here means NO MODEL IS LOADED AND NO GENERATION RUNS
  │
  ├─ 2. TOOL ROUTING  (tryRoutedToolCall → lib/router/route.ts)
  │      A specialized router model, whichever backend the user selected, classifies
  │      the request and proposes a tool. Vesta screens every REQUIRED argument against
  │      the user's own words, and every OPTIONAL argument a call carries against a
  │      per-argument policy — an invented value that changes what happens refuses, an
  │      invented cosmetic one (a label) is stripped and recorded, and nothing may be
  │      derived from the turn's temporal context (lib/router/grounding.ts, tool schema
  │      v2), and a third screen asks whether the call is the action the request
  │      asked for at all (lib/guards/admission.ts); an admitted, non-read call runs
  │      through the SAME dispatcher as step 5 with NO generation.
  │      → everything else escalates to the model route unchanged, INCLUDING a
  │        grounding refusal, and a temporal reading Vesta's own parser disagrees
  │        with. The lane can only save a model call, never cost an answer
  │      → off in a default build: no router module, so the gate is synchronous and free
  │
  ├─ 3. PROMPT BUILD — static system prompt + history window + the current message,
  │      with a [Time context: …] line ONLY on messages that say something temporal
  │
  ├─ 4. MODEL — generate() on the selected backend, with a declared purpose
  │      ("foreground" | "extraction" | "benchmark") and conversationId
  │
  ├─ 5. PARSE — ONE classification per pass into three channels (output-channels.ts):
  │      reasoning / structured protocol / final prose. A span that could still be
  │      protocol is WITHHELD from prose rather than shown and erased, so partial
  │      tool JSON never flashes into the bubble and an unclosed <think> never
  │      renders as the answer. Only `prose` may become visible assistant text
  │
  ├─ 6. DISPATCH — tool-dispatcher.ts: parameter validation/normalization, the grounding
  │      guard (a time the model produced that the user never said is REFUSED), the
  │      action-admission guard (lib/guards — an ambiguous person, another person's
  │      device, an action the same sentence withdrew, a fabricated message body),
  │      the confirm gate for destructive tools, then the native Intent/ContentResolver
  │      call. Read/query tools generate twice: detect the tool, then answer from its data
  │
  └─ 7. POST — persist the message with its generation metadata, queue background memory
         extraction, schedule the prefix-session persist
```

**Tool routing is user-selectable and is not a second dispatcher.** `RouterBackendId`
is `needle3` | `functiongemma`, persisted as `preferred_router`; a backend returns a
PROPOSAL and Vesta decides. There is exactly one production importer of `lib/router`
(the orchestrator), a routed call is dispatched with `{ source: "model" }` provenance
so step 6's temporal guard runs on it independently, and no type in the lane carries a
model confidence score — on device a fabricated 07:00 arrived at 1.00 and was emitted.
The Settings control stays developer-gated (`VESTA_ENABLE_ROUTER=1`) until a router
model ships with the app. See `docs/router-backends.md`.

**Router protocol 3 sends the turn's instant; it does NOT delegate the semantics.**
A `RouterRequest` carries `text` plus a required frozen
`{ referenceTime, timeZone }` — offset-aware ISO 8601 with seconds, an IANA zone name,
and the offset that zone was actually at. It is captured ONCE from `processMessage`'s
`sentAt` and nothing downstream reads a clock; a malformed context is refused with
`ERR_INVALID_REQUEST` before any IPC. The context is what makes an absolute
`set_reminder.datetime` producible for a relative date at all.

**Vesta still owns scheduling semantics, and owns them by refusing.** Before a routed
scheduling call is dispatched, `lib/router/temporal.ts` re-derives its temporal
arguments from the user's own words at that instant **using `lib/scheduling/parse.ts`**
— the same code the deterministic path uses — and a disagreement, a two-way ambiguity
or a value Vesta cannot read REFUSES the call (`RouterRefusalKind: "temporal"`,
outcome `ask`, escalates). It never silently substitutes its own value: a routed call
quietly rewritten is one the eval corpus scores correct and the device executes as
something else. The authoritative rules — same-weekday never today, next-occurrence
rather than implicit AM, the Italian `sveglia` asymmetry, time-only alarms, no DST
fail-closed — are in `docs/router-temporal-rules.md`, asserted by
`lib/router/__tests__/temporal.test.ts`.

**The temporal context is context, never evidence.** `text` and `temporal` stay
separate fields all the way down and the HOST renders the `[Time context: …]` block
into the per-turn prompt. Folding it into `text` would put a four-digit year and two
clock readings into the haystack the grounding screen searches for evidence that a
model-produced number came from the user.

**Both engines are hosted in `:router`**, each by its own runtime and its own
adapter: `needle` on Cactus Needle through our `libvesta_needle_jni` (arm64-v8a
only), `functiongemma` on LiteRT-LM's official Android Kotlin API
(`com.google.ai.edge.litertlm:litertlm-android`, pinned — arm64-v8a and x86_64).
Availability is therefore **per engine and per device**, not one flag: one engine's
missing library must never refuse the other, and neither runtime is loaded to answer
for the other. FunctionGemma normalizes in the host and returns `decision`;
`needle` returning `raw` is a documented compatibility exception, not the pattern.
Verified on device 2026-09-24. What is still missing for FunctionGemma is a Vesta
router MODEL, not a runtime.

**There are TWO readable manifest envelopes and one list that says so.**
`SUPPORTED_ROUTER_MANIFEST_VERSIONS` (`lib/router/protocol.ts`) is `[1, 2]`;
`manifest.ts` re-exports it and `lib/router-lifecycle/host.ts` puts it on the
`RouterHost`, so the validator and the compatibility screen cannot disagree about
what is readable. **v1 is legacy and Needle-only** — readable unchanged, never to
be issued, requiring neither new field. **v2 is the current envelope for any
engine** and REQUIRES `compatibility.minRouterAdmissionPolicyVersion` (integer
≥ 1) and an `inferenceContract`. Which engines may use which envelope is a
per-backend fact in the registry table (`manifestVersions`), and `runtime.engine`
is now validated THERE rather than deferred to compatibility — an unknown engine
string is malformed on every build, and deferring it silently disabled the
artifact-extension rule. `needle` ships `.cact`, `functiongemma` ships
`.litertlm`. See `docs/router-model-contract.md` §5.

**The deterministic protections are versioned, because a router's safety result
is a statement about the model AND this host.** `ROUTER_ADMISSION_POLICY_VERSION`
(`lib/guards/admission-policy.ts`, currently **1**) names the admission/execution
semantics an evaluated router relies on — required and optional argument
grounding, temporal re-derivation, the five `lib/guards/` rules, and the
pre-confirmation contact screen. `RouterHost.routerAdmissionPolicyVersion` is
compared with `>=` against the manifest's floor (a STRICTER host is always
compatible) and refuses with `admission-policy-too-old`, reported ahead of the
runnability axes. It is **not a git SHA** — a SHA is unordered and far too
specific — and it is **not `ROUTER_POLICY_VERSION`**, which versions the grounding
block inside the model's prompt and is part of the inference contract. Increment
it when a refusal is REMOVED or NARROWED, when a guard moves later in the
pipeline, or when grounding's notion of evidence widens — never for a new or
widened refusal, and never for prose. `docs/router-model-contract.md` §4b.

**A v2 manifest also pins the model's exact INPUT, because no version number
can.** `toolSchemaVersion` says which tool surface a model was trained on and
stays; it cannot see bytes. Reword one tool description and every axis still
passes while the model reads different input from the one it was measured on, with
nothing in its output to say so. So `inferenceContract` carries
`systemPromptSha256` and `toolSurfaceSha256` — digests over the exact bytes
`initRouter` receives, computed by `lib/crypto/sha256.ts` so device, Jest and the
freeze test agree — plus `routerPolicyVersion` and `contextTemplateVersion`, which
are versions rather than digests because the policy block's bytes are already
inside the prompt digest and the `[Time context: …]` block is rendered by the
Kotlin host.

**The canonical tool surface is ENGLISH on every turn, whatever the device's
language.** `canonicalRouterToolSurface()`
(`lib/router-lifecycle/tool-surface.ts`) takes no argument, `DeviceLoaderConfig`
carries no language and no surface override, and the host builder reads the
canonical surface rather than accepting one — the choice is removed, not made
correctly. A router model is trained and evaluated against ONE surface as exact
bytes, so serving an Italian turn the Italian surface (3822 B) in place of the
English one (3713 B) would be the same `toolSchemaVersion`, the same tool names
and input the model has never seen, invalidating its eval result for Italian users
only. **Router protocol localization is not UI localization**: the user's words
reach the engine in their own language untouched, and the chat prompt, screens and
confirmations stay bilingual. A model trained on the Italian surface would be a
new digest in a new manifest, never a per-turn switch.

**`systemPromptSha256` is defined over canonical host bytes**: SHA-256 of the
exact UTF-8 bytes Vesta supplies, where canonical means non-empty and
**trim-normalized**. Stated in Vesta's own terms and deliberately NOT in terms of
LiteRT-LM or Jinja template trimming — a runtime's rendering behaviour differs
between versions, so a digest defined by it is a digest of something this build
cannot reproduce. A non-canonical prompt is **refused, not trimmed**:
`canonicalRouterSystemPrompt` returns null, the digest is null
(`inference-contract-unverifiable`), and `init` does not call the engine at all.
Trimming would make the bytes sent differ from the bytes the producer believed
they sent. `ROUTER_POLICY` is trim-normalized — 619 bytes, sha256 `66a474c3…`,
unchanged. Three refusals: `inference-contract-missing`,
`-mismatch` (carrying the `field`), and `-unverifiable` for a build that cannot
state its own. A null digest is a refusal, not a pass.
`docs/router-model-contract.md` §5b.

**The canonical prompt has ONE source, and neither consumer takes bytes.** It is a
per-engine field in `lib/router/registry.ts` (`routerEngineSystemPrompt`), read
both by `deviceRouterEngineLoader.init` before it calls `initRouter` and by
`routerHostForThisBuild` to compute the digest, so what is declared and what is
sent cannot diverge. `RouterHostInput.inference` is
`RouterInferenceIdentity | { engine }` — there is no `{ systemPrompt }` shape —
and `DeviceLoaderConfig.systemPrompt` is an override for the developer spike
screen and for tests.

**FunctionGemma's slot holds r2e2's exact 694 bytes**, `sha256
c7ec5d64…f36939c4c`, which is what `vesta-router` release `0.1.0-exp.1` declares.
They are **composed**, not pasted: `ROUTER_POLICY + "

" + <the model's
73-byte activation line>`, so the grounding policy exists once in the repository
and editing it correctly moves the digest. **Needle's slot stays null** — no
deployable Needle router model exists — so `init("needle")` refuses naming the
engine and a Needle artifact is `inference-contract-unverifiable`. A prompt is
copied from a released model's own provenance, never composed from documentation.

**Engine runtime versions compare with prerelease precedence.** `0.9.0-beta` is
BELOW `0.9.0`, so a floor of `0.9.0-beta` is met by the shipped LiteRT-LM runtime
and a floor of the final `0.9.0` is not. The suffix is never dropped. The host's
version comes from `RouterBackendDescriptor.runtimeVersion` — the Maven pin for
`functiongemma`, asserted against the Gradle line — and is **null for `needle`**,
a vendored drop with no version string, so a Needle artifact refuses with
`engine-version-unknown` until the host reports one. `runtime.exporterVersion` and
`runtime.engineVersion` participate in no decision. `docs/router-model-contract.md` §5c.

**An experimental router lane is available only when every condition holds, and
never falls back.** `routerBackendReadiness()`
(`lib/router-lifecycle/availability.ts`) is the one place the runtime half
(`RouterBackend.probe`) and the model half (`screenForActivation`) are joined:
the backend is known, its engine is hosted, a model is ACTIVE for it, that
model's manifest names this engine, its artifact is `verified`, and every
compatibility axis — including the admission policy version and the inference
contract — passes. `functiongemma` carries `experimental: true` on its descriptor
(a deployment fact, not a quality claim) and `needle3` remains
`DEFAULT_ROUTER_BACKEND`; there is no third update channel, and an experimental
build is selected locally rather than offered by the stable/candidate flow. The
one producer of a `RouterHost` is `routerHostForThisBuild()`
(`lib/router-lifecycle/host.ts`).

**A stored router preference is resolved three ways, not two.**
`resolvePreferredRouterBackend` returns `unset` (nothing stored → the default),
`selected`, or `unknown` — a stored id this build does not carry. `unknown` fails
closed: nothing is routed, the host is never asked, the stored row is never
rewritten, and the turn escalates to the ordinary model route. Collapsing it into
the default was a silent migration — the experiment ends and the next turn is
attributed to a backend nobody picked. A failing database read is `unset`, not
`unknown`. `normalizePreferredRouterBackend` returns **null** for `unknown`, so
the convenient accessor cannot route an unhonourable choice.
`docs/router-backends.md` §2g.

**Grounding is per argument; admission is about the whole request.** Both grounding
screens ask whether a VALUE could have come from the user, and a call can pass both
while being wrong about what was asked — "Call Irene or Tommaso" answered
`make_call(contact: "Irene")` is grounded, and it is Vesta picking a person.
`lib/guards/` is the layer that asks the other question: `utterance.ts` reads which
action the request leads with and whose device or which person it names,
`admission.ts` turns that into a refusal, and there are five rules —
`ambiguous-contact`, `other-device`, `superseded`, `content-mention`,
`fabricated-body` (`docs/BUGS.md` #33, `docs/router-backends.md` §2e). A sixth,
`unrequested-action`, runs on the MODEL ROUTE only, before the confirm gate:
**conversation history is context, never authority.** A model-proposed call
that arms something at a time runs only with a `SchedulingAuthority`
(`lib/scheduling/authority.ts`) for exactly its family, produced only by the
deterministic parser — THIS utterance recognized as a request the parser handed
to the model (`ScheduleParse.deferred`), or a validated answer to the parser's
own pending clarification in THIS conversation. The function takes no string,
so no trigger word in a question, a negation, a previous user turn or anything
a model wrote can authorize one (`docs/BUGS.md` #76).

**`content-mention` reads which action is OUTER, not which word comes first.**
Trigger order alone gets three sentences wrong in two directions: a scheduling
word inside a message's body ("Text Noemi that I set an alarm for 6") and a
communication word inside a scheduled item's own content ("Add a call with the
accountant to my calendar, Monday at 11am" / "Thursday at 4 I have to text Kenji,
set a reminder"). `leadingActionClass` separates them on whether the request
**opens** with the communication verb (`communicationLeads`): an utterance-initial
"text"/"call"/"scrivi" IS the request, whatever it goes on to mention. When it is
not, a communication trigger inside a `scheduledContentSpan` — the stretch before
an explicit calendar destination ("…to my calendar") or before a trailing clause
that asks for a scheduling action and states nothing else ("…, set a reminder") —
is content and does not count as naming the communicate class. Both narrowings
are load-bearing: the first keeps H2 refusing, the second keeps the parser's
deterministic answer for a calendar event or reminder whose subject happens to
mention a call or a text.

Three properties are load-bearing. It **only refuses** — it never picks between two
people, never retargets an action and never rewrites an argument, for the same
reason `lib/router/temporal.ts` refuses rather than substituting. It is
**engine-blind**: the parameters are a tool, its arguments, the user's words and a
language, and there is nowhere to pass a backend id, so no rule can come to depend
on one. And it runs at **four** points, because each catches something the others
cannot: the scheduling parser declines a remote-device request, a leading message
request and a negated or withdrawn one outright (so no local alarm is ever built from
one; `docs/BUGS.md` #77), `decide()` refuses with
`RouterRefusalKind: "unsafe"` → `ask`, the model route refuses BEFORE the confirm
gate (a confirm dialog is not a safety mechanism when its sentence describes the
wrong action), and the dispatcher refuses last for any caller that says what the
user said. A confirm-gated proposal now carries its `Grounding` across the
confirmation, which thread chat used to drop — see `docs/BUGS.md` #34.

**An action-targeting contact lookup never picks the first match.**
`resolveContactNumber` resolves narrowest-first — a phone number, an exact full
name, an either/or value with no exact entry of its own (`ambiguous`: "Irene or
Tommaso" is two people, and `not_found` claimed the lookup failed instead), a
single partial match, then a contact id — and returns
`{ ok: false, reason: "ambiguous", matches }` for anything else. The exact-name
step comes first so a real entry called "Rock or Roll Pizzeria" still dials.
`make_call` and `sendSms` name the candidates and open nothing (`docs/BUGS.md` #35).

**That lookup is consulted BEFORE the confirmation card, not only at launch.**
`lib/orchestrator/contact-target.ts` runs `resolveContactNumber` at both confirm
gates in the orchestrator (the model route and the router lane) and, for
`reason: "ambiguous"` only, returns the launch's own sentence instead of a
`pending_tool_call` — so a Confirm button is never shown for a target Vesta
already knows it cannot resolve. It is the half of the `ambiguous-contact` rule
`lib/guards/` cannot answer: `contactAlternative` catches a call that PICKED one
of two people the request offered, and deliberately admits a value that SPANS
the alternation, because "Irene or Tommaso" may be a real entry's real name and
only the address book can settle it. The screen reads nothing itself — no second
either/or parser — and `permission` and `not_found` keep their existing timing,
since neither says anything about who the action is aimed at.

Deterministic layers distinguish an **answer** from a **question** (`DeterministicResult.resume`):
a clarification keeps the surface open and is resumed; a finished answer must not be carried
into the next turn. Conflating these has caused real bugs twice — do not collapse the type.
Thread chat keeps it too, as the parser's own record (`DeterministicResult.clarification`:
family, missing slot, utterance to resume), held per conversation, process-local, for ONE
turn (`lib/orchestrator/pending-clarification.ts`). A reply completes it only when it is
nothing but a value for the asked slot (`answerClarification` in `lib/scheduling/parse.ts`);
a negated or withdrawn request is declined by the parser outright and never leaves one
(`withholdsRequest`, scoped to what the negation governs — `docs/BUGS.md` #77), and no transcript
content can create one. The assist surface still resumes by concatenation.

**One engine, four surfaces, and ONE claim that says whose turn it is.**
`lib/llm/engine-owner.ts` answers "which logical turn owns the engine, and may
this caller continue, cancel, reset or replace it" — a question five different
pieces of state used to answer separately (`chat-store.isGenerating`,
`assist-store.phase`, `memory-manager.extractionRunning`,
`model-store.inFlightActivation`, and a process-global stop flag), which is what
`docs/BUGS.md` #42, #43, #48, #49, #58 and #59 were. It is a pure leaf and it is
**not a second lock**: `llm-engine.withLock` still serializes the native calls.
The lock asks whether two NATIVE CALLS may overlap and QUEUES; the claim asks
whose TURN this is and REFUSES, naming the holder — which is the right answer
for a second surface, because running the user's assist question after the
chat's thirty seconds finish is not what they asked for.
The surfaces are `chat` (has a conversation id), `assist` (has none by design,
and **two assist turns are two owners** — ids come from a monotonic counter and
are prefixed with their surface, so identity never rests on a conversation id
neither of them has), `background` (memory extraction, which must never be
mistaken for assist merely because neither is chat) and `system` (load, unload,
reset, benchmark: not a turn).
`processMessage` acquires at the first thing that NEEDS the engine — not at the
top, so a spoken "set a 30 second timer" answered by the deterministic parser is
never refused because a chat answer is streaming — and releases in a `finally`,
once, on every terminal path.
**One pre-emption and only one:** a chat or assist turn takes the engine from a
background extraction, because that was already the policy (ORCH-1) and the
extraction's queue is durable. Background never takes it from a turn, and no two
foreground surfaces ever pre-empt each other. A pre-empted claim is REVOKED, so
its own release is a no-op rather than handing the engine away from the turn that
took it. `drainPendingExtractions` refuses rather than queueing, and a refused
drain clears no rows and counts no attempt.
**Cancellation is per logical turn, never process-global.**
`stopGeneration(authority)` signals nothing unless the authority matches the live
owner, and the engine's stop flag is stamped with the turn it was aimed at, so a
fallback run latches on `stopRequestedBy(owner)` rather than on
`userStopRequested()`. A holder passes `{ claim }`; a Stop BUTTON is a gesture
with no claim and passes `{ surface, conversationId }`. A chat Stop still reaches
a turn whose conversation the user has left — the turn is theirs — but never
another SURFACE's work. An unmatched Stop is ignored, which means an UNOWNED
generation cannot be cancelled this way: the only one is the developer prefill
benchmark, which offers no Stop.
**`awaiting-consent` is an owner state, because nothing is generating and the
turn is still live.** The claim is held across a parked fallback confirmation, so
no other turn may start; a model activation still can (it is not a turn and the
engine lock is free), and that is why the executor re-checks BOTH halves after
the wait — `ownerStillLive()` for the turn, and "nothing was loaded while the
dialog was open" for the engine. Either failing refuses with `fresh-check-refused`
and asks for a fresh turn rather than executing a stale approval.
**`loading` is the fifth state and the one the device needed.** The executor used
to set `generating` the moment consent returned, so two fresh checks, the
transition gate and a multi-gigabyte load were all reported as decoding — and a
turn stranded in the load looked exactly like a turn producing tokens for 260
seconds (`docs/BUGS.md` #63). Each long wait now names itself: `loading` before
`ports.load`, `generating` before `ports.generate`, and
**`awaiting-stall-decision`** — the sixth — while the user answers a zero-output
recovery prompt, where nothing is being waited on and the native call may still
hold the engine's mutex. See the stall-recovery section below.
**Releasing the engine and RECORDING what happened are different guarantees, and
only the first one held.** `FallbackExecutionRecord.stage` is now a CURSOR: the
record is published when the run begins (`primary-generating`) and republished as
the cursor advances, so a run still in flight — or stranded — is the record a
reader sees, with `finishedAt === null` and the exact stage, instead of whichever
earlier run finished last (#62). It is still ONE writer for ONE run; the slot
holds the executor's own object by reference. And `terminal()` throws a
module-private sentinel, so a guard around the post-primary sequence can record a
`not-attempted` terminal naming the cursor's stage for any throw nothing
anticipated — there is exactly one `throw err`, so the caller still hears the
PRIMARY failure on every path. **No timeout was added**: a watchdog would make a
deterministic internal strand and a slow native decode end in the same recovered
state with the same sentence.
The turn trace keeps one open turn PER SURFACE and every `noteTurn*` says which,
because an assist turn may legitimately exist while a chat turn generates;
`FallbackExecutionRecord` carries `surface` and `turnId` for the same reason.
Diagnostics reads all of it through `lib/diagnostics/engine-ownership.ts`, which
asks "which Stop would reach this owner" through the cancellation rule's own
predicate rather than a second copy of it. See
`docs/model-execution-planner.md` → *Global turn / engine ownership*.

## Request pipeline (PLANNED — not implemented)

The intended direction is **model-optional orchestration**: the LLM is one component in a
local automation pipeline, not a mandatory hop. Planned, and to be built on the existing
deterministic-parser / intercept / tool architecture rather than replacing it:

- **Editable pre-model routing rules and scripts** — user-defined rules that inspect a
  request and answer deterministically, transform it, choose a model, or skip the model entirely.
- **Targets a rule may dispatch to**: Tasker; private/local apps; Home Assistant; MCP
  servers; Android intents and deep links; local/network calls where explicitly allowed.
- **Model selection / role routing** — foreground chat, fast classification, background
  extraction, embeddings, vision, summarization, with fallback policy.
- **Editable post-model processing** — validate structured output, dispatch selected
  tools, transform the final response, hand output to Tasker/MCP/Home Assistant, or replace
  model text with an action result.
- **Per-chat routing/profile/tool policy**, and a long-press *View/Edit rule* affordance so
  a routing rule is inspectable from where it fired. (Per-chat MODEL choice is implemented —
  the thread routing override above; per-chat profile and tool policy are not.)

Details in `docs/ROADMAP.md` → *Fully customizable execution pipeline*.

---

## Prompt architecture and time context (current)

**Source of truth: `apps/mobile/lib/orchestrator/prompt-builder.ts`.**

The system prompt is **fully static** — byte-identical across turns. Temporal context rides
in a `[Time context: …]` line prepended to a user message, and **only when that message
itself says something temporal**. The gate is `needsTimeContext`, which is
`hasTemporalEvidence` from `lib/scheduling/grounding.ts` — the same predicate the dispatch
guard uses to decide whether a model-produced time could have come from the user, so prompt
and guard agree by construction.

Three invariants, locked by `__tests__/prompt-builder.test.ts`,
`__tests__/history-stability.test.ts` and `__tests__/time-context-routing.test.ts`:

1. **Never interpolate the date, time, or anything else per-turn into the system prompt.**
   One changed token there re-prefills the whole conversation (~30s+ measured on device).
2. **A user message's rendering — its text, its date, and *whether it has one* — is a pure
   function of `(content, createdAt)` for a given device timezone.** The gate must never
   read the wall clock or ask "is this the current turn", so within a session (and within
   one OS timezone) history replays byte-identically and every turn is a pure KV append.
   The qualifier is real and is the accepted limitation, not a loophole: `buildTurnContext`
   formats LOCAL date fields (`getFullYear`/`getDate`/`getDay`/`getHours` via
   `lib/orchestrator/date-utils.ts`), which resolve against the **device's current OS
   timezone**. If the user changes that zone, the same stored epoch `createdAt` can render
   a different hour, day or weekday on a later launch, and the conversation re-prefills
   once. That is the timezone-change case triaged and ACCEPTED as rare and bounded
   (`docs/GAMEPLAN.md`, 2026-07-07; `docs/ARCHITECTURE.md` §4.3). DST is *not* a case:
   local fields use the zone's rules at the rendered instant. Dropping the zone string from
   the line changed what the model is shown — it did not make `getHours()`/`getDay()`
   independent of the OS timezone.
3. **An ordinary message reaches the model as the user's own words and nothing else.**

Why (3) is safe: almost nothing temporal reaches the model at all. The deterministic layer
resolves timers/alarms/reminders/events and clock/zone questions before any generation,
`get_time` is exposed for the rest, and an absent `get_calendar_events.date` resolves to
today in the dispatcher.

Why (3) exists — and the limit of the claim: annotating *every* message (the previous
behaviour) made the annotation read as subject matter to small models. On device, Qwen3 4B
answered "This is a new message." with the current date, Qwen3 0.6B blended the clock into
unrelated memories, and a ~1000-character paste came back as a clock reading. Salience is the
failure mode — rewording the annotation more politely does not fix it, and was tried.
**However:** Qwen3 1.7B on the NPU still enters a severe reasoning/tool loop on
"This is a new message.", a message that now carries no annotation at all. The annotation
was therefore **not** the sole cause of that loop, and this change must not be described as
having fixed it. CPU Qwen3 1.7B does not show the same pathology. See `docs/BUGS.md`.

```
┌─ SYSTEM PROMPT (fully static — byte-identical across turns) ──
│ ABRIDGED SHAPE, not the text. The prompt is longer than this (18 rules in
│ each language, plus a per-tool routing rule for every registered tool), and
│ `prompt-builder.buildStablePrefix` is the only text that exists — never
│ reconstruct it from here. What this block is for is the LAYOUT and the rules
│ other parts of the architecture depend on.
You are Vesta, a personal assistant running locally on the user's device.
Respond in {{language}}.

When the user asks you to perform an action, respond EXCLUSIVELY with valid JSON:
{
  "tool": "tool_name",
  "parameters": { ... },
  "message": "Confirmation message for the user"
}

When the user asks a general question or wants to chat, respond normally in
plain text. Do NOT generate JSON for general questions, creative requests, or
conversations.

RULES: (the load-bearing ones; the rest are per-tool routing)
- Times must be in HH:MM 24-hour format; dates in ISO 8601 "YYYY-MM-DDTHH:MM:SS"
- NEVER invent a time, date or duration. If the user did not say when, you may
  not choose one: ask. A scheduling request with no time in it is a question to
  the user, never an action
- Time words the user DID say may be resolved ("tonight" = today from 19:00,
  "late tonight" = today after 23:00 or tomorrow before 06:00, "morning" 09:00,
  "afternoon" 15:00). These resolve a word the user SPOKE; they are not
  defaults for a request that named no time at all
- Non-required parameters CAN be omitted. Do NOT ask for optional ones
- Ask for clarification whenever a REQUIRED parameter is missing. A required
  time is missing unless the user said it
- If the user takes back their request, do nothing and say so in one sentence
- ONLY SOME user messages begin with a [Time context: ...] line. It is a system
  note, not the user's text, and its only use is turning a time or date they
  already mentioned into an absolute value. Never quote it, never mention it,
  never answer it. When absent it is not needed — just answer the message
- Use get_time for anything depending on the current time, date or another
  place's zone; never work out a UTC offset yourself
- Day of the week refers to the NEXT occurrence of that day

Available tools:

{{tool_schemas}}

If the request doesn't match any action tool, respond in plain text as general
conversation.

{{memories_section}}      ← semi-stable: changes only when memories change
{{knowledge_section}}     ← semi-stable: changes only when files change
└───────────────────────────────────────────────────────────────
┌─ A TEMPORAL USER MESSAGE (history renders from its createdAt) ─
[Time context: {{day_of_week}} {{datetime_minute_precision}}. Today: {{today}}. Tomorrow: {{tomorrow}}]
remind me Friday at 3
└───────────────────────────────────────────────────────────────
┌─ EVERY OTHER USER MESSAGE — most of them ─────────────────────
This is a new message.
└───────────────────────────────────────────────────────────────
```

Other prompt-stability facts worth knowing before touching this area: the history window
start is pinned to an 8-message stride (`historyWindowStart`) so a long conversation stays a
pure append between jumps; memories are emitted in a canonical, time-independent order so
ranking cannot silently change the prefix bytes; memory extraction is *appended to the
conversation* so it shares the KV prefix instead of evicting it.

### System prompt customization (PLANNED)

Today the user-facing prompt text is built in code and is not user-editable. Intended structure:

- an **editable global base persona/system prompt**;
- a **per-chat override or addendum**;
- an optional **personality/character layer** (later: character profiles, card import);
- **internal runtime/tool/safety instructions kept separate** from user-editable persona
  text — the tool contract and the guards are not persona, and must not be editable as if
  they were.

---

## Memory

**Implemented:**

- Durable memories in SQLite (`memories`: `preference`, `fact`, `routine`, `contact_note`,
  `topic_interest`, with confidence, access count, decay).
- **Extraction is queued and runs in the background** (`pending_extractions`,
  `queueMemoryExtraction` / `drainPendingExtractions`), as a separate generation with
  `purpose: "extraction"` — never as part of the user's turn, and never overwriting the
  foreground run record.
- **The user can view, edit and delete memories** (Memories screen + `editMemory` /
  `forgetMemory`), because a wrong extracted memory is otherwise injected into every later
  turn and keeps being wrong out loud.
- Injection is a **broad top-N** (`getMemoriesForPrompt`, default 15) in canonical order.

**Known problem (current, not hypothetical):** broad injection over-steers small models —
a Qwen3 0.6B answer to an unrelated message pulled in stored memories about Moby Dick and
capybaras. Extraction quality is also a live problem: questions, pasted text and corrections
have been stored as durable facts. See `docs/BUGS.md`.

**PLANNED** (`docs/ROADMAP.md` → *Memory system v2*): a strict admission gate before
classification; tags alongside the stable categories; user-authored / pinned / user-edited
semantics with provenance and decay protection; **relevance-based retrieval** (keyword and
entity filtering, local embedding similarity via Nomic Embed, rerank, token budget) instead
of top-N; **episodic / prior-thread retrieval**; and surfacing which memories were actually
injected into a turn.

---

## Diagnostics and generation metadata

Three different questions, deliberately answered by three different modules:

- `lib/llm/run-record.ts` — **what ran most recently**, one mutable slot *per purpose*
  (`foreground` | `extraction` | `benchmark`). The purpose is declared by the caller and
  never inferred; a background extraction sharing one slot with the user's turn is exactly
  how the diagnostics screen once reported an extraction's token counts under a chat answer.
- `lib/llm/generation-metadata.ts` — **what produced THIS message**, copied out of the run
  record at the instant of generation, persisted in `messages.generation_meta`
  (schema-versioned envelope) and never touched again.
- `lib/orchestrator/turn-trace.ts` — **where THIS TURN's answer came from**: the raw backend
  text, the structured parse, the rendered content and the session-scope decision, per
  generation pass, each stamped with its turn id. The last 8 turns, process-local, never
  persisted, bounded per field, and never reaching the model
  (`__tests__/turn-trace-isolation.test.ts`). It exists because neither module above can
  answer it: the run record keeps no raw text and generation metadata describes a stored
  message, so a turn that rendered a structured object could not be shown to have
  *re-generated* it rather than replayed it. A turn with **zero passes** ran no generation
  at all, which is a different fact from a turn whose answer was wrong — see `docs/BUGS.md`
  #39. Rendered as Diagnostics → *Recent turns (raw → parsed → rendered)*.

A fourth question — **where inside one `generate()` call the engine currently is** —
is answered by `lib/llm/generation-progress.ts`: one process-local cursor, four
phases (`lock-wait` → `lane-dispatch` → `streaming` → `settled`), written by
`llm-engine.generate` and by nothing else. It exists because none of the three
above can answer it — the run record is written when a lane FINISHES, generation
metadata describes a stored message, and the turn trace needs text — so a turn
that entered `generate()` and never left was indistinguishable from one decoding
normally, which is what `docs/BUGS.md` #66 was. `lock-wait` means the call is
queued behind another engine operation and no lane has been asked for anything;
`lane-dispatch` means the lane was entered and the runtime has not answered. It
decides nothing: Diagnostics prints it, and a stalled fallback run quotes it in
its own terminal detail.

A fifth question — **which model is loaded versus which one the user selected** — is
answered by `lib/diagnostics/current-model.ts` (pure) over the engine's
`loadedSession()` and the registry's selected row, and never by merging them. The two
agree on nearly every turn and a one-hop fallback makes them disagree *by design*, so
the card names both, always, and `CurrentModelRelation` says which of seven states it
is: `selected`, `nothing-loaded`, `different-lane` (a session on a runtime the row does
not declare — a defect), `fallback` (abnormal and EXPLAINED), `unexplained`,
`no-selection`, `unidentified-session`. The explanation comes from
`lib/llm/fallback-session.ts`, a process-local claim — "the live session was opened by a
fallback, replacing this primary" — **keyed by the engine's session serial**, so any
later load, reload or unload expires it with no hook to remember to call. The same claim
stamps `GenerationMetadata.fallbackSession` on later turns, which is how a conversation
still running on a fallback says so quietly instead of only on the turn that switched.

**That a fallback KEEPS answering is now a policy, not a leftover.**
`lib/llm/fallback-stickiness.ts` is pure and says four things: a fallback's session is
sticky **from the moment it exists** (the selected primary is **never** retried
automatically — not next turn, not after a cooldown, not on a conversation switch,
because the failure is a property of the device and the model rather than of the turn, a
retry costs a teardown plus a cold load, the consent dialog would re-ask, and nothing in
this build observes recovery); the scope
is the **session serial**, hence the process, and is never persisted; **one AUTOMATIC hop
per SESSION** — a session a fallback opened may not fall back BY ITSELF, which is
`docs/BUGS.md` #60, where `qairt → htp` on one turn and `htp → gpu` on the next walked two
lanes with each run honestly reporting one; and recovery is the user's, through
`/fallback-retry-primary` or an explicit `next-fallback` at a stall prompt. That last
qualification is load-bearing and was missing: the bound is on what Vesta does unasked,
and provenance alone must never refuse a hop the user chose and the runtime can prove is
safe (`docs/BUGS.md` #73).

**There are TWO bounded waits in the engine, both about zero output, and the first
one ASKS rather than acting.** `STALL_RECOVERY_INTERVAL_MS` (180 s,
`lib/llm/stall-recovery.ts`) applies to a FALLBACK attempt, and to a PRIMARY
attempt on a session a previous run already stopped at this threshold
(`FallbackSessionClaim.stoppedAtStall` — see option A below), and to nothing
else. It is cancelled by its first token — and the executor additionally refuses a raced deadline when any
token was observed — so a legitimately enormous decode is never touched and a
prefill that never answers is. The general "no timeout" rule stands everywhere else
and is not reversed: its argument is that a watchdog makes a deterministic strand and
a slow decode end in the same state with the same sentence, and a zero-output bound
is precisely the form that separates them.

**Crossing it is a USER DECISION, not a terminal.** Vesta cannot tell a stuck
runtime from a slow one on this device with this model, and being wrong costs
either an abandoned working prefill or a dead one sat on, so at the threshold it
reports what it can observe — the lane, this interval and the total silence, the
tokens (0 by construction), the engine's own generation cursor verbatim, which
interval this is, and what the next lane would be — and offers exactly four
answers, flat, with no recommendation:

| Choice | What it does | What it refuses to claim |
|---|---|---|
| **Stop run** | cancel; end the turn; model stays RESIDENT and is MARKED | nothing is said to be free unless the call came back |
| **Stop + unload** | cancel, then tear the exact session down | never "unloaded" without a receipt that confirms it |
| **Try next fallback** | cancel, prove release, load the next lane | refuses outright if the release is unproven |
| **Wait another 3 min** | nothing at all; re-arm the same bound | — |

**The prompt is only a question while its PREMISE holds, and that is enforced
atomically.** It asks about one state — this attempt is in flight and has
produced nothing — and the state can end while the dialog is on screen, which is
exactly what a merely-slow lane does. Enforcing the zero-output rule only where
the prompt OPENED let tokens stream into the bubble under a dialog reading
`Tokens so far 0`, and let a later tap cancel a generation that was producing
text or had already answered (`docs/BUGS.md`). The first token, a result and a
rejection each WITHDRAW the open instance in the same synchronous step
(`closeStallPrompt` → the store drops it and resolves its parked promise with
`null`, which is not one of the four answers) and latch a
`StallRecoveryInvalidation` reason: `first-output` leaves the generation running
unbounded, `settled-resolved` delivers its result, `settled-rejected` keeps the
REAL failure class instead of a stall. The executor re-asks the question itself
after the await rather than trusting the store — `Promise.race` says which
promise won, not what became true while nobody was looking — so a tap that
arrived anyway is recorded as REFUSED. An invalidated interval did not END its
attempt.

**Option A MARKS the session it leaves loaded.** Resident is A's contract and is
kept, but the resident session is the one that just said nothing for three
minutes, and the stickiness policy correctly refuses it a second fallback — so
the next message used to run on it as an ordinary primary attempt with no bound,
no prompt and no recovery surface at all. `markFallbackSessionStalled` writes
`stoppedAtStall` on the claim (serial-keyed, so it expires with the session), and
the next run's PRIMARY attempt gets the same first-output deadline. Crossing it
opens the same prompt, with the same four answers: `wait` and `stop` mean what
they always do, `stop-and-unload` releases the resident session through the
contract's own readers, and **`next-fallback` means what it says.** The mark is a
bound, never a diagnosis, and never a reason to unload.

**A later stall is a NEW stall event, and C is enabled for it.** That the
resident session was itself opened by a fallback is not a reason to refuse the
user another lane — the one-hop bound is on the AUTOMATIC budget, which an
explicit recovery continuation does not spend, and refusing on provenance alone
left a device whose only remaining options were restart or Manage Models
(`docs/BUGS.md` #73). So the bounded primary's C is offered whenever a real
candidate exists and performs the hop in this order, with no step skipped:
cancel with recovery attribution, require the abandoned generation's own promise
to settle, release that exact session and require a receipt that AUTHORIZES
continuing, **drop the sticky claim keyed by that session's serial on that
confirmation** (`releaseStickyClaim` — the explicit transition, so what follows
is a fresh recovery continuation rather than a second hop on a session that no
longer exists), then read a planner input for the device as it now is, take the
first lane below the released one, and admit it through `freshAttemptDecision`.
`stickyFallbackRefusal` is still ASKED afterwards and still refuses a claim that
is somehow still live — nothing is bypassed. The attempt is filed in
`recoveryHops` with `record.fallback` left null, because Vesta descended no lane
by itself. C is disabled, with the reason in the dialog, only when there is no
eligible candidate; and it is refused, in words, when the cancellation does not
settle, when the release cannot be attested, or when a genuine Stop lands while
the prompt is open. One candidate per choice, and chaining is still impossible.

**`awaiting-stall-decision` is a fifth owner state and could not be either of the
others.** During a consent wait nothing is running — the primary's session is
released and the target is not loaded — whereas here the native call is very
probably still in flight and still holding the engine's mutex while nobody waits on
it. `generating` hides that nobody is watching; `awaiting-consent` would say the
engine is free when it is the opposite. The record cursor says it too
(`stall-recovery-prompt`), and Diagnostics' `stallRecoveryValidity` reports whether
a parked prompt still belongs to the turn that owns the engine.

**Every unsafe step is gated on the cancellation SETTLING, which is not a JS
flag.** `cancelGeneration()` resolving says only that the request was delivered.
"Settled" means the abandoned generation's own promise came back, which is the only
evidence this process has that the native call released the mutex, and it is bounded
by `STALL_CANCEL_SETTLE_GRACE_MS` (30 s). Until it is true, **nothing is torn down
and no model is loaded** — a teardown or a `loadModel` issued then would queue
behind a call nobody can account for, which is build 1085's own failure. Erring
towards refusal is deliberate and is stated rather than tuned away.

**And a cancellation that never settles BLOCKS the runtime, in so many words.**
Refusing the teardown was right and was not enough: every engine operation takes
the lock, so the next message queued behind the abandoned native call and never
came back — a spinner whose cursor never left `lock-wait`, for the life of the
process. `lib/llm/runtime-block.ts` names that condition, and `generate`,
`loadModel` and `unloadModel` each refuse immediately, BEFORE the lock, with a
`RuntimeBlockedError`. The unload is refused too, which is the harder half to
argue and is deliberate: a release is exactly what somebody in this state wants,
and it cannot be given, because it would queue like everything else. Nothing
claims the runtime is clean, restart stays the escape hatch, and the block lifts
on EVIDENCE — one handler on the abandoned promise clears it if that call ever
returns — never on a timer. **Wait** is the one choice that touches none of this: the same generation, session, owner and native
call stay exactly as they are, the bound is re-armed from the moment the user chose,
one timer exists at a time, and there is no retry limit.

**A recovery cancellation is not a user cancellation, and the engine records
which it was.** The stall sequence must stop a generation in order to CONTINUE
the same run — the cancel is what every teardown and every further load is gated
on — and the engine has one stop flag. With no cause on it, `cancelGeneration`
set the very flag the run's own latch reads through `stopRequestedBy`, so option
C cancelled, proved the release, released the stalled session, counted the
authorization and then refused to start the lane the user had just authorized,
reporting the run as cancelled by them (`docs/BUGS.md` #69). `stopGeneration`
now takes a `StopCause`: `stopRequestedBy` answers for `"user"` only, and a
`"recovery"` cause never downgrades a `"user"` one for the same turn, so a Stop
racing it wins in either order and nothing is cleared after the fact. Both reach
the native layer identically.

**Automatic fallback is still one hop; a second hop is a different thing with a
different name.** `FALLBACK_ATTEMPT_LIMIT` (2) bounds what Vesta does unasked, and
the attempt loop has exactly ONE way back to its top: a `next-fallback` choice. The
record keeps them apart by construction — `fallback` is the automatic attempt,
`recoveryHops` is every attempt that needed a human, `explicitRecoveryHops` counts
the authorizations — and the two numbers must never be added into one "attempts"
figure. A hop reuses the contract's cleanup proof and `freshAttemptDecision`
UNCHANGED; it deliberately does **not** run `fallbackTransitionDecision`, because a
stalled attempt is classified `unknown` and the contract makes that terminal for an
AUTOMATIC retry — correctly — so claiming the contract allowed it would be a
relaxation dressed up as a check. The authorization is the user's, said plainly.
Each hop needs its own choice; chaining is impossible; when no candidate remains the
run terminalizes `exhausted` with the session already released.

**A response is checked, never trusted.** A prompt can be on screen for minutes, so
a tap carries the prompt instance, run, turn, surface, conversation, session serial,
attempt and interval number, and `stallRecoveryResponseMatches` requires all eight.
A mismatch, a turn that has lost the engine, or a run cancelled meanwhile is
recorded as the user's nominal choice AND overridden to `stop` with the reason — a
stale `next-fallback` can never load a model. The prompt is drawn only in the
conversation that owns the turn (`stallRecoveryVisibleIn`); dismissing it and
navigating away resolve NOTHING and it is still pending on return; the chat Stop
button is the one external resolution and is honoured as option A, which is what the
gesture means — and it is SCOPED to the thread it was pressed in, because a Stop
in another conversation answering a question the user was never shown is a
consequential choice nobody made (`docs/BUGS.md` #71). `ChatInput` therefore
takes a `canStop` (the conversation-scoped `responding`) separate from
`isGenerating` (the process-wide send refusal), which is the loose end #68 left:
the engine already refused that Stop, so the button was drawn where it could not
act.

`FallbackExecutionRecord.stallRecovery` holds one entry per threshold crossing with
everything needed to reconstruct it, **published when the threshold is crossed
rather than when the answer arrives** — `choice: null` means the prompt is still
open — and then mutated and republished in place, one logical row per interval,
never a second entry. Appending it afterwards meant the record said nothing at
all about a run parked on a question for minutes, which is the reader problem
#62 fixed elsewhere by making `record.stage` a cursor. Late settlement of an
abandoned call is written once into `stall.lateSettlement` — diagnostic only,
never resurrecting a terminalized turn. See `docs/model-execution-planner.md` → *The zero-output
threshold, and who decides*.

**The claim is written at the LOAD, not at the answer.** It used to be written after the
fallback's generation resolved, so every path in between — a failed fallback generation, a
Stop during the load (where the target deliberately stays loaded), a generation that never
returns — left a fallback model resident with nothing claiming it: `unexplained-session`,
an `attention` badge on a session Vesta had just built on purpose, AND no claim for
`stickyFallbackRefusal`, so #60's one-hop bound did not apply on the failure path at all
(`docs/BUGS.md` #61). `FallbackExecutorPorts.noteFallbackSession` is the one writer, called
after a successful load and again after a generation that answers; the claim's identity is
the serial read from the ENGINE, so a lane that names no session is not claimed and is
`unidentified-session` rather than a defect. A load cannot say the fallback WORKS, so
`FallbackSessionClaim.generated` is a separate field — `false` at the load, `true` after an
answer — read by every sentence the claim appears in and routed on by nothing, because the
session is used either way. Routing is EXPLICIT: `nextTurnRoute` names which of seven
bases a turn runs on, and **only `nothing-loaded` loads** — it takes `isLoaded()` and
`loadedSession()` as separate inputs, because the first is true for a resident session
whose lane records no identity and deriving one from the other would build a second
session over a live one. The conversation is **provenance, never a key**: there is one
native session, so conversation-scoping reuse would unload and cold-load on every switch,
reloading each time a primary just observed to fail. See
`docs/model-execution-planner.md` → *Fallback session stickiness*.

Per-turn metadata records, where the runtime reports it: model id/name, backend id and label
(`llama.cpp`, `Qualcomm GenieX / QAIRT`, `Qualcomm GenieX / llama.cpp`), compute label
(`CPU`, `Hexagon HTP / NPU`, `Hexagon HTP + CPU (hybrid)`), artifact label, SoC, runtime
version, total/TTFT/prefill timings, prompt and generated token counts, cached prompt tokens,
prefill and decode tok/s, context size, stop reason, history-trim state and session reuse.

Two rules enforced rather than trusted:

1. **Nothing is invented.** A metric a runtime does not report stays `undefined` and is
   displayed as not reported — never as `0`, which on a KV-reuse screen reads as a perfect
   cache hit. **Metadata therefore differs by backend**, legitimately.
2. **It never reaches the model.** `Message.generation` is a sibling of `content`, not part
   of it; there are prompt-isolation tests for this.

**Deterministic / model-skipped turns currently carry no LLM metadata at all** — there was
no generation. Recording *route*, *rule/handler*, *model invoked: yes/no*, *tool/action* and
*result* for those turns is PLANNED (`docs/ROADMAP.md`), as is device/runtime resource
instrumentation (RAM, process/native memory, model footprint, storage, CPU/threads, active
backend and NPU availability, thermal state, before/after load/unload snapshots).

Known diagnostics defects (see `docs/BUGS.md`): `History trimmed: no` is ambiguous after an
earlier trim; `Session reused: no (first turn after load)` may misdescribe a post-error
reset; and token accounting has been observed reporting a KV reuse larger than the prompt
itself. Labels and definitions in that area need an audit before they are relied on.

### Build provenance — which APK is this

A third question, answered by a third module: `lib/build/provenance.ts`. Current *app*
state, not per-turn metadata, and rendered as the **Build** card at the top of
Diagnostics plus the first section of both reports — outside every gate on that screen,
because a build has an identity whether or not a model is loaded.

- **Where it is generated.** `apps/mobile/plugins/with-build-provenance.js`, a static
  Expo config plugin. expo-constants' own `get-app-config-android.gradle` registers a
  `createExpoConfig` task that is always out of date and runs at **preBuild on every
  gradle build**; it calls `@expo/config`'s `getConfig()`, which applies the static
  plugins, and writes the result to the `app.config` asset inside the APK. So the plugin
  runs git on the build machine, and `Constants.expoConfig.extra.buildProvenance` reads
  it back on device. **Never shell out to git at runtime.**
- **Why a plugin and not a generated file.** Nothing is written into the repository, so
  the stamp cannot make the next build look dirty, and `expo prebuild --platform android
  --clean` cannot lose it — it lives in `app.json`'s `plugins` array and in the plugin
  file, both of which are ours.
- **How versionCode is maintained — automatically; there is no manual step, and none
  on a fresh clone either.** Two files, two jobs:

  | File | Tracked? | What it is |
  |---|---|---|
  | `apps/mobile/version.properties.seed` | **yes** | the repository's **floor** (`VERSION_CODE=1000`). Read on every resolution, written by nothing. Moved by hand, rarely. |
  | `apps/mobile/version.properties` | **no** (gitignored) | this machine's **live counter**. Rewritten by every artifact-producing build. |

  **`app.json` deliberately carries no `expo.android.versionCode`** — a second number
  there is exactly the failure to avoid. `expo.version` (versionName) stays in `app.json`
  and still moves **by hand**, at checkpoints only. versionCode is **automatic**.

  **The rule is one expression: the next build number is `max(local, seed) + 1`.** It
  covers all three cases. *Fresh clone* — no local counter, so it is created from the seed
  and the first build is seed + 1; nothing to run, look up or invent, and the build says
  `Vesta build counter missing; initialized from repository seed 1000.` *Ordinary build* —
  plain +1. *Stale clone* — a local counter **below** the seed is raised to the seed
  before issuing, because continuing underneath a committed floor is how a second machine
  produces an APK Android refuses to install over one already on the device (a lower
  `versionCode` is a downgrade and is rejected, Play Store or not).

  `apps/mobile/plugins/build-number.js` owns all of that; the block
  `plugins/with-build-number.js` appends to the generated `android/app/build.gradle`
  calls it **at Gradle configuration time, once per invocation**. That timing is the
  design: configuration finishes before any task executes, so the counter is already
  final when expo-constants' `createExpoConfig` task asks the config plugin for it. The
  manifest's `versionCode`, the `app.config` asset in the APK and the Diagnostics
  **Build** card are one number read twice. The inverse arrangement (the config plugin
  incrementing) cannot work: prebuild and `createExpoConfig` are separate Node processes,
  so the APK would be stamped with a build number its manifest does not carry.

  **Which invocations consume a number.** An invocation whose requested tasks are *all*
  known read-only — `help`, `tasks`, `projects`, `properties`, `dependencies`, `clean`,
  AGP's reporting tasks, an IDE sync (no task at all), or any `--dry-run` — consumes
  none. Everything else does, including `assembleRelease`, `assembleDebug`,
  `bundleRelease`, `installDebug`, `lint`, and **anything unrecognised**. That default
  direction is deliberate and must not be inverted: a spare gap costs nothing, a missed
  increment means two APKs claiming one build number. Skipping is always safe for
  consistency — the config plugin reads whatever the counter holds, so a skipped
  invocation still has the manifest and the embedded config agreeing.

  **Gaps are expected and fine**: a failed build, an aborted build and `clean assemble`
  in one go all behave sensibly, and 1001 → 1004 → 1005 → 1009 is normal. **Reuse is
  not**, so every failure is loud — a missing seed, a malformed seed, a malformed local
  counter, an unwritable or unverifiable counter all stop the build rather than fall back
  to a number an installed APK may already carry. A **malformed local counter is never
  silently reset from the seed**: it may have held a higher number that is already on a
  device.

  **Why only the seed is tracked.** The live counter changes on every build; tracking it
  would mark the tree dirty on every build after the first and `Dirty: no` would stop
  meaning anything. Ignoring it is narrower than teaching the dirty check to skip a path —
  git never reports it, so there is no exception to get wrong. The seed is tracked and is
  never written by a build, so it costs no dirtiness.

  **Known limitation — cross-machine uniqueness is bounded, not guaranteed.** Two clones
  that each build without committing will both issue seed + 1, seed + 2, … for different
  APKs. The seed bounds the damage (no clone starts *below* the committed floor, so a new
  machine cannot produce an APK that refuses to install over an older one) but does not
  remove it. The lever is raising the seed at a checkpoint: set it at or above the highest
  build actually installed anywhere, and commit it. Accepted for a single-developer
  repository.

  **Gradle's configuration cache would break this** and is not enabled here
  (`android/gradle.properties` sets only `org.gradle.parallel`). A configuration-cache hit
  skips script evaluation, so the counter would not advance and two APKs could share a
  number. Enabling it needs this revisited first.
- **How to refresh provenance before building.** Nothing to do — it is regenerated at
  preBuild on every Gradle build. To inspect what *would* be stamped without building:
  `npx expo config --json` and read `extra.buildProvenance`.
- **Feature env vars are PREBUILD INPUTS.** `VESTA_ENABLE_NPU`, `VESTA_ENABLE_ROUTER` and
  `VESTA_SCHEDULING_ONLY` are read by config plugins while `expo prebuild` writes
  `android/`, and by nothing afterwards. **Setting them only before `gradlew
  assembleRelease` does not regenerate missing native features** — Gradle packages
  whatever the generated tree already contains. That is how several release APKs from
  one commit shipped without the Qualcomm bridge while looking like ordinary builds
  (`docs/BUGS.md` #81). **Same git SHA ≠ same native capabilities.**
- **Generated-feature provenance (schema 2).** Each feature plugin reads its flag ONCE
  per execution through `plugins/build-features.js` (the only VESTA_* interpreter — a
  test holds that no other plugin reads `process.env.VESTA_`), applies or withdraws the
  feature from that value, and stamps the same value into the GENERATED
  `android/gradle.properties`: `vesta.features.npu` (with-system-actions),
  `vesta.features.router` (with-needle-router), `vesta.features.schedulingOnly`
  (with-permission-profile), always `true`/`false`. `with-build-provenance.js` reads
  those stamps FROM DISK inside `createExpoConfig` — **never `process.env`**, because
  that Node process inherits the shell's flags as they are NOW — into
  `extra.buildProvenance.features` as `"on"`/`"off"`/`"not-recorded"`. A tree with no
  stamp (generated before this) is **not-recorded, never off**, on the card, in the
  report, and in every verification. Diagnostics shows *Built with NPU*, *Built with
  Router*, *Scheduling-only*.
- **Three separate facts, never merged:** *source provenance* (commit + dirty),
  *generated-feature provenance* (what `android/` was generated WITH), and *runtime
  capability* (what the Qualcomm/router probes report on this device now). A build
  feature is never inferred from a runtime probe, nor the reverse.
- **The supported release build is a profile, not shell state:**
  `.\scripts\build-release.ps1 -Profile full` (NPU on, Router on, Scheduling-only off).
  Profiles live in ONE table (`PROFILES` in `plugins/build-features.js`): `full`,
  `default` (all off), `npu-scheduling-only` (the older README sequence). The script sets
  or CLEARS every flag, runs a clean prebuild, verifies stamps AND the files they stand
  for (`verify-tree`), assembles with `-PvestaExpectedProfile=<profile>`, re-verifies the
  tree and reads the APK's own `assets/app.config` (`verify-apk`). Any mismatch stops with
  the exact field: `Expected NPU=on; generated stamp says off.` `-DryRun` runs nothing.
  The flags are independent — no combination is refused (router without NPU builds; the
  Needle CMake skips non-arm64 ABIs with a warning).
- **The script proves THIS prebuild regenerated the tree.** `expo prebuild --clean`
  asks before cleaning a dirty git tree, and answering "No" returns without cleaning
  or regenerating — **with exit code 0**. So the script hands every prebuild a fresh
  token (`VESTA_PREBUILD_RUN`); `with-build-provenance.js` writes it as
  `vesta.prebuildRun` into `gradle.properties` in the SAME mod chain as the stamps (or
  removes an old one when handed none); `verify-tree --run <token>` requires exactly it.
  An earlier tree, however correctly stamped, carries another token or none. The token
  is a run identity only — never feature truth, never in the APK.
- **What `verify-tree` checks** is one table, `generatedMarkers()` in
  `build-features.js`, built from the plugins' own exported constants, in both
  directions: NPU → `native/android-npu/*.kt`, `geniex-android:0.6.1`,
  `android.minSdkVersion=27`, `reactNativeArchitectures=arm64-v8a`,
  `expo.useLegacyPackaging=true` (off → all absent / restored); Router → every router
  Kotlin, AIDL and C++ file, the fenced Gradle block, `.VestaRouterService` in process
  `:router` (off → all absent); Scheduling-only → `READ_CONTACTS` `tools:node="remove"`
  and NO plain declaration (off → the plain declaration present, no removal entry).
  Tested on trees the real plugins generate through Expo's own mod chain
  (`plugins/__tests__/fixtures/generated-tree.ts`).
- **The APK must be THIS run's.** After assembling, the script reads the build number
  this run allocated from `version.properties` with the counter's own pure
  `parseBuildNumber` (read-only — nothing resolves, bootstraps or increments), requires
  it to have advanced, and `verify-apk` requires the embedded `android.versionCode` to
  equal it and the embedded commit to equal `git rev-parse HEAD`.
- **The caller's shell is restored exactly.** `$env:` is process-wide and the script runs
  in the caller's process, so the script snapshots `VESTA_ENABLE_NPU`,
  `VESTA_ENABLE_ROUTER`, `VESTA_SCHEDULING_ONLY` and `VESTA_PREBUILD_RUN` (absent /
  empty / value), sets the profile only inside `try`, and restores in `finally` on every
  outcome including Ctrl+C; there is no `exit` inside the protected body. (Windows
  PowerShell 5.1 cannot hold an empty variable at all — assigning `""` deletes it — so
  "empty" exists to restore only on PowerShell 7.) Executed under both shells by
  `plugins/__tests__/build-release-script.test.ts`, with fake Expo/Gradle/git steps.
- **Raw `gradlew assembleRelease` still works** over an existing tree, and now prints
  `Vesta generated features: NPU: … · Router: … · Scheduling-only: …` at configuration
  (a block `with-build-provenance.js` appends to `app/build.gradle`, ABOVE the
  build-number block, so a mismatch fails before a number is consumed), with a WARNING
  for any not-recorded stamp. It fails ONLY when `-PvestaExpectedProfile=<name>` is
  passed and the tree does not match — a Gradle property, never a VESTA_* variable.
  None of this consumes a build number.
- **Legacy-tree limitation, stated plainly:** expected-profile enforcement exists only in
  an Android tree regenerated by a provenance-aware prebuild. A tree generated before
  this change has no validation block, so raw `gradlew assembleRelease
  -PvestaExpectedProfile=full` on it **silently ignores the property** and builds — Gradle
  cannot run enforcement code that is not in the tree. Its APK still reads not-recorded.
  The profile script is not exposed: it always regenerates and verifies before Gradle.
- **Dirty means** tracked modifications, staged changes, renames, conflicts **or**
  untracked files — `git status --porcelain --untracked-files=all` printing anything.
  Gitignored paths are excluded by git itself.
- **Nothing is invented, and it never reaches the model.** A field the build could not
  determine is `null` and renders *not recorded*; an unknown tree state is a third answer,
  never a quiet "no". Build metadata must never be concatenated into a prompt — a SHA in
  the prefix is a KV-cache change on every build. Held by
  `lib/build/__tests__/prompt-isolation.test.ts`.

---

## Model management

- **Installed vs selected vs loaded** are three separate states — see [Models](#models).
- **Explicit unload** exists (`model-store.unload()` → `llm-engine.unloadModel()`): it
  releases the runtime session without deleting files, and it asks the *engine* what is
  loaded rather than the registry.
- **Runtime fault semantics**: if an unload does not actually release the native session,
  the store records a `runtimeFault` and **activating or deleting that model is blocked**
  until an unload succeeds. A fault is shown with a retry, not swallowed.
- **Downloads**: direct-to-temp with free-space preflight, throttled progress with rate/ETA,
  pause/resume via a persisted resume token, size check and SHA-256 verification against
  HuggingFace's published LFS oid before the file is promoted. Verification **fails closed**:
  a published digest that cannot be confirmed quarantines the file. The GenieX hub pull is a
  ranged, retryable transfer whose partial bytes are kept and continued (`download-retry.ts`).
  A *failed* (as opposed to paused) GGUF download is not automatically resumed — see
  `docs/BUGS.md`.
- **NPU bundle integrity** is a `user_supplied_baseline`, not verification against a
  published digest: Qualcomm publishes none. Sizes for every file, SHA-256 for files ≤8 MB,
  nothing for the multi-GB shards — and it is labelled as that.
- **No auto-unload.** The foreground service keeps the process alive; memory pressure
  releases the embedding context first and keeps the chat model (ADR-015, ADR-016).

---

## Thinking / reasoning models

- Some models expose reasoning; Vesta separates it from the answer rather than showing raw
  tags. `ChatBubble` parses `<think>…</think>` (and an orphan closing tag) into a collapsible
  **Thinking** block; `stripThinkTags` keeps reasoning out of tool-call parsing.
- **CPU Qwen3 1.7B currently renders a proper Thinking block.**
- **NPU reasoning output has historically been inconsistent** — a literal opening `<think>`
  tag has been observed in assistant output. Whether QAIRT emits a closing tag consistently,
  uses a different template, or breaks the parser on stream boundaries is an open audit.
- **Qwen3 1.7B on the NPU currently has a severe reasoning/tool loop.** It persists on
  ordinary non-temporal input *after* time-context gating, so it is independent of the
  time-context change and must not be described as fixed by it.
- Reasoning that crosses a tool boundary can be lost when generation resumes after the tool
  result, and a failed generation currently discards streamed partial reasoning/answer
  (`docs/BUGS.md`).
- `enableThinking: false` suppresses reasoning per turn (used by the spoken assist surface,
  which has no room for thinking out loud).
**"Does it think?" is answered at TWO levels, and conflating them put a wrong label on a
real device.** `ThinkingCapability` is the **evidence** conclusion about an artifact — what
its chat format expresses and what its publisher says about the exact variant. `ThinkingStatus`
is the **user-facing** answer, derived per lane, and it adds the one thing a capability can
never state: whether *this build, on this lane*, can actually turn the channel on and off.
Five statuses: **`optional`** (controllable — the switch is offered AND the lane can show the
runtime honoured it), **`observed`** (this exact artifact HAS produced reasoning on this
device, and Vesta cannot control whether it does), **`capable`** (supported by evidence, not
observed here, no attested control), **`none`**, **`unknown`**. Precedence is in that order,
because `observed` means in so many words that the channel is not controllable, and because
one of them is a thing that happened while the other is a claim about a model. Three rules
hold over the type: capability ≠ controllability, observation ≠ controllability, and an
absence of observed reasoning is NEVER evidence of a non-thinking model. The status is
**derived, never stored** — a pure function of the capability report and the backend id, so
no column and nothing that can go stale — and an absent backend is an answer rather than a
default, since with no lane named nothing can attest a switch. The QAIRT case is why it
exists: a Qwen3 bundle's template carries `enable_thinking`, the lane forwards the flag into
GenieX's own `applyChatTemplate`, and GenieX reports nothing back — so the label is not
"optional" AND **no control is offered there at all**. A value being passed into a backend is
not enough to present a switch as a reliable user-facing control: flipping it would be a
promise this build cannot keep. `thinkingSwitchControl` therefore requires FOUR conditions
(optional capability, a switch read from THIS artifact, a lane that carries it, and a lane
that can attest the result), and `exposed === controllable`. The plumbing is preserved and
reported separately as `applied` — "would a stored preference reach the runtime" — which is
true on the GenieX lanes, so a choice stored before the control was withdrawn is still sent
and still named rather than silently dropped, and attesting a lane later is a change to one
table entry. Badges are drawn for the three positive statuses. See
`docs/thinking-capability.md` §2a and §10.

**Whether a model HAS a thinking mode is now detected from evidence, before it runs.**
`lib/models/thinking-capability.ts` is pure and decides between four states —
`CONFIRMED_THINKING`, `OPTIONAL_THINKING`, `CONFIRMED_NON_THINKING`, `UNKNOWN` — from the
artifact's own chat template (`tokenizer.chat_template` out of the GGUF metadata via
`loadLlamaModelInfo`, which loads no weights; `chat_template` in a QAIRT bundle's
`tokenizer_config.json`), from the exact published model the artifact says it is, and from a
reasoning block a real generation produced. Load-bearing rules: a **switch outranks a
marker**, so Qwen3's `enable_thinking` template is OPTIONAL rather than always-on; **where a
marker appears decides what it means** (below); an **observation outranks a structural
negative** but never downgrades a positive; a **file name decides nothing** and is carried as
`weak: true`; `CONFIRMED_NON_THINKING` is a statement about the chat format, not a promise
about the weights. Evidence is scoped by ARTIFACT (`thinkingScopeKey` — backend, artifact,
path, size, digest, runtime name, tokenizer path), not by `installationIdentity`, so a rename
or a Verify keeps a conclusion and a replacement does not inherit one. The pre-run record
lives on the `models` row and is re-derivable; a runtime observation lives in
`thinking_evidence` where a re-derivation cannot overwrite it, and **only positive
observations are ever written** — an absent thinking block proves nothing. Badges are drawn from the
five-state STATUS above, for its three positive members. **Detection changes no generation behaviour and no fallback
ranking**: `planModelExecution` is handed `thinkingObservations` and reads it nowhere.
See `docs/thinking-capability.md`.

**A template that MENTIONS a reasoning channel is not a model that produces one.**
`unsloth/Qwen3-4B-Instruct-2507-GGUF` embeds the original Qwen3 hybrid template with the
`enable_thinking` branch deleted, so it carries `<think>`, `</think>` and `reasoning_content`
in its history loop while its generation prompt is a bare `'<|im_start|>assistant\n'` —
and Qwen's own 2507-Instruct template contains none of those strings. So the structural read
asks whether the **generation prompt** opens a channel (`generationPromptRegion`): a switch is
OPTIONAL, an opened channel is always-on, Qwen3's empty closed `<think>\n\n</think>`
suppression branch is not an opened channel, and markers that only PARSE or RE-RENDER a prior
turn come back `weak: true, representational: true` — recorded, shown, deciding nothing. They
are deliberately not a NEGATIVE either, because a format whose model opens its own channel
(gpt-oss harmony) looks the same from here.

**Which published model an artifact IS is a separate, pure question**
(`lib/models/upstream-variants.ts`). `UPSTREAM_VARIANTS` is keyed by the exact published name,
every row read from the publisher's own template and model card with a `source` URL, and
`resolveUpstreamVariant` tries five routes strongest-first — a repo pin, the artifact's own
identity metadata (`general.basename`, `general.base_model.0.repo_url`, a bundle's
`_name_or_path`), the repo name, the GenieX manager's key, then the published name matched
WHOLE. It is **exact variants, never families**: `qwen3-4b-instruct-2507` and
`qwen3-4b-thinking-2507` are two rows with opposite answers, nothing matches "qwen3", "4b" or
"2507", two claims naming different models resolve to NOTHING, a shorter match inside a longer
one is subsumed, and a match followed by a variant qualifier or a four-digit release code is
refused. This is what gives a QAIRT bundle with no readable template an answer — without
pretending a template was read: the probe error stays, and no switch is offered. Identity is
resolved on every read, never stored; the record keeps the raw provenance claims.

**The one thing that reaches a generation is the user's own choice, and only where it can be
honoured.** `models.thinking_preference` (migration 13) is `on` | `off` | NULL per installed
row; NULL is the default and sends NOTHING, so the model's template default stands and a user
who never touches it gets the prompt they got before. `thinkingSwitchControl` offers the
control only when ALL FOUR hold: the state is OPTIONAL_THINKING, a switch was read from THIS
artifact's own template (a model that is optional because its PUBLISHER says so has nothing to
carry the value), the lane forwards the flag, and the lane can ATTEST what the runtime did
with it. All three lanes do forward it — llama.rn's `enable_thinking`, GenieX's
`applyChatTemplate(..., enableThinking, ...)` — but the GenieX lanes are `attested: false`,
which is what withholds the control: they render the template themselves and report nothing
back, so the switch is offered on llama.rn only and the detail line says why it is absent elsewhere.
The value still travels where a preference is already stored (`applied`), which is reported
and never used to draw a control. `lib/llm/thinking-mode.ts` reads the preference once per turn for the LOADED
session's model id (never the registry's `is_active` row) and Vesta's own suppression
(assist, extraction) wins over it. No reload; one re-prefill on the next message.

- PLANNED: model capability metadata (vision / context length / backend compatibility) shown
  in Manage Models instead of inferred from model names, and one normalized reasoning
  structure across backends. Reasoning capability itself is no longer planned — it is
  implemented, above.

---

**Raw output is separated into three channels ONCE per pass, and only one of them may
be shown.** `lib/orchestrator/output-channels.ts` is pure and backend-neutral — the three
lanes hand up text that differs in what it contains, never in how it must be read, so there
is nowhere to add a per-lane case. `reasoning` (a published marker pair), `protocol` (the
tool-call payload) and `prose` (everything left) come back with spans, plus `visible`
(reasoning removed, payload intact — what a parser wants) and `display` (the payload's span
removed and nothing else touched — what a message persists, so reasoning markup survives
byte-for-byte for the Thinking UI and `observedThinkingBlock`). **A turn whose visible
answer is NOT the model's prose keeps its reasoning in a sibling instead**: a tool turn's
`content` is the tool's own sentence, so the block the user watched stream lived only in
the streaming buffer and vanished when the tool finished (`docs/BUGS.md` #64, observed on
a `general_chat` turn). `Message.reasoning` is that sibling, on exactly the terms
`Message.failure` and `Message.generation` are — every path that turns messages into a
prompt reads `content`, so it structurally cannot reach the model and cannot widen #54 —
attached by the orchestrator only where `renderSource !== "model-prose"`, bounded at
`MAX_RETAINED_REASONING_CHARS`, and **persisted** in `messages.reasoning`
(migration 14), because the device showed that a block present until you navigate
away is worse than one never offered (`docs/BUGS.md` #67) — and because an
ordinary PROSE turn already persists its reasoning inside `content`, markers and
all, so the column stops a tool turn being the one exception rather than deciding
to store reasoning. A prose turn stores NULL there; absent stays absent. The rule is **classify up
front, never show and then erase**: a candidate opens at a `{` that begins the text or a
line, optionally behind a fence, and an INCOMPLETE one is withheld even before a `"tool"`
key arrives, because the alternative is the EOS-during-partial-JSON leak. `toolKeySeen` is
the only honest separator between a truncated tool call (which earns the correction retry)
and a truncated JSON blob (which earns an honest "cut off" and no second generation).
Ordinary JSON that is valid and is not a tool call stays prose, and arbitrary JSON is never
turned into a call: `asToolCall` repairs exactly four things and everything else — an unknown
tool, a wrongly-typed argument — is refused downstream BY NAME. `parseResponse`'s three
routes are unchanged and a test asserts the two never disagree about the same bytes.
`general_chat` is not special anywhere in this. See `docs/structured-output.md`.

**Tool looping is bounded per turn, deterministically and without a backend id.**
`lib/orchestrator/tool-loop.ts` is a ledger per logical user turn: a call fingerprint (tool
plus arguments with object keys sorted at every depth), a hop count bounded by
`MAX_TOOL_HOPS_PER_TURN`, and three rules — `repeat-in-turn`, `hop-limit`, and
`identical-payload` for a pass whose raw bytes match an earlier pass. It must never refuse
the same tool with DIFFERENT arguments (a timer and its earlier warning are one request) or
the same call on a LATER turn, and a call the admission guard already refused consumes no
hop. It bounds the loop BETWEEN generations; it cannot see inside one `generate` call, and
the control for that is the sampler's repetition penalty, which is a different kind of
bound — it makes repetition unlikely where the ledger makes a repeated CALL impossible.

**The repeat penalty reaches all three lanes; its WINDOW reaches one, and that asymmetry
is a fact about the SDK.** `GenerateOptions.penaltyRepeat` (1.1, the engine's long-standing
anti-loop default) threads to `BackendGenerateOptions` → `NpuGenerateOptions.repetitionPenalty`
→ GenieX's `SamplerConfig.repetitionPenalty`, which `build_sampling_params` maps to
llama.cpp's own `common_params_sampling.penalty_repeat` on the `geniex_llama_cpp` lane — the
identical field llama.rn sets — and `apply_sampler_config` maps to QAIRT's
`GenerationConfig.repetition_penalty`, Genie's own sampler on the same >1.0 convention. It
previously reached llama.rn alone, which was `docs/BUGS.md` #53. `penaltyLastN` stays
llama.rn-only because **`geniex_SamplerConfig` has no last-N member at all**: the llama.cpp
plugin never assigns `s.penalty_last_n` and the QAIRT plugin reads it from the context
bundle only, so there is nothing to widen it with and nothing is emulated out of another
knob. Stop sequences are sent on **no** lane today, and QAIRT would REFUSE one
(`GENIEX_ERROR_COMMON_PARAM_NOT_SUPPORTED`) rather than ignore it. The per-lane table is
`lib/llm/sampling.ts` (`SAMPLER_SUPPORT`, with its GenieX 0.6.1 source citations), and
`requestedSampling` DROPS every control a lane cannot carry before anything is sent or
reported — so `RunRecord.requestedSampling` and the Diagnostics sampler rows describe what
Vesta **sent**, never what a runtime applied: neither plugin reports its sampler back, so
there is nothing there to attest with. Full matrix: `docs/NPU-BACKEND.md` §10.

## Tool system

Tools are declared as JSON schemas (`lib/tools/tool-registry.ts`) injected into the system
prompt; the model emits structured JSON instead of prose when it recognizes an action.
Currently registered:

```
set_alarm, create_event, set_reminder, set_timer, navigate_to, search_contacts,
make_call, send_sms, get_calendar_events, query_document, get_time, general_chat
```

Each maps to a standard Android Intent or ContentResolver query — no Accessibility Service,
no root, no permissions beyond the standard ones (SET_ALARM, READ_CALENDAR, …). Destructive
tools pass a confirmation gate; read/query tools return data that a second generation answers
from. The dispatcher's grounding guard refuses a temporal parameter the user never said, and
its action-admission guard (`lib/guards/`) refuses a call that is grounded and still not the
action the request asked for.

`get_calendar_events.date` is **optional, and omission is how the schema says "today"**:
an absent date is resolved from the device clock in the dispatcher at the moment the call
runs, a date the model did supply is never quietly replaced, and a caller that HAS the
day — a router under protocol 3, handed the turn's reference instant — still omits it,
because the reference instant is context rather than evidence. See `docs/router-backends.md` §2c.

A read-only subset is also exposed over the **local MCP server** (loopback-bound,
per-client bearer tokens, off by default).

---

## Storage

SQLite via `expo-sqlite`, one database (`vesta.db`), migrations numbered in
`lib/storage/database.ts` (`MIGRATIONS` + `SCHEMA_VERSION`; any change to an existing table
goes through a numbered migration, never an edit to the baseline `CREATE TABLE`).

Current tables: `messages` (with `tool_call`, `tool_result`, `model_used`, `latency_ms`,
`generation_meta`, `reasoning`), `conversations` (with `routing_override`, migration 15), `memories`, `pending_extractions`, `knowledge_files`,
`config`, `models` (with `thinking_capability` and `thinking_preference`), `documents`,
`chunks` (embedding BLOBs),
`mcp_clients`, `router_models`, `compute_evidence`, `thinking_evidence`.

`compute_evidence` and `thinking_evidence` are both durable RUNTIME observations, kept out of
`models` for the same reason: a row update must not be able to overwrite a fact about
something that happened, and a re-derivable claim about an artifact must not be able to
retract one. Each is keyed by a scope, not by a model id.

`router_models` is the router-model inventory and is deliberately NOT part of `models`: a
router model has a different artifact format, a different runtime, a separate process, its
own version scheme and a rollback guarantee no chat model has. One row per installed model,
keyed `(engine, model_version)`, with the slot it occupies (`active` / `previous` /
`candidate`, or none) as a nullable column — so a model that failed to load stays installed
with its error instead of vanishing with the evidence. A partial unique index on
`(engine, slot)` makes two active models for one engine impossible below the application.
**Slots are per engine**: Needle and FunctionGemma each have their own active model.

---

## Languages

English and Italian from day one — system prompt, benchmark dataset and confirmation
messages must work in both. Note that several documents (`docs/ARCHITECTURE.md`,
`docs/SPEC.md`, parts of `docs/GAMEPLAN.md`) are written in Italian; match the language of
the file being edited. Further languages are a later addition, not current scope.

---

## Key constraints

- **Offline-first**: every feature MUST work without internet. The only outbound request a
  default build makes is downloading a model the user picked.
- **Minimal native**: Kotlin/C++ only for inference bridges, Android Intents, the foreground
  service, the MCP transport and the widget/assist activities. Everything else in TypeScript.
- **Backends are not interchangeable**: never describe a lane's capabilities as if they were
  shared, and never label a run's compute from settings or selection instead of from what
  actually executed it.
- **Never invent a measurement.** Absent is a value; `0` is a claim.
- **Prompt changes are KV-cache changes.** Read the three invariants above before editing
  `prompt-builder.ts`.
- **Scope**: check `docs/ROADMAP.md` and `docs/BUGS.md`. Do not build roadmap items as a side
  effect of another task.

---

## Repository structure

```
vesta/
├── apps/
│   └── mobile/                      # React Native + Expo
│       ├── app/                     # Screens (Expo Router): chat, history, models,
│       │                            #   memories, documents, settings, diagnostics, mcp
│       ├── components/              # ChatBubble, ChatInput, AssistOverlay, Markdown, …
│       ├── lib/
│       │   ├── orchestrator/        # prompt-builder, response-parser, tool-dispatcher,
│       │   │                        #   memory/knowledge managers, session warmer/boundary
│       │   ├── llm/                 # llm-engine, backends/ (3 lanes), run-record,
│       │   │                        #   generation-metadata, session-cache, perf-config
│       │   ├── models/              # registry, catalog, downloads, integrity, NPU hub,
│       │   │                        #   bundles, chipset identity, compute unit,
│       │   │                        #   thinking capability (pure) + probe + observation,
│       │   │                        #   upstream variants (exact published identity)
│       │   ├── router-model/       # the deployable-artifact contract: manifest, compat,
│       │   │                        #   versioning, slots. Pure, no I/O
│       │   ├── router-lifecycle/   # install, verify, activate, roll back, over ports
│       │   ├── router-eval/        # the on-device A/B harness, backend-neutral
│       │   ├── guards/              # action admission: which action, aimed at whom.
│       │   │                        #   Pure, engine-blind, refusal-only
│       │   ├── scheduling/          # parse, triggers, grounding, intent-to-tool,
│       │   │                        #   cancellation
│       │   ├── time/                # world-time (IANA)
│       │   ├── tools/               # tool registry
│       │   ├── documents/           # RAG import, chunking, retrieval
│       │   ├── mcp/                 # JSON-RPC engine for the local MCP server
│       │   ├── diagnostics/         # report, sections, delivery
│       │   ├── build/             # build provenance read off the embedded config
│       │   ├── storage/             # SQLite wrapper + migrations
│       │   ├── store/               # zustand stores (chat, model, assist, notices)
│       │   ├── assist/              # system-assistant (ACTION_ASSIST) surface
│       │   ├── ui/, markdown/       # shared UI helpers and rendering
│       │   ├── native/              # TS wrappers over the Kotlin modules
│       │   └── dev/                 # frozen historical prompt builders + prefill benchmark
│       ├── native/android/          # Kotlin modules
│       └── android/                 # Expo prebuild output
├── scripts/benchmark/               # Ollama-based prompt/tool benchmark (historical gate)
├── docs/                            # see below
└── README.md, CHANGELOG.md, CLAUDE.md
```

There is **no `apps/mac-hub/`** — the Mac Hub was parked and never created.

---

## Reference docs

| Doc | What it is |
|---|---|
| `docs/ROADMAP.md` | **Current** — planned work for this fork |
| `docs/BUGS.md` | **Current** — confirmed bugs, investigations and parked issues |
| `docs/NPU-BACKEND.md` | **Current** — GenieX/QAIRT licensing, setup, artifacts, errors, session semantics, and the per-lane sampler matrix (§10) |
| `docs/thinking-capability.md` | **Current** — evidence-backed thinking/reasoning detection: the metadata sources audited per lane, the four capability states, the precedence that puts a chat template above an observation above a file name, the artifact scope that stops a reinstall inheriting evidence, and why the planner is handed the metadata and never reads it |
| `docs/structured-output.md` | **Current** — the three output channels (reasoning / structured protocol / final prose), why a candidate payload is withheld up front instead of erased afterwards, the per-backend raw-output matrix, the per-turn tool-loop policy and what it cannot bound, parser hardening, what reaches model history, and the per-pass diagnostics |
| `docs/router-backends.md` | **Current** — the selectable tool-routing lane: backend registry, persisted choice, tool-schema-v2 grounding, the one orchestrator call site, canonical `RouterDecision`, router protocol v3 and its `code` vocabulary, the LiteRT-LM FunctionGemma host, and per-engine availability |
| `docs/router-temporal-rules.md` | **Current** — the authoritative temporal rules a router must mirror: same-weekday semantics, passed times, the six meridiem rules, `set_alarm.date`, DST, what Vesta constrains and what it cannot, the protocol-3 request contract and the pinned context block |
| `docs/router-model-contract.md` | **Current** — what a deployable router model is: manifest, versioning, verification, offline-first updates, rollback, eval gates |
| `docs/router-evaluation.md` | **Current** — the reproducible Needle-vs-FunctionGemma path: the frozen corpus and its freeze record, the case format, temporal-argument equivalence (what counts as the same answer, and the `$temporal` partial for a relative date), the backend-neutral result schema and its run provenance, FunctionGemma artifact placement, and the blockers before an official run |
| `docs/ARCHITECTURE.md` | System design and ADRs (Italian). ADRs are cumulative; later ones supersede earlier ones |
| `docs/SPEC.md` | Schemas, tool definitions, native module interfaces (Italian) |
| `docs/PRD.md` | Product vision and user stories (Italian) |
| `docs/GAMEPLAN.md` | **Historical** — original phase plan, exit gates and the decision log |
| `docs/FASE0-RESULTS.md` | **Historical** — the original model/prompt benchmark results |
| `docs/RELEASING.md` | Release/signing process |
| `README.md` | Fork framing, feature summary, build instructions, upstream attribution |

---

## Legacy / historical context

Kept because the reasoning is still worth having — **not** current terminology.

**Prompt-layout versions `V1`–`V5`.** The original project labelled successive system-prompt
layouts by number, and those labels appear in `docs/GAMEPLAN.md`, `docs/ARCHITECTURE.md`
(ADR-011), `docs/FASE0-RESULTS.md`, and in the frozen builders under `lib/dev/`
(`prompt-v2.ts`, `prompt-v3.ts`) that the prefill benchmark still compares against. Reading
history, they mean: `V1`/`V2` early rule sets with the date near the top of the system prompt;
`V3` a stable prefix plus a volatile date tail; `V4` a fully static system prompt with the
date on *every* user message; and the current layout, which keeps the static prompt and makes
the per-message time context *conditional*. **Do not call current work `V5` or coin `V6`.**

**The measured KV-cache lessons, which still govern the design.** On a Pixel 10 Pro with
Qwen3 4B Q4_K_M: a date above the tool schemas re-prefilled the entire prompt every minute
boundary (~64–79s warm turns); a stable prefix with a volatile date tail still re-prefilled
the history below it, growing 5.1s → 12.0s as history accumulated; a fully static prompt with
per-message annotation made every turn a pure append, flat at ~5.9–6.5s, *with larger prompts*.
Cold start went 37.3s → 2.8s with the on-disk prefix session cache. This is why the invariants
above are invariants.

**Original phase plan (`Fase 0`–`Fase 6`).** Fase 0 model validation (Qwen3 4B won at 97.8%
tool / 98.9% JSON on a bilingual benchmark), Fase 1 Android MVP with 4 tools, Fase 2 all 10
tools, Fase 3 document RAG, Fase 4 KV-cache performance, Fase 5 reliability and release,
Fase 6 MCP and beyond. The exit gates and the decision log are in `docs/GAMEPLAN.md`.

**Decisions from that era that still hold**, recorded as ADRs in `docs/ARCHITECTURE.md`:
single model instead of a FunctionGemma 270M router cascade (ADR-007 — the cascade was
evaluated and dropped because routing was never the bottleneck); brute-force TS cosine
retrieval instead of sqlite-vec (ADR-008, superseding ADR-003); llama.rn instead of a
hand-written NDK bridge (ADR-006); reminders via `expo-notifications` (ADR-009); no
auto-unload (ADR-015, amending ADR-004); deterministic scheduling before the model (ADR-019).

**Parked, and not part of current scope:** the Mac Hub ("Vesta Hearth" — a Node.js + Ollama
+ WebSocket LAN companion delegating to a 70B model, auto-discovered over mDNS) and the iOS
port, both parked under the Android-first re-scope (ADR-010). Note that ADR-021's title still
says the NPU backend is "not yet implemented"; ADR-022 and `docs/NPU-BACKEND.md` supersede it,
and the lane is implemented and verified on device.

## Handoff work for shared development across agents and shortening context usage within claude code
@AGENTS.md
