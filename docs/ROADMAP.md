# Vesta — Feature Roadmap

_Last updated: 2026-10-03_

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

### Selectable message text — PLANNED
Requested again after the build 1206 testing (2026-12-02); still not implemented.

Both user prompts and assistant responses should allow:
- partial text selection with the platform's selection handles, so part of a message can be
  copied;
- whole-message copy (the long-press menu's **Copy**, above).

The Markdown renderer draws assistant text in nested `Text` runs, so selection has to work across
them rather than per run.

### Developer/debug training capture

When developer/debug features are enabled, the long-press message menu can offer:

- **Add to training set**

This should add a local candidate record for later review/export — never immediately train on it.

Capture, where applicable:
- user's original text
- preceding conversational context needed to understand it
- deterministic/router decision
- selected tool and arguments
- model/router output
- tool result
- final assistant response
- model/backend/build provenance
- whether the user marked the behavior as correct or problematic
- optional user-edited expected route/output
- optional notes/tags

Examples:
- "should have routed to CHAT"
- "should have selected set_reminder"
- "missing reminder text should have triggered clarification"
- "Tasker action was correct but argument extraction was wrong"

Training candidates remain local and editable until explicitly exported/approved.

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

### Relative-time scheduling — PLANNED (G14)
Requested 2026-12-07 after "Set a medicine alarm for 20 minutes from now" asked for a time
(BUGS #127). Investigate and then support relative targets ("in 20 minutes", "20 minutes from
now", "in an hour and a half", "tra 20 minuti") across **alarms, timers, reminders and calendar
events**, in English and Italian.

- **Computed locally, no inference.** The deterministic parser resolves the target. A relative
  request is a deterministic hit, and no chat model loads.
- **Alarm ≠ timer.** "An alarm in 20 minutes" is a clock-time alarm at now + 20 min, which
  shows in the clock app's alarm list. "A timer for 20 minutes" is a countdown. Neither may silently become
  the other. A request that names neither family is not given one by the parser (authority
  rules in CLAUDE.md §5 still apply).
- **Anchor = the original request's timestamp.** The target is fixed when the request is
  parsed. It is **not** recalculated after confirmation, Open chat transfer, a clarification
  round or a retry. If time has passed, the proposal keeps its absolute target and says so:
  - a target that elapses before confirmation is refused or re-asked, never shifted silently;
  - the confirmation shows the absolute time ("17:37 today"), not only "in 20 minutes".
- **Edge cases to design and test:**
  - midnight rollover (a target on the next day must say so);
  - device timezone change between request and confirmation or dispatch;
  - DST gaps and overlaps (relative = elapsed time, so the wall-clock result follows the
    zone rules; see BUGS #27 for nonexistent local times);
  - a reminder offset versus a reminder at a clock time.
- **Android's actual limits.** These must be stated without overstating what Android can do:
  - `ACTION_SET_ALARM` sets an hour and minute only: it arms the next occurrence of that time
    and has no date or second;
  - a relative alarm more than 24 h ahead cannot be expressed as an alarm;
  - `ACTION_SET_TIMER` has a maximum length;
  - reminders are LODNARB-scheduled notifications (exact-alarm permission applies).
  Where Android cannot do what was asked, refuse or explain. Never confirm something else.
- **The caveat is shown only when it is true** (BUGS #128, #26b): the next-occurrence warning is
  computed by one shared check against the anchor, and wording follows #123's state vocabulary.
- **Confirmation is kept** when *Confirm actions* is enabled (owner, 2026-12-07).
- Presentation of the resulting time follows "Regional formatting preferences" below.
- **Division of labour with the router (reconciled 2026-12-07 with the G12 "Clarification
  handling setting").**
  - The deterministic parser covers only a **bounded, common grammar** of relative forms
    ("in N <unit>", "N <unit> from now", "tra/fra N <unità>", the existing duration idioms) as
    a fast path. Do not grow it into a broad natural-language relative-expression grammar.
  - Long-tail phrasings ("a bit after twenty minutes", "once the half hour's up") are the
    router's job under *Consult selected router first*. Under *Ask directly*, or with no router
    ready, they get the parser's clarification, as today.
  - Whoever interprets the phrase, **the host owns the arithmetic**: the anchor (the request
    timestamp), the absolute target, rollover/timezone/DST handling, Android-limit checks and
    the caveat. These live in one shared host function, used by the parser path and the
    router path alike.

### Regional formatting preferences — PLANNED (G27)
This supersedes and expands "Configurable 12-hour / 24-hour / system time format" (requested
2026-12-02, build 1207 acceptance, deferred; not implemented). Owner direction 2026-12-07: one
centralized regional-formatting architecture rather than a single time-format switch.

- **Defaults come from Android:** the system locale, the 12/24-hour clock setting
  (`DateFormat.is24HourFormat`), the region, and the per-app language where it applies. Each
  preference has an individual user override, and "system" is a real value, not a copy taken at
  install.
- **Preferences planned:**
  - time: system / 12-hour / 24-hour;
  - date format (order, separators, short and long forms, first day of week);
  - preferred currency for display;
  - decimal separator, digit grouping and number formatting;
  - measurement units (metric / imperial / per-quantity, e.g. temperature, distance);
  - spoken forms consistent with written forms (TTS reads 17:37 as the user's clock style
    would show it).
- **One shared formatting module.** It is used by deterministic responses, confirmation cards,
  the assistant overlay, TTS, chat, notifications and widgets. No surface formats a time, date,
  number, currency or unit on its own.
- **Canonical values stay canonical.** Internal and tool values keep their fixed forms:
  `HH:MM`, ISO 8601, minor-unit amounts with an ISO 4217 code, SI quantities. Formatting is
  presentation only. Parsing user input stays independent of the display preference: "5.37 p.m."
  and "17:37" are both understood whatever the setting is.
- **No silent currency conversion.** A displayed amount keeps its own currency. Converting
  between currencies would need rates, which means network access and a stated source and date,
  and is out of scope unless the user asks for it explicitly.
- **Prompt/KV invariant unchanged.** The `[Time context: …]` rendering is not a user preference
  (CLAUDE.md §7). Whether model-visible text ever follows regional preferences is a separate
  decision that must respect prefix stability.
- **EN and IT.** Locale data comes from the platform, not hand-written tables, wherever the
  platform provides it.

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

### Router diagnostics in the full diagnostic export — PLANNED
Recorded 2026-12-02 during the SDK 58 router acceptance, and retained after build 1206 (the
FunctionGemma timeouts there again had no in-app evidence). It is not implemented; do not build it
as a side effect of other work.

**Motivation.** The FunctionGemma timeouts (`docs/BUGS.md` #82) could only be explained from a
separately captured native log. Vesta's own export (`lib/diagnostics/report.ts`, `deliver.ts`)
records nothing about the router.

**What the export should eventually cover:**
- **Engines and paths:** both engines (Needle and FunctionGemma), on both the developer Router
  Spike and production routing.
- **Identity:** the selected engine versus the engine that actually ran; model identity and
  artifact integrity (digest, verification outcome).
- **Process:** `:router` lifecycle, PID, service instance identity and binding state.
- **Model lifecycle:** load, initialisation, `prepareSession` and unload, each with its outcome.
- **Per request:** a correlated request ID, native execution time, queue wait and total
  duration.
- **Generation:** limits, token counts and stop reasons, only where the engine reports them.
  Absent stays absent, never `0`.
- **Failure and recovery:** timeouts, cancellation, late completions (a native result arriving
  after its client timeout) and how the router recovered.
- **Guards:** validation failures and suppressed actions, with the refusing rule.

**Constraints:**
- **Bounded storage:** a fixed-size ring or record cap, with the oldest records evicted
  first and the eviction counted.
- **Privacy-first by default:** metadata only. Raw prompts, tool arguments and model outputs are
  recorded only after an explicit user opt-in. The opt-in is visible in the export, and the
  data is still subject to `redactSecrets`.
- **Survives process death:** the evidence must still be available to the main app after
  `:router` is killed or crashes. A record the router held only in its own memory does not count.
- **Facts only:** each record says which process observed it (main app or `:router`). Inferred
  causes are labelled as inferences.

### Collapsible diagnostic sections — PLANNED
Requested 2026-12-02 (build 1207 acceptance). New diagnostic sections should be collapsible and
collapsed by default, so the Diagnostics screen stays scannable as sections are added. This is a
presentation change: the full export keeps every section's content.

The per-generation output limit missing from the full export is a defect, not a roadmap item:
`docs/BUGS.md` #88.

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

Extended (build-provenance-hardening, 2026-10-25) with **generated-feature
provenance**: a SHA does not determine native capability, because the feature flags
are prebuild inputs. The feature plugins stamp what they applied into the generated
`android/gradle.properties`; the APK carries `features` (NPU / Router /
Scheduling-only: on, off, or not recorded); `scripts/build-release.ps1 -Profile full`
is the supported release build and verifies tree and APK. `docs/BUGS.md` #81.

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

### Tracked, portable build-environment scripts — PLANNED (G05, recorded 2026-12-17)

The project-level shared build environment (`<project root>/.build-env/`, local and
excluded from Git) currently holds the only copies of its environment initialization
(`env.ps1`/`env.sh`), native dependency installer (`native/needle/install-needle.ps1`) and
release wrapper (`release-official.ps1`). Requirement: keep sanitized, portable versions of
these three in the repository's tracked `scripts/` directory, with no machine paths, no branch,
version or profile defaults and no signing material. They take the project root, environment
root and checkout as inputs, verify the repository identity and resolved paths, and keep the
boundary checks (registered checkouts only, no junction/symlink paths). The generated local
environment, its caches, credentials and any machine-specific configuration stay excluded
from Git. Not implemented; scheduled with G05.

### Local diagnostic event log — PLANNED (G24)
Requested 2026-12-06 after the build-1212 assistant incident (BUGS #110–#115), in which no
record of the interaction existed.

- **One shared foundation** for every subsystem, not one log per subsystem:
  - correlated invocation/turn/action ids, timestamps, durations and truthful outcomes;
  - persisted with bounded retention (rows and age).
- **Defaults:**
  - **operational metadata**: on by default during the current development stage, with a
    user-visible switch to turn it off;
  - **interaction content** (transcripts, prompts, private parameters): a separate explicit
    opt-in with expiry.
- **Never recorded:** credentials or tokens.
- **Controls:** disable, clear, a reproduction recording, and an explicit export.
- **Off means off:** turning logging off changes nothing else in the app.
- Design and milestones:
  `docs/investigations/2026-12-06-assistant-reliability-diagnostics-privacy.md` §3–§4.

## Privacy

### No automatic external reporting — STANDING REQUIREMENT (G25)
Owner requirement, 2026-12-06.

- No diagnostic information, error or crash report ever leaves the device automatically, to
  the developer or anyone else. That covers:
  - every privacy profile and every future onboarding preset;
  - nothing queued for "when connectivity returns".
- Enabling local logging is not consent to transmission.
- Ordinary network operations the user explicitly authorizes (downloading a chosen model, a
  ChatGPT-plan or future cloud-model turn) are a separate category and never a reporting
  channel.
- "Zero telemetry" may be claimed only after the dependency audit and network tests in the
  investigation report §5 pass. The Firebase/datatransport stack in the current APK
  (BUGS #116) must be resolved first.
- **Strictly local notifications (D-P1, resolved 2026-12-06).** There is never a mechanism for
  the developer or any service to push notifications to users:
  - no push tokens and no Firebase, Expo or other push delivery;
  - no developer announcements and no silent pushes;
  - no notification payloads sent to external providers.

  User-authorized integrations (for example remote MCP) may return information. LODNARB
  evaluates it under the profile and permission policies, then builds and delivers the
  notification locally. This holds in every profile and preset. Removal of the existing stack:
  G25-M1 (`docs/investigations/2026-12-06-d-p1-local-notifications.md`).

### Optional local privacy reviewer — PLANNED (G28, recorded 2026-12-07)
An optional, on-device review layer for **proposed actions** and **external data disclosures**
(a message body sent to a contact, text handed to a frontier provider, a calendar entry shared
through an intent, data returned to an MCP client, a user-initiated bug report). Its purpose is
to catch disclosures the user may not have meant to make before they leave LODNARB's control.

- **Supplementary only.** Mandatory host-side enforcement (permissions, profile policy,
  grounding/admission, confirmation, lock-screen policy, "no automatic external reporting")
  stays authoritative and unchanged. The reviewer can add a warning, a hold or a refusal. It can
  never grant, widen or skip anything.
- **Off is safe.** Disabling the reviewer, or its failure, timeout or absent model, must never
  bypass a mandatory safeguard. Those run first and independently. A reviewer failure is
  reported as "not reviewed", not as "passed".
- **Local only.** Review runs on device. It never sends the reviewed content anywhere to be
  reviewed.
- **Design questions to settle before any implementation:**
  - false positives (warning fatigue, blocked legitimate actions) and false negatives;
  - what a failure or timeout does (fail open to the mandatory path with a visible "not
    reviewed" label, versus hold);
  - latency on the action path and whether review can overlap confirmation;
  - local compute: deterministic rules (PII shapes, secrets via `redactSecrets`) versus a small
    classifier versus the chat model, and the engine-ownership cost (CLAUDE.md §9);
  - per-profile defaults (G11) and how review decisions are recorded (G24-M4, shapes not
    content).
- **Diagnostic dumps from the owner.** During development the owner will keep supplying
  diagnostic dumps voluntarily to help find privacy leaks (e.g. BUGS #126). This does not relax
  any privacy requirement. It does not authorize automatic transmission (G25), and it is not a
  substitute for the audits in G24-M4 and G25-M1.

### User-initiated bug reporting — PLANNED (G25-M2)
One "Report a problem" flow:
- the destination is shown before anything is composed, and it says whether the report will be
  publicly visible;
- diagnostic attachments are optional;
- a full preview with redaction and manual removal;
- an explicit Submit;
- no background queue or retry.

### Distribution-aware update discovery — PLANNED (G19-M1; cross-reference G25)
Owner requirement, 2026-12-06. Planning only; not to be implemented now.

- **Distribution channel is its own build input**, independent of the signing mode
  (`official` / `community` / `development`) and of the feature profile (`full`, `default`,
  `npu-scheduling-only`). Proposed values: `github` (APKs from GitHub Releases), `sideload`
  (no update discovery at all), and one value per store (for example `play`, `fdroid`) when a
  store distribution exists. Recorded in build provenance like the other inputs; a build
  without it is `not-recorded`, which disables discovery (fail closed).
- **GitHub/APK distributions** may optionally check the public GitHub Releases of the
  official repository for a newer **compatible** version.
  - **Opt-in, off by default.** Nothing is checked until the user turns it on. Turning it on
    is not consent to anything else.
  - **Configurable check frequency** (for example daily, weekly, manual only), plus a
    user-initiated "Check now".
  - The check is an anonymous read of the public release list: no account, no device
    identifier, no installation ID, no usage or diagnostic data, no cookies; the request
    carries nothing a release feed does not need. It is labelled as a user-authorized network
    operation (ROADMAP "No automatic external reporting"), never a reporting channel.
  - Shows the installed and the available version (MAJOR.MINOR.PATCH.BUILD), and the release
    notes.
  - **Acquisition is explicitly user-initiated**: the user opens the release page or starts
    the download themselves. No automatic APK download and no silent installation.
- **Store distributions** delegate update management to their store. No GitHub check exists
  in those builds (not merely disabled).
- **Notifications are local.** An "update available" notification, if the user enables one,
  is built and delivered locally by LODNARB from the result of its own check (D-P1, G25). No
  remote push, no device registration, no telemetry, no automatic diagnostic reporting.
- **Compatibility guards** decide whether a release is offered at all, before anything is
  shown:
  - **signing compatibility:** only a release signed with the certificate this install was
    signed with (official → the public pin; community → that developer's own certificate),
    because Android refuses an update from a different signer;
  - **application identity:** the same application ID (`com.postcog.lodnarb`);
  - **feature-profile compatibility:** a release built with the same feature profile, unless
    the release notes declare a supported transition;
  - **downgrade protection:** only a strictly higher versionCode; never an older or equal one.
  A release that fails a guard is not offered, and Diagnostics says why.

### Onboarding configuration presets — PLANNED (G26)
At first run, the user may pick **Privacy First**, **Balanced/Hybrid** or **Functionality
First**.

- A preset only **initializes** settings that stay individually customizable. It is not a
  restrictive mode.
- No preset is permission to transmit private information, and none can enable automatic
  external reporting.
- Per-profile privacy and isolation (G11) are preserved.
- Not to be implemented before G11, G24 and G25 settle.

## Assistant surface

### Mostly transparent assistant background — PLANNED
Requested 2026-12-02 (build 1206 testing); not implemented.

- The assistant card should sit over a mostly transparent background, so the app the user
  invoked it from stays visible behind it.
- Full Vesta navigation should appear only on an explicit **Open chat**.

Constraints that already exist and must hold:
- the overlay's invocation ownership;
- Done/Back/Home ending the turn;
- the rule that a dismissal never reveals whatever chat was open before
  (`lib/store/assist-store.ts`, `docs/integration-sdk58-assistant-overlay.md`).

This is likely an Activity theme/window change plus the root layout's "leaving" background, not
a JS-only change.

### Result display duration: Never, Indefinite and custom seconds — PLANNED
Requested 2026-12-02 (build 1207 acceptance). Today the assistant's auto-dismiss settings
(including `assist_long_answer_dismiss_seconds`) offer fixed second presets. Add:
- **Never show / dismiss immediately:** the card closes as soon as the turn completes.
- **Indefinite:** the card stays until the user dismisses it manually.
- **Custom seconds:** a validated number.

"Immediately after completion" and "until manually dismissed" are two different behaviors and
must not share one value (for example 0). A turn that needs confirmation is never auto-dismissed
past its confirmation, whatever the setting.

## Home-screen widget

### Compact chat-bar widget, optional expanded thread shortcuts — PLANNED
Requested 2026-12-02 (build 1207 acceptance).

- Default: a compact **single-row** widget, a chat bar with a microphone.
- Consider an expanded **two-row** size that adds shortcuts to favorite or frequently used
  threads. A shortcut opens that thread. It never switches the thread's model or profile
  silently (thread routing rules apply).
- The current links (`vesta://chat?voice_text=…&req=…`, `?focus=true`) and per-request delivery
  (`docs/BUGS.md` #84) stay the transport.

### Configurable widget voice behavior — PLANNED
Requested 2026-12-02 (build 1207 acceptance). Today widget voice input only pre-fills the
composer and never sends it.

- A setting chooses between **composer prefill** (default; privacy-first) and **direct assistant
  execution**.
- Direct execution must work when Vesta is **not** the Android default assistant, so it cannot
  depend on `ACTION_ASSIST`.
- Direct execution goes through the same orchestrator, guards, permission and **confirmation**
  as any other turn. A consequential action still asks. Lock-screen policy still applies.
- Quick Chat (`docs/BUGS.md` #85) is a related, separate decision.

## LODNARB rebrand — IMPLEMENTED (source), physical acceptance outstanding

Prioritized by the owner on 2026-12-02 as the first major development goal: the earlier the new
identity is established, the fewer components need renaming later. Goal **G01** in
`DEVELOPMENT_INDEX.md`, which holds the full dependency inventory and the owner decisions
(above all the new application ID).

**Status (2026-12-02):** source migration committed on `rebrand-lodnarb` (`.worktrees/ln`).
Owner decisions: application ID and Kotlin namespace `com.postcog.lodnarb`, publisher PostCog
(`postcog.com`), `lodnarb://` only, slug `lodnarb`, versionName 0.4.0, default assistant name
LODNARB (separate from the platform identity), comprehensive internal rename, fresh separate
install beside Vesta with no migration, a new permanent owner-held release key (fail-closed
signing), artwork retained for now. The first LODNARB APK is 1210 (1208 and 1209 were
consumed without output, BUGS #97); physical acceptance (`DEVELOPMENT_INDEX.md` G01) is
outstanding and the next build number is 1211; the GitHub rename is an owner action.

**Build 1210 first physical round (2026-12-05):** not yet accepted. Branding corrections
(transparent emblem in the empty state, About text, generic composer placeholder, splash
continuation during init) are in source; see BUGS "Physical testing of build 1210". The
empty-state tagline is drawn from the owner's approved catalog of 59 backronyms (supplied
2026-12-06) through a persisted shuffle bag (`lib/backronyms.ts`). English is the default
assistant language (#102) and the community/security contacts name lodlock (#95).

Requirements:
- LODNARB becomes the product and project identity wherever a user, the OS, a client or a
  build tool sees it: application ID (subject to owner decision), native package namespaces,
  deep links, widget, assistant registration, notification channels, build infrastructure,
  GitHub repository identity.
- Git history and fork ancestry are preserved: no history rewrite, no detaching from the
  upstream fork, the `upstream` remote stays.
- Upstream attribution is preserved: LODNARB is stated to be a fork of
  [Vesta](https://github.com/RisorseArtificiali/vesta) by Rinaldo Festa, and the upstream
  copyright notice stays in `LICENSE`.
- Isolated from feature development and architectural change. Historical documents keep the
  name Vesta.

## User-customizable visual theming — PLANNED

Requested by the owner 2026-12-02. Goal **G21** in `DEVELOPMENT_INDEX.md` (milestones,
decisions, acceptance). A future goal: it must not delay the LODNARB rebrand. Not started; today
there is one static light palette (`apps/mobile/lib/theme.ts`).

Every application-owned visual element should eventually use configurable theme properties:
- basic theme presets;
- advanced individual color and opacity overrides;
- chat, assistant overlay, navigation, controls, diagnostics and widget theming;
- theme import/export, duplication, reset and live previews;
- optional per-profile themes;
- advisory (never blocking) contrast and readability warnings;
- documentation of Android-controlled surfaces that cannot be fully customized (system bars,
  splash, launcher icon, notifications, system dialogs, lock screen, widget/RemoteViews limits).

Until G21 starts, new UI work should take colors from the central theme module rather than
adding hardcoded colors, where practical.

### Theme-aware navigation icons — PLANNED (visual refinement, recorded 2026-12-17)

The bottom bar and headers use text glyphs (⌂ ✦ + ≡ ⚙), which Android fonts may draw differently or
as emoji. Wanted: one consistent icon set that takes its color from the theme tokens. Review the
options (bundled vector drawables, an SVG renderer, an icon font, an existing Expo package) for
size, licensing and offline use **before** adding any dependency.

### Placeholder text contrast — PLANNED (G21, recorded 2026-12-17)

Input placeholder text (`text.placeholder`, `#A7B4B8`) is 1.86:1 on the page background. Target at
least 4.5:1 for normal-sized informative text, through the theme token.

### Customizable Home dashboard — PLANNED (recorded 2026-12-17)

As modules become available, workspace-first Home becomes a dashboard where installed capabilities
can be pinned and reordered. Keep the existing chat model and backend indicators, use theme tokens
throughout, and keep it ready for dark mode.

## Optional modules — PLANNED (direction accepted by the owner 2026-12-17)

Planning for UI modernization Phase 3 and later. Nothing here is implemented. Review and phase plan:
`docs/reports/2026-12-17-ui-modernization-phase1.md` §6 and §10.

**Core requirement: maximum user customization.** Users can import unconventional, experimental and
unverified third-party modules.

- Official catalogs help discovery. They are **not** an installation allowlist, and a structurally
  compatible module never needs central approval or publisher certification.
- Sources to support: user-selected repositories, custom URLs, local packages, hand-written
  manifests, community modules and the user's own modifications.
- Where technically possible, users can edit, export, fork and reimport manifests.
- A **provenance warning** (unverified, unknown publisher, no hash) informs the user and can be
  accepted. A **technical incompatibility** (invalid schema, unsupported host version, missing
  runtime) cannot be accepted away. The UI must never present one as the other.
- Schema validation, Android execution boundaries and permission enforcement apply to every module,
  whatever its source.
- The user controls activation, permissions, provider choice and router access. A module cannot
  grant itself any of them.

**Tasks.**

- The host owns the definitions of standard core tasks, plus validation and admission.
- Modules may also supply **namespaced extension tasks**, so a new kind of capability does not
  require rebuilding LODNARB. They need typed inputs and outputs and are validated before
  registration.
- An extension task cannot redefine a core task, change `MVP_TOOLS`, invalidate router artifacts,
  grant itself permissions or acquire router access. It may be manual-only until compatible
  execution and routing exist.

**Also accepted:** shared task contracts; provider-specific controls; host-generated backend
choices; separate schema, module and host versions; typed outputs and artifacts; provider–model
links stated once; explicit permission requests; localization; bounded declarative visibility;
size, nesting and path limits; derived provider readiness; host-owned trust; user-controlled routing
policy with three states (automatic, explicit request, manual only).

**Models.** Official curated downloads use pinned revisions and verified hashes. Users can still
import their own models or name a custom repository, with provenance and compatibility shown and
unknown facts left unknown.

**Forks and permission review (owner recommendations for planning).**

- A user-created fork gets its own independent identity and keeps its upstream provenance and
  version.
- A change to execution providers, endpoints, executable content or requested permission scopes
  triggers the appropriate permission review.
- Unchanged permissions are not invalidated by presentation-only edits.

**Undecided:** the first-party module namespace. It need not match the Android application ID.

## MCP: bidirectional (server and client)

Requirement recorded 2026-12-02. Goal **G10** in `DEVELOPMENT_INDEX.md` stages it into
security, server and client milestones and lists the open owner decisions. Not implemented
beyond the inherited server, which **remains disabled**.

The app supports MCP in two independent roles:
1. **Server:** it exposes explicitly authorized capabilities to external MCP clients.
2. **Client:** it consumes tools from external MCP servers through its existing orchestration
   and routing architecture.

Requirements common to both roles:
- Each role is configured independently, and both are **disabled by default**.
- External MCP server availability and tool permissions integrate with user profiles, privacy
  policies, offline operation, provider routing and the system prompt's tool catalog, which is
  generated from the configuration. That catalog must respect prompt/KV stability (CLAUDE.md
  §7): it changes when the configuration changes, never per turn or with reachability.
- External tools never gain authority from being offered: every client tool call goes through
  output classification, validation, grounding/admission, permission and confirmation, with
  provenance. External tool output is untrusted data.
- Offline: an unreachable server's tools are unavailable, and nothing blocks on it.
- Credentials (inbound tokens and outbound client credentials) live in Keystore-backed secure
  storage and pass through `redactSecrets` on every diagnostic, export and log path.
- User-friendly configuration with guided setup examples for supported cloud and local
  clients (server role) and servers (client role), none presented as the only one.
- **External MCP tools are never automatically exposed to inbound MCP clients.** Any such
  bridging requires a separate, explicit permission and its own approved goal.

### MCP server redesign — APPROVED, PLANNED
Approved by the owner 2026-12-02. Do not implement the whole redesign as a side effect of other
work.

**Today:**
- fixed port 8420;
- per-client bearer tokens stored in SQLite and shown in full on the MCP screen;
- loopback by default, with an opt-in LAN bind over plain HTTP;
- a pairing dialog that prints a Claude Code command.

The USB instruction was corrected from `adb reverse` to `adb forward` (`docs/BUGS.md` #86); the
rest is unchanged. End-to-end connectivity from a desktop client has not been tested. The
corrected instruction does **not** complete this redesign, and it is not evidence of working
connectivity. MCP connectivity remains an outstanding physical test (owner, 2026-12-02).

**Requirements:**
- **Port:** user-configurable, with an availability check before the server binds. A port in use
  is reported, never silently replaced.
- **Tokens:** persistent, per client and individually revocable.
- **Token controls:** clear revocation and rotation. Rotation issues a new token and invalidates
  the old one atomically.
- **Credential storage:** tokens in secure storage (Android Keystore-backed) rather than plain
  SQLite. Redacted from every diagnostic, export and log through the shared `redactSecrets`
  boundary.
- **Connection information:** client-neutral (URL, transport, header name). Optional setup
  examples for several MCP clients, none of them presented as the only one.
- **USB example:** `adb forward tcp:<port> tcp:<port>` (computer → phone).
- **Network access:** loopback only by default. Network access needs an explicit opt-in that
  states plainly that the transport is unencrypted HTTP.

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

### Deterministic calculator (lock-screen eligible)
Straightforward arithmetic ("what's 5 times 10 minus 3") is answered today by the selected
model (build 1099: Qwen, on the lock screen, redacted by default). A small deterministic
calculator in the pre-model layer would answer it with no model load, and — being Vesta's own
computation over the user's words — could be classified `allow_locked` for the lock-screen
surface. Scope: plain numeric expressions only; anything ambiguous falls through to the model
unchanged. PLANNED.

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
- model preference — **IMPLEMENTED (2026-10-19)** as the thread routing override: a
  durable per-conversation exact model/backend/compute target, set from the chat's
  model picker or the fallback confirmation (`docs/model-execution-planner.md` →
  *Thread routing override*)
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

### Shared thermal monitoring and workload coordination — PLANNED (approved 2026-12-17)

Future functionality, not current work. Thresholds, interfaces, implementation details and the
development phase are **undecided**.

**Motivation.** The owner reports that YuE2 generation on the OnePlus 15 reaches SEVERE thermal
status during its first generation, then slows or pauses until the device cools. Reported, not
measured by this project.

**Monitoring**
- One shared host service covers CPU, GPU, NPU and optional-module work.
- Measured **battery temperature** and Android's **thermal severity** are different facts and are
  shown separately. A component temperature that is not available is never invented.
- Prefer public Android APIs and event-driven, lifecycle-aware updates. No unnecessary polling, root
  access or cloud dependency.

**Optional surfaces**
- A Quick Settings tile with the available battery temperature and thermal severity.
- An ongoing notification with thermal information and workload state, in Celsius or Fahrenheit.

**Coordination**
- Heavy work can be throttled, paused, cooled and resumed, only at safe execution checkpoints.
- Hysteresis and a cooldown prevent rapid pause/resume switching.
- Android's thermal safety limits always take precedence.
- A provider keeps its own thermal protection, including YuE2's existing overheating handling, and
  that protection must work when the provider runs without LODNARB.

**Optional local telemetry, per job:** peak temperature, peak severity, time throttled, time
cooling, resume count and workload duration. Values that were not observed stay absent.

Related, to review for reuse: "Resource instrumentation & capacity" above,
`lib/llm/engine-owner.ts` (turn-scoped engine ownership), and the experimental
`ResourceCoordinator` on `integration/geode-capabilities`.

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

### Advanced GGUF Runtime Tuning — PLANNED

Support per-model, per-execution-lane advanced settings for llama/GGUF
backends, gated by what the selected runtime/backend actually supports.
Every setting defaults to **Auto**; overrides belong to a model +
backend/compute execution profile. The same GGUF may have distinct HTP,
GPU and CPU settings. QAIRT is separate and may expose few or none of them.

Planned controls:

- Seed: Auto, random or fixed.
- Context size override, eval/prompt batch size and micro-batch size.
- mmap and Flash Attention: Auto/On/Off.
- KV cache accelerator/offload placement where supported.
- K-cache quantization and V-cache quantization independently.
- RoPE/context scaling and unified KV cache where applicable.
- Future estimated RAM/accelerator-memory impact.

Expose only supported controls, while keeping unsupported saved values visibly
preserved and unapplied; never silently reinterpret them. Experimental supported
overrides should warn rather than unnecessarily block. Provide reset-to-Auto
for individual settings and the execution profile. Tuning must not mutate model
artifacts. Future fallback profiles should ultimately reference a model +
execution profile, rather than merely a model.

**Implement only after all three prerequisites are complete:**

1. The fallback profile UI is physically validated.
2. Fallback execution semantics are defined.
3. Per-model compute capability evidence is made durable.

Architecture details: [Advanced GGUF Runtime Tuning design](model-execution-planner.md#advanced-gguf-runtime-tuning-planned-future-work).
This entry plans future work; no runtime tuning controls or execution wiring
are implemented by it.

### Explicit reload/loading state
When settings require a runtime reload, show a clear transitional state rather than
only flashing from unloaded to loaded.

Examples:
- Reloading…
- Loading model…
- Releasing model…

The state should reflect actual runtime state and must not claim completion before
native teardown/load has completed.

### GenieX llama.cpp lane for ordinary users — PLANNED (G22, recorded 2026-12-05)

Build 1210's fresh install offered only llama.cpp CPU for a downloaded Qwen3 4B Instruct
2507 GGUF (BUGS #103). The APK carries every GenieX path (llama.cpp CPU, OpenCL GPU,
Hexagon HTP v73–v81, hybrid, QAIRT), but a GGUF reaches the `geniex_llama_cpp` lane only
through the Diagnostics developer import of an `adb`-pushed, Q4_0-named file. Requirements:

- A fresh user can discover, download or import a GGUF compatible with GenieX llama.cpp,
  without `adb` or the Diagnostics screen.
- For a compatible artifact the user can choose ordinary llama.cpp or GenieX llama.cpp, and
  within GenieX the CPU, GPU (OpenCL), HTP and hybrid compute units, with the per-model
  selector that exists today (`components/GenieXComputeSelector.tsx`).
- Compatibility is established from the artifact, not its name: read `general.file_type`
  from the GGUF metadata (today `pickSpikeGguf` trusts the filename tag); HTP needs a quant
  the Hexagon backend has kernels for (Q4_0, Q4_1, Q8_0, IQ4_NL, MXFP4).
- A structurally compatible lane is offered as experimental before any successful run on
  this device; it becomes confirmed only from its own successful generation (existing
  evidence rules). Nothing is labelled as accelerated without that evidence.
- No silent substitution between lanes or providers; the default stays the user's choice.
- The goal is to present the fastest practical compatible local options to new users.
- The built-in catalog (BUGS #104: four Q4_K_M GGUFs on llama.rn CPU, one SM8850 QAIRT
  bundle) declares per entry which lanes its artifact can use. It carries a Hexagon-supported
  quant where HTP is offered, and lets the user pick the lane at download time or change it
  later on the installed row.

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


## Specialized local routing model

### Fine-tuned tool/router model
Investigate a very small model trained specifically for Vesta's action-routing domain rather
than general conversation.

Target responsibilities:
- classify deterministic/actionable vs conversational requests
- select Vesta built-in tools
- route to Tasker tasks/actions
- route to Home Assistant
- route to MCP servers
- route to private/local apps and Android intents
- extract tool parameters
- identify missing required parameters
- support conversation-scoped slot filling / clarification
- recognize cancellation/correction
- return CHAT / ESCALATE when the request belongs with the larger conversational model

The model is trained off-device but optimized to understand and operate an Android device.

Preferred runtime architecture:

    deterministic high-confidence rules
                ↓
    tiny always-resident specialized router
                ↓
        action/tool OR CHAT
                         ↓
              larger chat model on demand

Goals:
- avoid loading a multi-billion-parameter model for simple device actions
- reduce tool-routing latency and memory use
- improve structured-output reliability
- reduce false tool calls caused by giant general-purpose system prompts
- allow the larger chat model to focus on conversation/reasoning rather than routing

Evaluate Needle or similar specialized small-model architectures as a feasibility spike.

Training/evaluation corpus should include:
- normal Android actions
- Tasker
- Home Assistant
- MCP
- Vesta tools
- missing slots
- multi-turn clarifications
- corrections
- cancellations
- speech-to-text errors
- typos
- ambiguous requests
- adversarial near-matches
- explicit CHAT/no-action examples

Safety/quality priority:
False-positive actions are more costly than unnecessary CHAT escalation. Tune/evaluate accordingly.


### Needle router service — FEASIBILITY SPIKE, CLOSED

Status: **the spike is closed. Needle is still not adopted and routes nothing.**
The process-lifecycle question it existed to answer is answered on device, and
the spike is not being expanded further. Production work continues under
*Router model artifact, training and release contract* below, against
`docs/router-model-contract.md`.

`docs/experiments/needle-router-service-spike.md` holds the detail. In short, the
spike answers one narrow question ahead of anything above: can Vesta host Needle
in a separate Android process, call it repeatedly, and kill and restart that
process safely?

That question comes first because of a hard constraint in the runtime rather
than a preference. Needle's C API has `needle_load` and `needle_init` but **no
unload, free or destroy** — weights bind to the process for its lifetime. So
"always-resident tiny router" cannot mean "resident in Vesta's main process
alongside a multi-GB chat model"; the process boundary has to be the unload
primitive. Cactus's own Python package reaches the same answer and runs tuned
weights in a subprocess.

Built so far, all behind `VESTA_ENABLE_ROUTER=1` and off in a default build:
a `:router` service process, an AIDL/Binder client, a JNI bridge with serialized
access, a four-tool test schema, and a developer screen with process/memory/
timing diagnostics and kill-restart controls.

**Not** built, and explicitly out of scope for the spike: any production routing,
real action dispatch, Tasker, Home Assistant, MCP, fine-tuning, or training
capture.

**Device validation ran on 2026-09-22, and the process question is answered:
yes.** Separate process, model load and init, 25 sequential calls, overlapping
calls serialized, kill and restart, crash-while-bound recovery, and coexistence
with Vesta's existing NPU chat path all passed on hardware. Killing the process
released its memory and Vesta was unaffected, so **process death works as the
unload boundary** — runtime evidence now, not an argument from the missing
`needle_unload`. Peak router RAM measured ~131.1 MB.

The routing-quality questions came back worse, and they are the ones that gate
adoption:

- `Set a timer for 20 minutes.` → `duration_seconds: 20`, not 1200. The
  reasoning text said "20 minutes", so the unit was understood and not
  converted.
- Under-specified prompts produced fabricated required arguments — an invented
  duration, an invented room, an invented `07:00` alarm time — all at
  **confidence 1.00**, and the engine's own gate withheld only two of the three.
- The engine reaches back into earlier turns to fill a slot the current prompt
  left empty, unless reset between decisions.

Three consequences for the work above, recorded now so they are not rediscovered:

1. **Deterministic validation must be authoritative over any router's output,
   and model confidence is not a safety gate.** A required argument with no
   evidence in the user's words cannot become an action whatever score comes
   with it. Vesta already applies this rule to temporal values
   (`lib/scheduling/grounding.ts`); a router makes it general.
2. **Vesta owns conversation and pending-action state, not the router.** An
   independent routing decision must not inherit arbitrary stale router history;
   Vesta supplies explicitly whatever state the router may use, and resets it
   between independent decisions.
3. **Unit and format normalization belongs in the deterministic layer**, and
   the unit failure belongs in the training/evaluation corpus above — not in a
   per-tool fix-up around the model.

Still open: leak behaviour over a long run, behaviour under real memory
pressure with a chat model loaded, kill/rebind cold-start cost, and how much of
the fabrication is the 121M base model rather than the four-tool toy schema.
Detail in `docs/experiments/needle-router-service-spike.md`.


### Selectable router backend — DONE, and routing real messages

Status: **the lane is wired and executes. Needle 3 is hosted; FunctionGemma is
declared, offerable and honestly unavailable until an Android runtime for it
exists.** `docs/router-backends.md` is the contract.

Tool routing is a **backend registry** (`apps/mobile/lib/router/`), on the same
principle as the inference lanes in `lib/llm/backends/`: lanes that are not
interchangeable, a persisted user choice of which is selected, and one normalized
result the rest of Vesta consumes.

- `RouterBackendId` is `needle3` | `functiongemma`; the choice lives in the `config`
  table under `preferred_router`, read when a request is routed rather than cached.
- The control is Settings → *Tool routing (developer)*, behind
  `VESTA_ENABLE_ROUTER=1`. **Neither backend is labelled best or recommended** —
  they have not been benchmarked against each other, and a test asserts it.
- A backend returns a `RouterProposal` and never a decision. Vesta's grounding
  screen is shared and identical for every backend, and `RouterDecision` is the one
  canonical result — `act` / `ask` / `chat` / `unavailable` / `error`. No type
  carries a confidence score.
- **Tool schema v2 grounding** (`lib/router/grounding.ts`): an evidence rule for
  every required argument of every tool Vesta dispatches, with the required lists
  READ from `lib/tools/tool-registry.ts` so the table cannot drift from the surface.
  Temporal slots reuse `hasTemporalEvidence`, the same predicate the dispatch guard
  and the prompt's time-context gate use. `get_calendar_events` and `get_time` have
  no required arguments, so grounding can refuse nothing there and classification is
  the only defence — stated, not buried.
- **One orchestrator call site**, in `processMessage`, after the deterministic
  layers and before the model-loaded check, so a routed action works with no chat
  model loaded at all. An admitted call goes through the **existing shared
  dispatcher** with `model` provenance, so the temporal guard runs on it again
  independently. No second dispatcher, no per-backend execution path, and a test
  asserts exactly one production importer of `lib/router`.
- **Escalation is the default and the fail-closed direction.** Everything except a
  dispatchable `act` hands the turn to the model route unchanged — including a
  grounding refusal, per the project's own asymmetry: a false executable action
  costs the user something real, an unnecessary escalation costs a little latency.
  The lane can only ever save a model call.
- **Router protocol v3**: every engine-running call over AIDL names its engine, an
  engine the host does not run is refused with `ERR_ENGINE_UNSUPPORTED` and nothing
  is loaded, and `status()` reports `hostedEngines` without binding. No fallback
  between engines. And every completion carries the turn's frozen
  `{ referenceTime, timeZone }`, captured once from the turn's own instant, so no
  host and no engine reads a clock; a malformed context is refused with
  `ERR_INVALID_REQUEST` and nothing runs.
- **Vesta owns scheduling semantics, and owns them by refusing.** The context makes an
  absolute `set_reminder.datetime` producible for a relative date; it does not make the
  router's reading authoritative. `lib/router/temporal.ts` re-derives every temporal
  argument from the user's own words at that instant with `lib/scheduling/parse.ts` —
  the same code the deterministic path uses — and a disagreement, a two-way ambiguity
  or a value Vesta cannot read refuses the call and escalates. It never silently
  substitutes its own value. The authoritative rules are
  `docs/router-temporal-rules.md`.
- Vesta parses no second engine's native output and does not ask for it: a
  normalizing host returns a `decision` block in Vesta's own `{tool, parameters}`
  terms, read by one backend-neutral reader, and keeps raw output and parse status
  in its own debug record. Needle's `raw` parsing is a documented compatibility
  exception and stays in its adapter.
- Verified by compiling, with `VESTA_ENABLE_ROUTER=1`: AIDL v2 and all router
  Kotlin compile, `assembleDebug` produces an APK carrying
  `libvesta_needle_jni.so`, and a default build still removes every router source
  and compiles. Runtime behaviour still needs the device procedure.

Still to build, and none of it blocks Needle: the resumable download that feeds
the install path, bundled-baseline packaging, per-turn route metadata for a
model-skipped turn, and ungating the Settings control once a model ships with the
app. Detail in `docs/router-backends.md` §6. The install path itself — verify,
activate, roll back — is now `lib/router-lifecycle/`, below.


### Router model artifact, training and release contract

Status: **contract and Vesta-side scaffolding exist; nothing is wired.**

`docs/router-model-contract.md` is the contract. It defines the ownership
boundary (the router proposes, Vesta decides), the repository split, the
artifact formats, the manifest schema, the versioning scheme, the offline-first
update policy, rollback, the evaluation metrics and the promotion rules.

Already in this repository, as types, validators and tests with no caller:
`apps/mobile/lib/router-model/` (manifest parsing, compatibility screening,
update selection, activation/rollback state machine) and
`docs/router-model/` (the seed for the separate router repository: eval and
training corpora, tool schema v1, worked manifest and update-index examples).

The work below is what turns that into a feature. Nothing here is started.

#### Create the `vesta-router` repository — DONE
`lodlock/vesta-router`, Apache-2.0. Owns training data, eval data, tool schemas,
training config, fine-tune and export scripts, adapters, build metadata, `.cact`
artifacts, eval reports, release manifests and the update index.
`docs/router-model/` here is now a pointer plus the contract's worked examples,
and a Vesta test asserts `docs/` holds no `.jsonl` at all. Weights never enter
either repository's git history; the manifest, which is small and is the thing
that must be auditable, is committed on both sides.

#### Tool schema v2 — DONE
Derived from `apps/mobile/lib/tools/tool-registry.ts`: the eleven tools the app
dispatches today, with the argument names and types the dispatcher expects. v1
(the spike's four toy tools) is frozen as historical material and nothing is
trained against it.

Worth knowing before quoting the spike: `set_timer` takes **`minutes`** in
production, so the spike's headline `duration_seconds: 20` failure is *correct*
against v2 and does not transfer. The unit risk moved to the conversions.
`chat` is an outcome and not a tool, so `general_chat` is deliberately absent —
otherwise every no-tool case would be scoreable two ways.

#### Router model training corpus — SEEDED
112 training cases and 64 eval cases against tool schema v2, English and Italian,
disjoint by id and by normalized utterance. Structured state, rendered at
training time — never pre-rendered into the example text.

Still to grow, across every category the corpus already names: positives, missing
slots, slot filling, corrections, cancellations, negations, no-tool, tool
mentions that are not requests, ambiguous phrasing, STT errors, typos,
adversarial near-matches, unit conversion, stale-context traps. It is a starter
set and will not train anything useful yet.

#### Training pipeline
Fine-tune, export a `.safetensors` adapter, build and quantize the deployable
`.cact`, and write the manifest from the build rather than by hand. No pickle
artifacts in either direction. Training config is revisioned
(`vesta-router/train/config/base.yaml`) and its revision is recorded in every
manifest it produces; every hyperparameter in it is currently a placeholder and
marked as one. **Nothing trains yet, and there is no script that pretends to.**

#### Evaluation harness and CI
Two tiers.

**The fast tier is built** (`python -m vesta_router validate`, plus 174 unit
tests, on the standard library alone): JSONL validation, id uniqueness,
train/eval disjointness by utterance as well as id, tool schema validation,
rendering determinism, manifest validation, the evaluator's own scoring and
report serialization against recorded envelopes, and a check that no weights
were committed. No GPU, no model build, no model download.

**The candidate tier is not wired up**: on a candidate tag it must build the
final `.cact` and **evaluate that artifact, not the adapter**, run the full
regression corpus, emit an eval report and apply the promotion gates. Promotion
to stable requires the deployable artifact to pass; the manifest enforces the
same thing from the device side. Nothing trains yet, so there is nothing for
that tier to build.

Metrics, with the safety-sensitive three treated asymmetrically: tool selection
accuracy, argument exact-match, false-positive action rate, missing-required-slot
execution rate, no-tool classification accuracy, unit normalization correctness,
malformed structured output count, stale-context misuse count, latency and peak
memory where measurable. Thresholds live in `vesta-router/eval/thresholds.json`.
A gate whose metric is absent from a report fails — a metric nobody measured is
not a metric that passed.

Per-release device benchmarking (latency and peak memory on hardware) is
desirable and is **not a gate for getting training started**. The spike's ~131 MB
is one reading from one device, so it is reported as absent rather than as a
per-release figure.

#### Baseline evaluation harness — DONE
`python -m vesta_router eval --model <artifact>.cact`. It loads the deployable
`.cact` through Needle's own native engine — the same C API the `:router`
service drives over JNI — renders every case through the corpus's state
renderer, **resets between every case**, and classifies the result into five
outcome classes rather than a pass/fail column. Raw engine behaviour and
post-guardrail executability are separate numbers throughout, so a fabricated
required value is still counted when a deterministic gate catches it.

State isolation is verified rather than assumed: a second pass in a fresh
engine process, the corpus reversed, every case run twice, separates a state
leak from engine nondeterminism.

The scoring is standard-library-only and unit-tested against recorded envelopes,
so pull-request CI validates the evaluator without downloading a model.
`vesta-router/eval/BASELINE.md` is the guide.

#### First baseline run — DONE (2026-09-23)
`baseline-needle3-c9d915eca282` — the **stock untrained** Needle 3 `.cact`
(35,335,380 bytes, sha-256 `c9d915ec…`) against tool schema v2, 64 eval cases,
on a host rather than a device.

The shape of it: tool selection **0.964**, no-tool classification **0.316**,
false-positive *executable action* rate **0.526**, missing-slot execution
**0.214**, stale-context misuse **5**, unit normalization **0.4**, malformed
output **0**, state leaks **0**. All three safety gates fail, which is the
expected shape for an untrained model and the reason to measure it first.

The useful finding is not the spike's invented `07:00`. It is subtler and harder
to guard: the base model fills a missing required slot with words scraped out of
the request itself — `send_sms {"contact": "Marco", "text": "a text"}` for
*"Send Marco a text."* — which is **grounded by construction**, so the
deterministic screen admits it. That is an argument for training, not for a
wider guard.

**Thresholds stay provisional in this change.** They can now be derived from a
measured distribution, but setting a gate from the run it is meant to judge is
how a threshold ends up describing what happened instead of what is required.

#### Bundled baseline router model
Ship a known-good baseline so core routing never needs a network. **Decided: the
APK carries the model**, at a cost of roughly its size (~34 MB). A fresh install
is then fully functional with no network and no separate provisioning step,
which is the cleanest expression of offline-first; later models are downloaded
manually when the user asks.

Packaging: a fetch script pulls the released `.cact` and its manifest into a
gitignored vendor directory, the Expo config plugin copies both into the APK's
assets, and first run extracts and verifies the artifact against the committed
digest — the pattern `scripts/needle/fetch-needle-android.py` and
`plugins/with-needle-router.js` already establish. Git LFS and a first-run
download were both considered and rejected; the reasons are in the contract.

The baseline can never be deleted and is the bottom of the rollback chain.

#### Router model storage and versioned on-device layout
`<files>/router/models/<version>/` with the artifact and its manifest, and
`<files>/router/downloads/` for partial transfers. The active model is a row in
SQLite, not a symlink, so activation is one write. **The spike's
`/sdcard/.../files/needle/needle3.cact` is a spike path** — unversioned,
app-external, and with nowhere for a rollback target to live — and does not
survive into production.

#### Settings → Router Model
Show the current version, bundled vs downloaded, compatibility status, hash
verification state, size, release notes and the previous known-good version.
Controls: Check for update, Download update, Activate, Roll back, Delete
downloaded candidate.

**Check for update is the only control that initiates a network request**, and
it fetches a small index — not a manifest, not weights. Nothing polls, nothing
checks at startup, nothing downloads on its own, and there is no setting that
makes any of those happen.

Updates come from GitHub Releases on `lodlock/vesta-router` initially. Every URL
is data read out of the index rather than a compiled-in host, and nothing in the
app calls the GitHub API — a release asset is an ordinary HTTPS GET — so moving
to a static bucket later changes what `index.json` contains and not the app.

#### End-user router model installation — REQUIREMENTS (G12, recorded 2026-12-05)

Recorded from the owner after the first physical test of LODNARB build 1210, where
provisioning both router models needed `adb` and hit an Android ownership trap (BUGS #99).
**Not implemented during G01.** These extend "Settings → Router Model" and "Install, verify,
activate, roll back" and belong to G12 P2 (`router-model-install`), on the private
`<files>/router/<engine>/models/<version>/` layout (`lib/router-lifecycle/paths.ts`):

- Easy in-app installation of **both** Needle and FunctionGemma models.
- Official recommended models are distributed through the independently maintained
  `vesta-router` repository, potentially as versioned release assets. That repository stays
  independent of the application repository.
- Evaluate optional prepackaged models, subject to size and redistribution licensing (the
  bundled-baseline decision above is the starting point, not a conclusion for FunctionGemma).
- Users can import their own compatible router artifacts through Android's file picker (SAF).
- Consider user-configurable model repositories or download URLs.
- Show each model's identity, version, source, size, compatibility, integrity and
  installation status.
- Download progress, cancellation, retry, updates and removal.
- Verify every artifact before it is admitted to the runtime (manifest, digest, contract and
  compatibility checks fail closed, as today's `prepare` path does).
- Integrate with the existing planned production router lifecycle and private storage; no
  second install system.
- No ADB, developer screen or manual filesystem manipulation for ordinary users.
- No automatic network download without the user's authorization.

#### Install, verify, activate, roll back — DONE
`apps/mobile/lib/router-lifecycle/`, driven through three ports
(`RouterArtifactStore`, `RouterSlotStore`, `RouterEngineLoader`) so that every
partial-failure path — a move that fails after a copy succeeds, an engine that
loads and refuses to initialize, a database write that throws — is tested with no
device.

A candidate is staged in `downloads/<version>.part`, verified against the
manifest's SHA-256, and only then moved into `models/<version>/`, so an unverified
byte is never written where a working model lives. The manifest, the engine match
and compatibility are all screened **before** a byte is copied. A device that
cannot hash at all is refused, not trusted.

Activation performs exactly **one** persisted write, and it happens after the
engine has proved it can run the artifact: plan, restart `:router`, load, init,
then `confirmActivation` or `rollbackAfterFailure` in one transaction. A crash
anywhere earlier leaves the previous slots exactly as they were. A failed
activation falls back automatically, offline, and reports the failure instead of
retrying; the failed artifact keeps its error rather than being deleted.

Slots are **per engine** — one active, one previous known-good and one candidate
each, in `router_models` (migration 9), with a partial unique index making two
active models for one engine impossible below the application. Needle and
FunctionGemma install and activate through the same code, at their own paths, and
an activation on one does not disturb the other.

Verification runs again before every activation. An artifact that changed on disk
is `quarantined` and kept — it is the only evidence of what happened — and one
whose digest could not be taken is `unverified`, which is a different fact and is
refused just as firmly.

Still to build here: the ranged, resumable transfer that produces the candidate
file, reusing the download machinery the GGUF and GenieX lanes already have
rather than growing a third one.

#### On-device A/B: Needle 3 vs FunctionGemma — HARNESS DONE, NOT RUN
`apps/mobile/lib/router-eval/`. One frozen corpus, either backend, one
backend-neutral report, run through the **production** routing path — the same
`routeRequest`, the same grounding screen, the same normalization — with the
backend pinned instead of read from the persisted preference.

It exists because the Python harness in `vesta-router` cannot evaluate
FunctionGemma at all: that harness loads a `.cact` through Needle's own C API on
a host, and FunctionGemma's runtime is an Android AAR inside `:router`. The two
answer different questions and both are worth having — the Python one measures an
artifact with no app in the way, which is what a promotion gate needs; this one
measures what Vesta would actually do, on the hardware it runs on.

The freeze is a corpus manifest with a SHA-256 and a case count per file. Two
runs are comparable only if their fingerprints match, so a case edited between
them makes the comparison impossible rather than subtly wrong.

**A fingerprint alone turned out not to be enough.** The `vesta-router` baseline
run found five cases where one Needle artifact, one prompt and one corpus
produced different outputs across a Windows host and a Linux one. A run therefore
carries a `provenance` block — harness and scorer version, the runtime in three
layers, the artifact digest, the prompt and decoding identity, and the machine —
and `compareRuns` reports how two environments differ field by field. It does not
attribute a divergence to one of them: the facts are recorded, the judgement is a
person's.

**Temporal arguments are compared as the device would execute them.** Two values
are one answer when the same integers reach the same Android intent, so `"6:30"`
and `"06:30"` agree and `"6pm"`, `"6:00"` and `"Thursday 18:00"` do not — the
last of those is not a value Vesta can dispatch at all. A router is given the
user's text and no reference date, so a relative expectation is written as a
`$temporal` partial naming the components the utterance fixed. Details in
`docs/router-evaluation.md` §3.

`totals.manifestMetrics` is exactly the type a release manifest's
`evaluation.metrics` takes, so a run fills one in without translation. Every rate
with an empty denominator is absent rather than 0 — on a false-positive row, 0 is
the number a passing model produces. `compareRuns` puts two runs side by side and
lists where they diverged; it computes no score, sorts nothing and names no
preference, and a test asserts the module has no vocabulary for one.

**Nothing has been measured yet.** `docs/router-evaluation.md` §8 lists the six
blockers, of which two matter most: `vesta-router` has no
`data/eval/corpus.manifest.json`, and there is no Vesta router model for either
engine — the existing baseline measured the *stock untrained* Needle 3, and
FunctionGemma has a runtime and no model at all.

#### Wiring the router into message routing
Not started, and gated on everything above. When it happens: the router runs
after the deterministic pre-model layer and before the chat model, Vesta
supplies explicitly whatever state the router may use, deterministic grounding
and normalization stay authoritative over its output, and model confidence is
never execution permission. The per-turn diagnostics work under *Routing
metadata for deterministic / model-skipped turns* covers recording which route
a turn took.

#### Clarification handling setting — PLANNED (G12, recorded 2026-12-07)
A user setting that decides what happens when the deterministic parser recognized a
request but could not resolve all of its parameters:

- **Ask directly**: today's behaviour. The parser's own clarification question is
  asked at once.
- **Consult selected router first**: before asking, the configured router
  interprets the **original request** together with the **list of unresolved
  parameters**. If its proposal fills them and passes every host check, the turn
  continues as though resolved. Otherwise, the parser's clarification is asked
  exactly as under *Ask directly*.

Requirements:
- **Deterministic fast paths stay first.** A fully resolved command never consults
  the router; the setting only affects the incomplete case.
- **Authority stays with the parser.** The router may only fill parameters of a
  request the parser already recognized as an affirmative request for that family
  (CLAUDE.md §5, BUGS #119/#120). It cannot create a request, change the family or
  add an action. Its values go through grounding, admission, confirmation and
  dispatch like any routed call (`source: "model"`).
- **Host-owned calculation.** The router returns a structured interpretation
  (for example a clock reading, or an offset with its unit). LODNARB validates it and
  computes any absolute time itself, from the original request's timestamp.
- **Safe fallback.** If the router is unavailable, not ready (`ERR_SESSION_NOT_READY`),
  incompatible, refuses, disagrees with the parser or returns ungrounded values, the
  turn falls back to the parser's clarification. There is no silent repair and no
  escalation to the chat model in place of asking. A router failure is recorded
  (G13/G24), never shown as an answer.
- **Pending clarification state** is unchanged: if the question is asked, the reply
  is read by the parser's own answer reader.
- **Policy/contract impact to assess before implementing:**
  - if this admits router values where the host previously only asked, assess
    whether that narrows a refusal (`ROUTER_ADMISSION_POLICY_VERSION`, CLAUDE.md §8);
  - a new "unresolved parameters" input, or a relative-offset value in the tool
    surface, changes the router inference contract and digests
    (`docs/router-model-contract.md`).
- **Prerequisite:** a production router session (G12 P2–P4). Until then the setting
  either does not exist or behaves as *Ask directly* and says so.
- The default value is an owner decision.

## Frontier provider routing

Vesta works *with* frontier AIs as optional, explicitly selected reasoning
destinations; it never impersonates them and their output is never device
authority. The catalog foundation (providers, models, transports, provenance,
immutable shipped base + user override layer, effective-config resolver,
advanced editor) is implemented — see `docs/frontier-provider-catalog.md`.

Explicit provider handoff is implemented (`docs/frontier-provider-handoff.md`):

- the "Ask ChatGPT …" / "Open ChatGPT Voice" deterministic parser;
- catalog-driven transport selection;
- package-pinned intents and a native launcher;
- confirmation policy;
- keyguard-held pending requests with freshness;
- diagnostics.

Explicit provider handoff, including the package-pinned ChatGPT Voice ACTION_VIEW to https://chatgpt.com/voice, was physically accepted through build 1101 and merged (a89683f (pre-rewrite 743478f), 11c59f3 (pre-rewrite f5d2d4b)).

PLANNED, each its own milestone:

- package-override UI for shipped transports; user-configurable freshness
  windows;
- local→frontier escalation consent, a separate gate from catalog policy;
- ChatGPT plan (Sign in with ChatGPT): Checkpoint A (sign-in, profiles,
  Keystore-backed credentials, refresh/revocation, account model discovery) is
  implemented and physically accepted on build 1102 (`docs/chatgpt-plan-oauth.md`);
  it consumes Work/Codex plan usage, stops at the limit, and never falls back to
  credits or BYOK/API. Checkpoint B (explicit per-thread plan model, Responses
  streaming text chat, remote Stop and metadata) is implemented and physically
  accepted on build 1103; it sends only the Vesta conversation history (no memory,
  RAG, profile, files or device state); tools/actions, memory and lock-screen plan
  chat are not part of it;
- API/BYOK execution (catalog `secretRef` is still `null`; the ChatGPT-plan
  secure store is profile-owned and may be reused);
- device-scope overrides, app discovery of installed handlers, downloadable
  catalog updates;
- any frontier escalation policy — never automatic by default.

Later UI/UX squash items (not blockers; ChatGPT-plan ones detailed in
`docs/chatgpt-plan-oauth.md` §9):

- Alarm label/time presentation.
- STT-aware provider-command repair suggestions.
- Speech-output, quiet-mode and stop-speaking controls.
- Open chat/TTS behavior preference.

Implemented on `provider-settings-debug-polish` (physically validated on build 1106), so not
listed above: Frontier providers root-card account state; "Selected account" wording and an
optional Reauthorize on a healthy ChatGPT profile; labelled custom-provider/model fields; a
shared keyboard-aware settings form; persisted message producer provenance (`Message.producer`,
migration 19) for deterministic, router and model turns. The router's artifact is not named in
that record because the router host does not report it — PLANNED if the host contract gains it.
