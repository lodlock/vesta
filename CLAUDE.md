# LODNARB — Claude Code Operating Context

@AGENTS.md

This file is intentionally an **operating brief**, not a design-history archive. It should
contain only cross-cutting facts and invariants Claude needs in most sessions. Detailed
subsystem behavior belongs in the code and the referenced docs.

**The code wins.** If this file disagrees with the implementation, treat this file as stale
and fix the documentation rather than forcing the code to match old prose.

---

## What LODNARB is

LODNARB is a **local-first, on-device AI personal assistant** for Android. It supports ordinary
conversation, deterministic system actions, local document/RAG use, memory, multiple local
model backends, optional specialized tool routing, and local integrations without requiring
cloud inference.

This repository is a substantially extended fork of `RisorseArtificiali/vesta` (`upstream`),
published as `lodlock/vesta` (`origin`; a rename to `lodlock/lodnarb` is planned). Preserve
upstream attribution and history; current work follows this fork's `docs/ROADMAP.md` and
`docs/BUGS.md`.

### Identity

The product was renamed from Vesta to **LODNARB** (publisher PostCog) in 0.4.0: application ID
and Kotlin namespace `com.postcog.lodnarb`, scheme `lodnarb://`. It is a separate app, not an
update to `com.cosmico.vesta`, and nothing migrates from a Vesta installation.

- Platform identity and the assistant's name are separate facts (`apps/mobile/lib/brand.ts`):
  `PLATFORM` names the app; `DEFAULT_ASSISTANT_NAME` is what the system prompt calls the
  assistant, and a future user-configurable name replaces only the latter.
- Deliberately unchanged legacy names: the router manifest/eval contract fields
  (`minVestaVersion`, `maxVestaVersion`, `vestaVersion`, `vesta-too-old`, …), `vesta-router`
  artifact names and repository, the shared allocator directory `.git/vesta-build-numbers/`,
  the upstream artwork files `assets/brand/vesta-*` (kept, referenced by nothing), and
  historical records.
- Brand artwork is the owner-supplied LODNARB set (`apps/mobile/assets/brand/ARTWORK.md`:
  mapping, hashes, SDK 58 scaling). Never regenerate, redraw or re-pad it; wire it only through
  `app.json`, `native/android/src/main/res` and config plugins. Rotating backronyms are text,
  separate from the graphics (PLANNED; owner-supplied catalog).

### Terminology

- Do **not** call current work `V1`/`V2`/`V3`/`V4`/`V5`; those names belong to historical
  prompt-layout experiments.
- `Fase 0…6` are also historical phase labels. Do not use them to scope current work.
- Mark architecture or features that do not exist yet as **PLANNED**.
- Do not turn historical measurements, model behavior, or old device observations into
  current facts. Use current diagnostics/tests/code.

---

## Architecture snapshot

```text
React Native + Expo app (TypeScript)
  ├─ deterministic pre-model layer
  │    abandonment → scheduling parser → world time
  ├─ orchestrator
  │    router proposal → prompt → model → output classification → guarded dispatch → post
  ├─ model/backend registry
  │    qualcomm_npu      = GenieX / QAIRT context bundles
  │    geniex_llama_cpp  = GenieX llama.cpp, runtime-owned GGUF
  │    llama_cpp         = llama.rn / GGUF CPU floor
  ├─ native Android layer
  │    inference bridges, system actions, foreground service, local MCP transport
  └─ local storage
       SQLite + model artifacts + GenieX bundles + prefix/session cache
```

RAG retrieval is currently a brute-force cosine scan in TypeScript over embedding BLOBs;
Expo SQLite does not load `sqlite-vec`.

---

# Cross-cutting invariants

## 1. Model/backend identity is explicit

LODNARB has multiple backend lanes. They are **not interchangeable**.

- A declared `InstalledModel.backend` is a fact about that installed artifact. Do not silently
  move it to another lane because a runtime probe is temporarily unavailable.
- Backend capabilities and metrics differ legitimately. Do not invent common capabilities.
- Qualcomm/QAIRT artifacts are SoC-specific. A wrong-SoC artifact is refused, not "slower".
- The Qualcomm binaries are not committed to this repository. The NPU bridge is opt-in
  (`LODNARB_ENABLE_NPU=1` at prebuild); a default build contains no Qualcomm dependency.
- QAIRT does not silently fall back to CPU after a failed NPU load.
- A run's backend/compute label comes from what actually executed it, never from settings or
  selection. The NPU claim is deliberately bounded and `computeAttested: false` is surfaced.
- Embeddings remain on llama.cpp in their own context.

When working on backend details, read `docs/NPU-BACKEND.md` and the implementation in
`lib/llm/backends/`.

## 2. Installed, selected, loaded, routed and fallback state are different facts

Never collapse these:

1. **Installed model** — durable registry row/artifact.
2. **Global primary** — user's globally selected model.
3. **Thread override** — durable routing intent for one conversation.
4. **Fallback profile** — durable user policy for fallback ordering.
5. **Sticky fallback** — process/session execution state explaining why a fallback remains
   resident.
6. **Loaded session** — the physical runtime state right now.

A selected model may be unloaded. A loaded model may differ from the global primary for an
explained reason. A thread override changes only that conversation's routing intent; it does
not silently rewrite the global selection or fallback profile.

"Is it loaded?" is a question for the **engine** (`getModelInfo().loaded`, `loadedSession()`),
never for the registry's selected row — asking the registry is how a session gets built for a
model nobody asked for.

A saved exact target that no longer exists must not be replaced with a vaguely similar one.

See `docs/model-execution-planner.md` before changing thread routing, fallback selection,
session stickiness, or execution planning.

## 3. GenieX has one shared native session

`qualcomm_npu` and `geniex_llama_cpp` share one native `LlmWrapper`. Session state therefore
belongs in the shared GenieX session scope, never duplicated independently inside the two
backends.

Important consequences:

- every stateful foreground generation declares a `conversationId`;
- session reuse/reset decisions are made centrally;
- dirty/reset/release state must be authoritative for the shared resource;
- a stateful backend must expose a real reset outcome rather than pretending success;
- cancellation, failed reset, and unconfirmed teardown must not silently mark the session
  clean;
- a trimmed but still valid session may remain reusable; "trimmed" is not synonymous with
  "dirty".

The detailed decision order and dirty-reason vocabulary live in code and
`docs/model-execution-planner.md`; do not duplicate them here.

## 4. The model is optional; deterministic behavior comes first

The implemented foreground pipeline is conceptually:

```text
user
  → deterministic abandonment / scheduling / world-time
  → optional specialized router proposal
  → static prompt + conversation history
  → selected model backend
  → one output classification
  → validation / grounding / action admission / confirmation / dispatch
  → persistence + background work
```

A deterministic hit means **no chat model needs to load or generate**.

The router is a proposal mechanism, never a second dispatcher or an authority source.
Everything it proposes goes through LODNARB's host-side validation and the same action path.

## 5. Conversation history is context, never authority

A model or earlier transcript cannot authorize a consequential action merely because relevant
words appear in history.

For scheduling, model-proposed action authority comes only from LODNARB's deterministic parser:

- the current utterance was recognized as the relevant request and deliberately deferred; or
- the current reply validly fills the parser's own pending clarification for that same
  conversation.

Raw trigger words, model text, old tool calls, previous-user mentions, questions and negated
requests do not create authority.

Pending deterministic clarification state is per conversation and bounded. A reply is accepted
only as the value actually requested; unrelated text must not be lazily stuffed into a slot.

Deterministic layers distinguish an **answer** from a **question** (`DeterministicResult.resume`
/ `.clarification`): a clarification keeps the surface open and is resumed; a finished answer
must not carry into the next turn. Do not collapse that type.

See `lib/scheduling/authority.ts`, `lib/orchestrator/pending-clarification.ts`,
`lib/guards/`, and `docs/router-temporal-rules.md`.

## 6. Guards refuse; they do not retarget

Grounding asks whether a value could have come from the user. Admission asks whether the
proposed action is actually the action the user requested.

Guard code should fail closed. It must not "helpfully":

- choose one of multiple people;
- retarget an action;
- invent a message body, time, date or duration;
- silently substitute a different semantic interpretation;
- use confirmation as a substitute for action correctness.

Contact resolution must not pick the first ambiguous match.

## 7. Prompt/KV stability is an architectural constraint

Source of truth: `apps/mobile/lib/orchestrator/prompt-builder.ts`.

Three invariants:

1. **The system prompt is static across turns.** Do not interpolate current date/time or
   per-turn state into it.
2. A stored user message's rendered form is a pure function of its own content and
   `createdAt` for the device timezone; the time-context gate must not depend on "current
   turn" or the wall clock.
3. An ordinary non-temporal message reaches the model as the user's own words. A
   `[Time context: …]` block is attached only when the original message contains temporal
   evidence.

Prompt changes are performance changes because they can destroy prefix/KV reuse. Do not
reconstruct the production prompt from documentation; read the builder and its tests.

The history window stride and canonical memory ordering also exist to preserve stable prefixes.

## 8. Router invariants

Tool-routing backends are implementation details behind one host contract.

- A router returns a **proposal**, never an executable authority.
- The user's text and temporal context remain separate fields.
- LODNARB re-derives scheduling semantics from its own parser before execution.
- A router disagreement or ungrounded value is refused/escalated rather than silently fixed.
- Stored unknown router preferences fail closed rather than silently switching backend.
- Availability is per engine/device/artifact, not one global boolean.
- Compatibility and inference-contract checks are host-side and fail closed.
- The canonical router tool surface is fixed; UI/chat localization is a separate concern.
- Experimental router support must never silently become a fallback route.
- The orchestrator is the one production call site of `lib/router`; a routed call is
  dispatched with `source: "model"` provenance so the dispatcher's own guards run on it again.
- No router type carries a model confidence score. Do not add one or gate on one.
- Router eval results are a statement about the model **and this host**. Removing or narrowing
  a refusal, moving a guard later, or widening grounding's notion of evidence requires bumping
  `ROUTER_ADMISSION_POLICY_VERSION` (`lib/guards/admission-policy.ts`); a new or widened
  refusal does not. Editing the router system prompt/policy block or the canonical tool
  surface changes inference-contract digests. See `docs/router-model-contract.md` §4b/§5b.

For manifest versions, digests, runtime-version rules, exact policy versions, update channels
and eval gates, read:
- `docs/router-backends.md`
- `docs/router-model-contract.md`
- `docs/router-evaluation.md`
- `docs/router-temporal-rules.md`

Do not mirror those specifications here.

## 9. Engine ownership and cancellation are turn-scoped

There is one inference engine and multiple logical surfaces. `lib/llm/engine-owner.ts` is the
authority for which logical turn owns it.

- The engine lock serializes native operations; the owner claim answers whose turn may act.
  They are different mechanisms.
- Foreground chat/assist may pre-empt durable background extraction; foreground turns do not
  pre-empt one another.
- A process-global Stop flag is not sufficient. Cancellation is attributed to the exact
  logical owner.
- A Stop from another conversation/surface must not cancel or answer a hidden prompt.
- Loads may be non-cancellable at the native layer; user Stop should still be acknowledged
  immediately and prevent generation once the load returns.
- Waiting for consent or a stall decision is still part of the owning turn.

Read `docs/model-execution-planner.md` before changing owner states, lock behavior, Stop
authority or fallback waits.

## 10. Fallback is an execution pipeline, not just generation retry

Fallback handling must distinguish:

- candidate unavailable/ineligible before execution → **skip**, with provenance and no fake
  attempt;
- candidate actually loaded/generated → **attempt**;
- stale saved identity that no longer resolves → conservative stop/refusal rather than
  shopping for a replacement.

A primary that cannot run before generation may enter the fallback path according to the
current execution contract. Do not infer load-failure cleanup safety merely from a rejected
promise; native ownership/release evidence matters.

Automatic fallback and explicit user-authorized recovery are different budgets/policies.
Do not merge their accounting.

An automatic fallback never writes the global selection, the fallback profile or a thread
override; a durable thread choice requires an explicit user choice.

There is no generic generation timeout or watchdog. The only bounded waits are the zero-output
ones below; a watchdog would make a deterministic strand and a slow decode indistinguishable.

### Zero-output stall recovery

A bounded zero-output wait is a **decision surface**, not a diagnosis. When the stall-recovery
path is active, the user can choose:

- stop the run;
- stop and unload, but only after release can be proven;
- try the next fallback, but only after cancellation settlement and release are proven;
- wait again on the same generation.

First output or settlement invalidates an open zero-output premise. Cancellation being
*requested* is not proof that the abandoned native generation has settled. If a native call
cannot be accounted for, runtime operations must fail fast rather than queue forever behind it.

Synthetic stall injection exists only to exercise this real recovery path. Keep synthetic
provenance obvious and isolated from normal execution.

Detailed states, records and transition rules: `docs/model-execution-planner.md`.

## 11. Structured output, reasoning and tool loops are separate concerns

Raw model output is classified once per pass into:

- reasoning;
- structured protocol/tool payload;
- final prose.

Only final prose is ordinary visible answer text. Candidate/incomplete tool protocol must be
withheld rather than briefly displayed and then erased.

A tool turn may persist reasoning separately from the rendered action result; that reasoning
must never be replayed into model history accidentally.

Tool looping is bounded per logical user turn by deterministic call fingerprints/hop limits.
That is different from sampler repetition penalty, which merely makes token repetition less
likely.

See `docs/structured-output.md`.

## 12. Thinking capability is evidence-backed, not name-backed

Do not infer thinking from filenames or model-family names.

Separate:

- artifact capability evidence;
- an actual observed reasoning block;
- whether a backend can carry a thinking preference;
- whether the backend can **attest** that the control was honored.

User-facing controllability is offered only where the runtime can support and attest it.
Absence of observed reasoning is not proof of a non-thinking model.

Exact variant identity matters: instruct and thinking variants of the same family may have
opposite answers.

See `docs/thinking-capability.md`; keep the full evidence precedence there rather than here.

## 13. Diagnostics record facts; they do not create them

Keep these questions separate:

- what the latest runtime call did (`run-record`);
- what produced a particular stored message (`generation-metadata`);
- how a logical turn transformed raw → parsed → rendered (`turn-trace`);
- where a current `generate()` call is (`generation-progress`);
- what is selected versus what is physically loaded (`current-model`);
- build identity/provenance.

Rules:

- absent runtime metrics remain absent; never display invented `0`;
- per-backend metadata may legitimately have different fields;
- generation metadata is a sibling of message content and must never enter prompts; neither
  may build provenance (a SHA in the prefix is a KV-cache change on every build);
- deterministic/model-skipped turns must not pretend a model ran;
- process/session provenance is not durable model preference.

Detailed diagnostic wording and historical bugs belong in `docs/BUGS.md` and subsystem docs,
not here.

### Diagnostic content privacy

Every diagnostic store decides **at capture** through `lib/diagnostics/privacy-policy.ts` whether
it may keep interaction content (user/model text, tool arguments/results, free-text reasons and
errors): only under the expiring content opt-in, purged on opt-out/expiry, nothing new with
logging off. A new diagnostic store registers with `registerDiagnosticStore`. Conversation
history is not a diagnostic store.

### Diagnostic secret redaction

Raw native/runtime errors may remain internal where needed for classification and control flow, but any native/runtime error text that is **persisted, displayed, copied, or exported** must pass through the shared `redactSecrets` boundary in `lib/diagnostics/secret-redaction.ts`. Preserve machine-readable error code/class separately so sanitizing user-visible diagnostic text does not break failure classification. New diagnostic persistence/display/export paths must use the same boundary rather than implementing their own redaction.

## 14. Build identity and generated native features must be truthful

The version is **MAJOR.MINOR.PATCH.BUILD**. The base `expo.version` (strict SemVer) is manual;
BUILD is the automatically allocated Android versionCode. Gradle composes the manifest
versionName from the two, and Settings and Diagnostics compose the same string from the embedded
config. Anything that needs SemVer (router compatibility, MCP) uses the base. Never type the
suffix or allocate a second number (`docs/build-numbers.md`).

Core rule: **gaps are fine; reuse is not**.

- `app.json` deliberately carries **no** `expo.android.versionCode`; do not add one.
- The tracked floor is `apps/mobile/version.properties.seed`. `plugins/build-number.js`
  allocates at Gradle configuration time, under a lock, from a counter and append-only
  ledger shared by every worktree of the clone (`.git/vesta-build-numbers/`), above the
  seed and every checkout's gitignored `version.properties`. Only APK/AAB-producing
  invocations consume a number. See `docs/build-numbers.md`.
- **Do not enable Gradle's configuration cache** without revisiting this: a cache hit skips
  script evaluation, the counter does not advance, and two APKs can share a versionCode.

Build provenance must describe the APK/tree that was actually built, not whatever feature
environment variables happen to exist in a later shell. A field that cannot be established is
"not recorded", not false.

- `LODNARB_ENABLE_NPU`, `LODNARB_ENABLE_ROUTER`, and `LODNARB_SCHEDULING_ONLY` are **prebuild inputs**. They are read by config plugins while Expo generates `android/`; setting them only before Gradle does not change an already-generated tree.
- Supported release builds use `.\scripts\build-release.ps1 -Profile <name> -Signing <official|community|development>`. Profiles are defined centrally in `plugins/build-features.js`; the script sets/clears all feature inputs, performs a clean prebuild, verifies the generated tree, builds the APK, and verifies the APK's embedded provenance.
- Generated-feature provenance, source/git provenance, and runtime capability are three separate facts. Never infer one from another. A missing generated-feature stamp is **`not-recorded`**, never equivalent to `off`.
- A provenance-aware prebuild stamps a per-run `LODNARB_PREBUILD_RUN` identity into the generated tree. Build verification requires the generated tree to belong to that prebuild run rather than accepting an older correctly configured tree.
- Raw `gradlew assembleRelease` remains possible on an existing generated tree, but it is not the supported verified release path. Do not use it when the goal is a provenance-verified release build.
- Release signing is fail-closed with three explicit modes (`lodnarbSigningMode` = `official` | `community` | `development`; `build-release.ps1 -Signing`), implemented in `plugins/lodnarb-signing.gradle`. No default, no fallback between modes; disjoint `LODNARB_OFFICIAL_*` / `LODNARB_COMMUNITY_*` properties. Official requires the PostCog key whose certificate equals the public pin `apps/mobile/signing/release-cert.sha256`; community requires the developer's own `LODNARB_COMMUNITY_CERT_SHA256` and refuses the official certificate; development is the announced debug key. The keystore is verified before packaging and the APK's signer after (`plugins/release-signing.js`); build provenance records the mode. Never generate, read, copy or print the owner's signing credentials. See `docs/RELEASING.md`.

Do not shell out to git at runtime for build identity.

Release builds run **R8** (Expo SDK 58 default) and native modules build with **CMake 3.31.6**,
both declared through `expo-build-properties` in `app.json`. A native SDK whose JNI resolves
Java classes by name needs a keep rule there; see `docs/expo-sdk58-migration.md`.

Feature/native build configuration is generated at prebuild time. Do not assume setting an
environment variable immediately before Gradle retroactively changes an already-generated
Android tree.

When authoritative native/config-plugin sources change, generated Android may need to be
regenerated before a meaningful build. Do not run a clean prebuild merely because TypeScript
changed.

Use the repository's current build/profile scripts and build-provenance docs rather than
reconstructing the process from this file.

## 15. Storage changes use migrations

SQLite database: `lodnarb.db`.

- Schema changes go through a numbered migration in `lib/storage/database.ts`.
- Do not edit the baseline table definition as a substitute for a migration.
- Runtime evidence belongs in evidence tables rather than being silently overwritten by a
  mutable model row when the fact is historical.
- Router-model inventory is separate from ordinary chat-model inventory because its artifact,
  runtime, slot/update and rollback semantics differ.

Use real-SQLite tests for persistence behavior where mocks would hide migration/SQL lifecycle
bugs.

Conversation-row lifecycle: a conversation row exists only while it carries durable state. A zero-message row with a valid thread override is a meaningful restorable draft; a zero-message row with no override should not exist. Clearing the last durable override deletes such an empty draft rather than creating/retaining an empty conversation. The first message must materialize the row and message as one persistence operation (saveFirstMessage) so concurrent routing changes cannot orphan the send.

## 16. Memory

Current memory is durable SQLite state with background extraction and broad prompt injection.
The user can view/edit/delete memories.

Known limitation: broad injection and imperfect extraction can over-steer small models.
Memory v2 work belongs in the roadmap; do not opportunistically implement it during unrelated
tasks.

## 17. Model management

- Explicit unload releases runtime state without deleting files.
- A failed/unconfirmed unload is a runtime fault, not success.
- Do not activate/delete through a runtime fault as though nothing were loaded.
- Downloads are verified before promotion where upstream digests exist, and verification
  fails closed: a published digest that cannot be confirmed quarantines the file.
- Qualcomm bundles have no published digest; local baselines must be labelled honestly.
- When memory is short, the embedding context goes first. On screen LODNARB then only warns by
  default and keeps the chat model; unloading there is the user's choice. In the background it
  finishes a running answer, then unloads: at once when memory is short, otherwise after a time the
  user can change. The model stays selected. See `docs/LOW-MEMORY.md`.
- The NPU engine's native guard may end the engine at any time, before the whole phone stops
  answering. See `docs/COMPUTE-MODES.md`.

## 18. Languages

English and Italian are current supported product languages. User-facing prompt/confirmation
behavior must work in both.

Several historical/system docs are written in Italian. When editing an existing document,
match that document's language unless the task explicitly calls for translation.

The router's canonical protocol/tool surface being English does **not** remove bilingual UI
or user-language behavior.

## 19. General constraints

- **Offline/local-first.** Every feature must work without internet; the only outbound
  request a default build makes is downloading a model the user picked. The local MCP server
  is loopback-bound, token-gated and off by default.
- **All limits are soft.** Everything possible can be chosen at the user's own risk, with a warning.
  Only what cannot work is grey, with the reason. This does not loosen download checks, Android
  permissions, the protection of keys and private data, or the action guards in §5 and §6. See
  `docs/LIMITS.md`.
- **Minimal native code.** Keep ordinary orchestration/business logic in TypeScript.
- **Backend-specific facts stay backend-specific.**
- **Never invent measurements or attestations.**
- **Model output is not authority.**
- **Do not build unrelated roadmap items as side effects.**
- **Do not duplicate an existing subsystem specification here.** Link to it.

## 20. Frontier providers are destinations, never authority

`lib/frontier/` is the one typed catalog of frontier providers/models/transports. Shipped
records are immutable typed source; user choices are a validated patch overlay (tri-state,
`inherit` = absent key) plus user-created records, merged only by `lib/frontier/resolver.ts`.
Routing/executor code asks the resolver; it never reads `frontier_*` rows or merges records.

- Unknown facts stay unknown; only physically observed behavior is `device_verified`.
- Catalog eligibility is policy, not operational availability; stale plan data never blocks.
- Capability metadata (e.g. `tool_calling`) grants nothing: proposals still go through the
  Action Registry, grounding/admission, permission and confirmation. Intent actions come from a
  closed per-kind table; device-action URI schemes are refused.
- No secret is ever a catalog field (`secretRef` must be `null` until a secure store exists).
- The catalog holds no per-thread state.

Explicit provider handoff ("Ask ChatGPT …") is a deterministic layer, not a tool: it is never
model- or router-callable, every intent is package-pinned from catalog data, the effective
`requireConfirmation` policy decides confirmation, and a lock-sensitive request is held by LODNARB
rather than dispatched while the keyguard shows (`isKeyguardLocked()`); nothing launches from the
background, and no provider package needs to be query-visible.
A conversation explicitly routed to a ChatGPT-plan model (thread routing v2) streams text
through the Responses API with `store:false`, and sends no tools and no local context; see
`docs/chatgpt-plan-oauth.md` §10. Automatic frontier escalation and BYOK/API calls are PLANNED. See
`docs/frontier-provider-catalog.md` and `docs/frontier-provider-handoff.md`.

---

# Repository map

```text
apps/mobile/
  app/                  screens / Expo Router
  components/           UI
  lib/
    orchestrator/       request pipeline, prompt, parse/dispatch coordination
    llm/                engine, backends, fallback, ownership, metadata, sampling
    models/             chat model registry/catalog/download/integrity/capability
    router-model/       pure router artifact/manifest compatibility contract
    router-lifecycle/   router install/verify/activate/rollback
    router-eval/        on-device router evaluation harness
    router/             router request/proposal/grounding path
    frontier/           frontier provider/model catalog, user overrides, resolver
    frontier-handoff/   explicit provider command parser, handoff executor, pending state
    chatgpt-plan/       Sign in with ChatGPT: profiles, OIDC/PKCE, credentials, model discovery, Responses chat lane
    guards/             action-admission rules
    scheduling/         deterministic scheduling + authority/grounding
    time/               world time / IANA
    tools/              tool registry
    documents/          local RAG
    mcp/                local MCP logic
    diagnostics/        reports
    build/              embedded build provenance
    storage/            SQLite + migrations
    store/              application state
    assist/             ACTION_ASSIST surface
    native/             TS wrappers around Android modules
    dev/                historical/frozen benchmark helpers
  native/android/       authoritative Kotlin native modules
  android/              generated Expo/Gradle Android tree
docs/                   design, specs, backlog, roadmap, subsystem contracts
scripts/                build/benchmark tooling
```

There is no active Mac Hub implementation. The Mac Hub and iOS port are parked.

---

# Read the right document before changing a subsystem

| Work area | Read first |
|---|---|
| Development goals, order, branch names | `DEVELOPMENT_INDEX.md` |
| Current scope / planned work | `docs/ROADMAP.md`, `docs/BUGS.md` |
| Execution planning, fallback, stickiness, engine ownership | `docs/model-execution-planner.md` |
| Qualcomm / GenieX / QAIRT | `docs/NPU-BACKEND.md` |
| Processor per model (CPU/GPU/NPU, splits) | `docs/COMPUTE-MODES.md` |
| Thinking/reasoning capability | `docs/thinking-capability.md` |
| Output channels / tool loops | `docs/structured-output.md` |
| Router backend behavior | `docs/router-backends.md` |
| Router temporal semantics | `docs/router-temporal-rules.md` |
| Router model manifests/compatibility | `docs/router-model-contract.md` |
| Router eval | `docs/router-evaluation.md` |
| Frontier provider/model catalog | `docs/frontier-provider-catalog.md` |
| Explicit provider handoff | `docs/frontier-provider-handoff.md` |
| ChatGPT plan OAuth / account profiles | `docs/chatgpt-plan-oauth.md` |
| Lock-screen assistant / lock policy | `docs/lockscreen-policy.md` |
| Offline bug reports | `docs/bug-reports.md` |
| Sampling of chats | `docs/chat-sampling.md` |
| System architecture / ADR history | `docs/ARCHITECTURE.md` |
| Technical schemas/interfaces | `docs/SPEC.md` |
| Product intent | `docs/PRD.md` |
| Original phase history | `docs/GAMEPLAN.md`, `docs/FASE0-RESULTS.md` |
| Limits, what may be refused | `docs/LIMITS.md` |
| Compute modes, NPU memory | `docs/COMPUTE-MODES.md` |
| Low memory, unloading | `docs/LOW-MEMORY.md` |
| Release/signing | `docs/RELEASING.md` |
| Repository framing/build basics | `README.md` |

`docs/GAMEPLAN.md` and `docs/FASE0-RESULTS.md` are historical. Later ADRs and current subsystem
docs may supersede old statements.

---

# Planned directions worth retaining

These are directions, not implemented facts:

- customizable pre-model rules/scripts and post-model processing;
- richer per-chat profile/tool policy;
- editable persona/system-prompt layers separated from internal tool/safety rules;
- memory v2 with stronger admission, relevance retrieval and provenance;
- normalized capability/resource presentation across models/backends.

Check `docs/ROADMAP.md` for current status before implementing any of them.

---

# Historical context that still constrains current work

Only two historical lessons belong in this always-on file:

1. **KV-prefix stability matters materially.** Historical device measurements showed that
   changing prompt-prefix bytes causes expensive re-prefill. That is why prompt stability is
   an invariant.
2. **Deterministic scheduling precedes the model.** This remains a core architectural
   decision even though the rest of LODNARB has grown substantially.

Everything else historical belongs in the ADRs, GAMEPLAN, FASE0 results, git history or
BUGS—not in every Claude Code context.
