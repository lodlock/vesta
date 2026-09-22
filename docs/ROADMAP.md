# Vesta — Feature Roadmap

_Last updated: 2026-09-22_

## Chat message interaction

### Long-press message menu
Planned reusable action menu for both user and assistant messages.

Initial actions:
- **Copy**
- Message details
- Retry / regenerate assistant response
- Branch from here
- Edit and resend user message
- Delete message / delete from here

Later possibilities:
- Copy with generation metadata
- Save/remove memory
- Share/export message

**Priority note:** Copy matters because chat text cannot currently be selected/highlighted.

## Context-aware composer

Replace the arbitrary 1000-character message limit with a model-aware budget.

Planned behavior:
- much higher practical text limit
- live character count
- estimated token count
- model-specific usable context budget
- reserve space for system/static context and response
- warning as the user approaches the limit
- block Send only when the newest message itself cannot fit
- never silently truncate the current user message

For very large input, offer document import rather than stuffing everything into the prompt.

## Time handling

### Demand-driven current-time tool use
**Partly shipped** — the `[Time context: ...]` line is now conditional on the message
actually containing a time, a date or a duration, so an ordinary turn carries no clock.
What remains below is the rest of the target architecture.

Preferred architecture:
- retain deterministic scheduling/time parsers
- use `get_time` only when current time is actually needed
- keep time/date out of unrelated prompts
- optionally provide a structured turn timestamp only to subsystems that truly require it

Regression tests:
- `What time is it?` → time tool / correct answer
- `This is a new message.` → no time/date discussion

## Memory system v2

### Better memory admission gate
Before category classification, decide whether the content is durable, user-specific, actually about the user, and useful for future personalization.

Strong positive examples:
- `My favorite test animal is the capybara.`
- `I use X every morning.`
- `My son's name is X.`
- `I prefer X over Y.`

Strong negative examples:
- ordinary questions
- quoted text
- pasted documents
- assistant corrections without user facts
- one-off conversational topics

### Tags instead of deep category hierarchy
Keep stable top-level categories:
- preference
- fact
- routine
- contact_note
- topic_interest

Add flexible tags such as food, gaming, family, technology, project:vesta, travel, etc.

### User-authored / pinned memory semantics
When the user manually edits or creates a memory:
- mark it as user-authored / user-edited
- optionally pin it
- protect it from automatic decay
- preserve provenance
- clearly distinguish it from inferred memory

### Manual memory creation
Allow the user to add a memory directly from the Memory screen.

### Retrieval-based memory injection
Replace broad top-N injection with relevance-based selection.

Possible pipeline:
1. always include pinned/core user-authored memories
2. keyword/entity/category/tag filtering
3. local embedding similarity
4. optional prior-thread/episodic retrieval
5. rerank/dedupe/diversify
6. inject within a token budget

Nomic Embed is a candidate local embedding model.

### Show what memory was actually injected
For debugging/transparency, expose which memories were eligible, retrieved, and injected into a turn. This could live in generation details instead of normal chat.

## Conversation history / long context

### Rolling conversation summarization
Before old history must be dropped:
- summarize older sections
- retain recent literal turns
- preserve a compact episodic representation

Hard truncation remains the final safety mechanism.

### Exact prior-message retrieval
Questions such as `What did I say in turn one?` or `What was the second sentence of my first message?` should query stored conversation messages directly rather than relying on active model context.

### Conversation context-state diagnostics
Possible states:
- Full
- Summarized
- Truncated

Detailed fields could include trimmed this turn, previously trimmed, number of omitted turns, summary tokens, and literal-history tokens.

## Documents / local RAG

For text larger than the active model context:
- local file/text import
- chunking
- local embeddings
- retrieval
- only relevant chunks inserted into the model context

This should support large documents, logs, code, articles, and notes without requiring huge-context models.

## Thinking / reasoning models

### Capability metadata
Show whether a model supports reasoning/thinking in Manage Models.

Examples:
- `Reasoning`
- `Non-thinking`
- unknown/untested when metadata is unavailable

Prefer capability metadata over hard-coded name matching.

### Consistent reasoning UI across backends
Normalize CPU and NPU reasoning output into the same persisted structure:
- Thinking block
- Final answer
- raw/debug representation available in generation details when needed

## Generation failure UX

### Preserve partial output on failure
If generation errors after streaming tokens:
- keep partial reasoning/answer
- mark response as failed/incomplete
- retain available metrics
- show error code/message in details
- allow retry

## Diagnostics

### Routing metadata for deterministic / model-skipped turns
A turn answered without a model currently persists no provenance at all, because the
per-message generation metadata is copied from a run record that never existed. A
deterministic answer should still be able to explain itself.

Record and expose, per turn:
- **route** — which layer handled it (abandonment, scheduling parser, world time, model,
  and later a user-defined routing rule)
- **rule / handler** — the specific rule or parser branch that matched
- **model invoked: yes / no** — stated explicitly, never inferred from the presence of
  other metrics
- **tool / action** — what was dispatched, with its parameters' provenance (parsed from
  the user's words vs. model-produced)
- **result** — success/failure and the dispatcher's own outcome

This must stay a sibling of message content, like generation metadata: it is never
concatenated into the prompt.

### More precise session-reset reason
Replace ambiguous diagnostics like `Session reused: no (first turn after load)` with exact reasons such as:
- first turn after load
- conversation changed
- reset after generation error
- explicit unload/reload
- context-overflow rebuild
- cancellation reset

### Current vs historical diagnostics
Continue the clearer structure:
- CURRENT MODEL / RUNTIME
- LAST FOREGROUND TURN
- LAST BACKGROUND EXTRACTION
- backend-specific native details

### Build provenance / APK traceability — IMPLEMENTED
Every installable/test Android build should be traceable back to the APK and source state that produced it.

Shipped: a **Build** section at the top of Diagnostics, outside every gate on that
screen, showing **versionName**, **versionCode**, the **short commit SHA**, **dirty
yes/no**, and the **build timestamp**; the same five fields lead the copied summary and
the shared full report, with the full SHA alongside. The values are stamped into the
APK's embedded app config at build time by `apps/mobile/plugins/with-build-provenance.js`
and read back by `apps/mobile/lib/build/provenance.ts`. No git runs on the device, no
field is ever fabricated — anything the build could not determine reads *not recorded*,
and an unknown working-tree state is a third answer rather than a quiet "no".

Versioning, as it stands: the two numbers have two owners, on purpose.
`versionName` lives in `apps/mobile/app.json` (`expo.version`) and still moves **by hand**,
at meaningful checkpoints only. **`versionCode` is automatic** — `app.json` carries no
`android.versionCode` at all. It comes from two files:

- `apps/mobile/version.properties.seed` — **tracked**, `VERSION_CODE=1000`, the
  repository's floor. Read on every resolution, written by nothing, moved by hand and
  rarely.
- `apps/mobile/version.properties` — **gitignored**, this machine's live counter,
  rewritten by every artifact-producing build.

The rule is one expression: **the next build number is `max(local, seed) + 1`.** A fresh
clone has no local counter, so it is created from the seed and the first build is
seed + 1 — automatic, with a line in the build log (`Vesta build counter missing;
initialized from repository seed 1000.`) and nothing to set up. A counter that has fallen
*below* the seed is raised to it before the next number is issued, because continuing
under a committed floor is how a second machine produces an APK that Android refuses to
install over one already on the device — a lower `versionCode` is a downgrade, Play Store
or not.

`apps/mobile/plugins/build-number.js` owns that; the block that
`plugins/with-build-number.js` appends to the generated `android/app/build.gradle` calls
it **at Gradle configuration time, once per invocation**, and assigns the result to
`android.defaultConfig.versionCode`. Configuration finishes before any task runs, so the
counter is already final when expo-constants' `createExpoConfig` task asks the config
plugin for it — the APK's manifest, the embedded `app.config` asset and the Diagnostics
**Build** card carry one number read twice. Reading the config (`expo prebuild`,
`npx expo config --json`, Metro) never advances it.

Only artifact-producing invocations consume a number: an invocation whose requested tasks
are all known read-only (`help`, `tasks`, `properties`, `dependencies`, `clean`, AGP's
reporting tasks, an IDE sync with no task, any `--dry-run`) consumes none; everything
else does, including anything unrecognised. That default direction is deliberate — a
spare gap costs nothing, a missed increment means two APKs on one number.

Gaps are expected and harmless (1001 → 1004 → 1005 → 1009 is normal). Reuse is what the
design refuses: a missing seed, a malformed seed, a malformed local counter, an unwritable
or unverifiable counter all fail the build rather than fall back to a number an installed
APK may already carry, and a malformed local counter is never silently reset from the
seed. Only the seed is tracked, because a file rewritten by every build would otherwise
report a dirty tree on every build after the first and `Dirty: no` would stop meaning
anything.

Still open / accepted limitations:
- **Cross-machine uniqueness is bounded, not guaranteed.** Two clones that each build
  without committing both issue seed + 1, seed + 2, … for different APKs. The seed stops a
  clone starting *below* the committed floor — so a new machine cannot produce an APK that
  refuses to install over an older one — but does not make numbers globally unique. The
  lever is raising the seed at a checkpoint. Accepted for a single-developer repository.
- **Gradle's configuration cache would break the increment** and is not enabled here. A
  cache hit skips script evaluation, so the counter would not advance and two APKs could
  share a number. Enabling it needs this revisited first.
- **Branch name is not stamped.** The SHA identifies the source; the branch it was on
  does not survive.
- **Dev-client builds** read the config from the Metro dev server rather than from an
  embedded asset, so "Built" there is when that server loaded the config, not when an
  APK was produced. Release/installable builds are unaffected.

## Model management

### Generic Unload button in Settings
A simple top-level **Unload** action near Manage Models:
- releases loaded runtime resources
- does not delete model files
- disabled/hidden if no model is loaded

### Resumable model downloads
For the CPU/original download path:
- resume partial downloads
- verify the completed file
- avoid restarting multi-GB transfers after interruption


## Fully customizable execution pipeline

Vesta's long-term architecture should make **every major stage around the model customizable on-device**, rather than treating the LLM as the only programmable component.

### Editable pre-model routing layer
Before invoking an LLM, allow user-defined/local routing rules and scripts to inspect the request and decide whether to:
- answer deterministically
- invoke a local/private app
- invoke Tasker
- call Home Assistant
- call an MCP server/tool
- launch an Android intent or deep link
- make an allowed HTTP/local-network call
- transform/augment the request
- route to a specific model
- skip the model entirely

This should build on Vesta's existing deterministic-parser / intercept-rule / tool architecture rather than replace it.

**Inspectable from where it fired:** once routing rules are user-editable, a long-press on
a turn that a rule handled should offer **View / Edit rule**, opening the rule that
produced that answer. A rule the user cannot find is a rule the user cannot correct — and
this is the same affordance as the long-press message menu above, not a second one.

The goal is to support flows such as:
`user request -> local routing rule -> Tasker/private app/MCP/Home Assistant -> result`
with **no LLM invocation when one is unnecessary**.

### Editable post-model layer
After model generation/tool selection, allow configurable local post-processing/routing such as:
- parse/validate structured output
- dispatch model-selected tools/actions
- transform or format the final response
- pass output to Tasker/private apps/MCP/Home Assistant
- run local scripts/validators
- suppress or replace model text when an action result should be the user-visible response

### Editable system prompt
The user-facing system/personality prompt should be editable on-device.

Planned structure:
- global base prompt
- per-chat override or addendum
- optional personality/character layer
- internal tool/safety/runtime instructions kept separate from user-editable persona text

Later extensions:
- character profiles
- Tavern-style card import
- branch/regenerate/edit workflows

### Per-chat customization
A conversation should eventually be able to carry its own:
- system/personality prompt
- routing/profile selection
- model preference
- tool availability/policy
- memory/retrieval behavior where appropriate

This makes the full path configurable:
`input -> pre-model routing -> optional model -> tool/action execution -> post-model processing -> output`

The design goal is **model-optional orchestration**: the LLM is one component in Vesta's local automation pipeline, not a mandatory hop for every request.



## Resource instrumentation & capacity

Vesta should expose enough device/runtime instrumentation to answer both:
**what resources are available?** and **what resources is Vesta currently consuming?**

Diagnostics should include, where Android/runtime APIs expose them reliably:
- total / available device RAM
- Vesta process memory, including native memory where obtainable
- loaded model identity and estimated/resident footprint
- free storage and installed-model sizes
- CPU utilization and configured inference threads
- active compute backend plus NPU/HTP availability
- thermal state / throttling state
- battery/power state when useful for inference diagnostics
- runtime/model loaded state
- confirmation that resources were actually released after Unload

Useful diagnostic snapshots:
- before model load
- after model load
- during/after generation
- after unload

Later uses:
- warn before loading a model that is unlikely to fit comfortably
- explain failed/slow loads with actual device headroom
- help choose between available models/backends
- detect resources that failed to release

## Model roles & routing

### Role-aware model selection
Support explicit model roles rather than assuming one model performs every AI task.

Potential roles:
- foreground conversation
- fast routing/classification
- background memory extraction
- embeddings
- vision
- summarization/compaction

Allow role assignments and fallback policy to evolve independently from the
pre-model routing scripts. A role may use the same model as another role; separate
models should never be required merely because roles exist.

### Broader capability metadata
Expose model capabilities in Manage Models / diagnostics rather than forcing users
to infer them from model names.

Useful capabilities include:
- reasoning/thinking
- vision
- context length
- backend/runtime compatibility
- supported compute units
- tool/structured-output suitability where known

Do not fabricate capabilities that have not been established.

## Conversation discovery

### Search past conversations
Provide user-facing search over prior chats, separately from automatic memory
retrieval.

Support:
- exact text / keyword search
- conversation/title filtering
- later semantic search using the local embedding model
- jumping directly to the matching historical message

This complements, rather than replaces, automatic episodic retrieval and exact
transcript lookup by tools.

## Memory management extensions

### Editable categories and tags
When the tag system exists, allow the user to inspect and edit tags on durable
memories. Consider allowing category correction as well rather than forcing the
extractor's original classification to remain permanent.

### Resilient provenance
Preserve enough denormalized source text/context that a memory's provenance remains
understandable even if the originating conversation is later deleted or unavailable.

## Model/runtime UX refinements

### Explicit reload/loading state
When settings require a runtime reload, show a clear transitional state rather than
only flashing from unloaded to loaded.

Examples:
- Reloading…
- Loading model…
- Releasing model…

The state should reflect actual runtime state and must not claim completion before
native teardown/load has completed.

### Broaden local model / bundle import
Local GGUF import already exists. Extend import UX through Android's storage picker/SAF
to additional compatible backend artifact types and bundles where the runtime permits it,
rather than requiring development-only or fixed filesystem paths.

## Message details refinements

The long-press **Message details** action should remain available even when inline
generation metadata visibility is Off.

For assistant generations, details should expose the persisted per-turn provenance
that exists, such as:
- model
- backend/runtime/compute
- timestamp
- token counts
- TTFT / generation timing when supported
- stop reason
- context/history-trim state
- KV/session-reuse information when reliable
- failure/cancellation state

Do not infer missing metrics or display unsupported values as zero.

## Oversized-paste handoff

When pasted text exceeds what the current model can reasonably accept, offer a
one-step path to treat that content as a local document/source instead of simply
rejecting it.

The original text should remain intact; Vesta can then chunk/index it locally and
answer against retrieved sections.


## Vision / image input

Future local-only capability-driven path:
- image picker / SAF
- detect model `supportsVision`
- VLM-specific pipeline
- do not infer vision support solely from catalog type

## Web/search

Future offline-first web layer:
- disabled by default
- explicit provider abstraction
- constrained `web_search` / `web_fetch`
- self-hosted SearXNG option
- hosted provider option
- no history upload by default
- explicit confirmation policy where appropriate
