# Development index

> **Purpose:** the single list of development goals: what each one is, what it covers and
> excludes, what it depends on, where it stands, what accepts it, and the order to take them
> in. It is an **index**. Requirements live in `docs/ROADMAP.md`, defects in `docs/BUGS.md`,
> subsystem contracts in `docs/*.md`, and live state in the local, never-committed
> `.local/AGENT_HANDOFF.md`. When this file and
> one of those disagree, the source document wins and this index gets fixed.
>
> Rules for working against it: `AGENTS.md` → "Goal-scoped development".
>
> **History rewrite (2026-12-24, before first publication):** the commits after `d4d7cc5` were
> rewritten to remove local paths, the handoff file and AI lines, so they have new ids. Commit
> ids in the documents are the new ones. Every build up to 1222 was made before the rewrite
> and embeds the old id, written beside the new one as "pre-rewrite `…`"; `verify-apk
> --commit` examples keep the old id because that is what the APK carries.

**Baseline:** `integration-2026-10-25`. Its last code change is `d777de6` (SDK 58 + assistant
overlay, owner-accepted on build 1207 with qualifications, 2026-12-02). After the owner approved
this index, it was fast-forwarded (documentation only, D-I1) to the `integration-sdk58` commit
that adds G21. `integration-sdk58` points at the same commit and is the branch checked out in
`.worktrees/i58`. Next APK number: whatever the shared allocator issues (last issued **1219**: official LODNARB `0.4.1.1219` at `01a386a` (pre-rewrite `bcf30a1`) on `geniex-gguf-lane`, 2026-12-10, verified in place, not archived under the retention policy in `docs/RELEASING.md`; 1218 = official at `ecb6b2c` (pre-rewrite `c0bbcd9`), archived; before that, last issued **1217**, consumed with 1216 by agent non-APK Kotlin compiles on `geniex-gguf-lane`, 2026-12-08, allowed gaps, BUGS "Build numbers 1216 and 1217"; last APK **1215**: official LODNARB `0.4.1.1215` at `705a3ac` (pre-rewrite `85a9309`), 2026-12-08, archived in `recovery/lodnarb-1215-official/`; 1214 = official at `61393b4` (pre-rewrite `0d83fc2`), archived; before that, last issued **1213**, consumed without an APK by an agent's `:app:compileDebugKotlin` on 2026-12-07, an allowed gap, BUGS "Build number 1213"; 1212 = official LODNARB APK at `68fb50a` (pre-rewrite `0fec2e1`), 2026-12-06; 1211 was consumed without an APK by a test, an allowed gap, BUGS #106 fixed). 1208 and 1209 were allocated by `rebrand-lodnarb` runs on 2026-12-05 that left no APK; 1210 is the first official LODNARB APK (`rebrand-lodnarb` at `e3ccf9a` (pre-rewrite `caf92cb`)).

**Created:** 2026-12-02; **approved by the owner** 2026-12-02 together with the goal-scoped
workflow. G01 started the same day on `rebrand-lodnarb` (`.worktrees/ln`, from `0a31b6f`).

---

## How to read this file

- **Goal IDs (`G01`…) are stable.** A goal that is finished, split or abandoned keeps its ID,
  and its status says so. New goals take the next free number. The ID never encodes priority;
  the order is in "Recommended sequence".
- **Bug numbers are the BUGS numbers, unchanged.** `docs/BUGS.md` has three duplicated
  numbers. They are disambiguated here by a short label and never renumbered:
  - #26a: `ISO8601` format tag. #26b: routed alarm next-occurrence caveat.
  - #79a: reminder subject trailing particle. #79b: native log redactor `Authorization`.
  - #80a: native error text redaction. #80b: empty conversation on Return to default.
- **Roadmap references** use the `docs/ROADMAP.md` heading text.
- **Status vocabulary:** NOT STARTED, PARTIAL (some of it is shipped), IMPLEMENTED (code
  exists, acceptance outstanding), ACCEPTED, BLOCKED, PARKED.
- **Branch names** are proposals. A branch is created only when the owner approves the goal
  (or one of its milestones), from the then-current accepted integration baseline, in a
  worktree under `.worktrees/`.
- **Acceptance** is proportional: test what the goal changed plus the regressions it can
  plausibly cause. Outstanding work in *other* goals never blocks a goal's acceptance.

---

## Active goals

| ID | Goal | Status | Branch | Outstanding tests | Next action |
|---|---|---|---|---|---|
| G01 | LODNARB rebrand | IMPLEMENTED (source); **physical round 2 on APK 1212: mostly passed, not yet accepted** (#107–#109 and two refinements corrected in source, 2026-12-06) | `rebrand-lodnarb` (`.worktrees/ln`) | Owner review of the palette proposal; next official APK (first with the four-component version, e.g. `0.4.0.<n>`); round-3 check of the corrected items only | Round 2 on **1212** (`68fb50a` (pre-rewrite `0fec2e1`), archived in `recovery/lodnarb-1212-official/`) passed identity, branding, backronyms, About/language, assistant invocation/cancel, router Spike 25/25 ×2, app-created `geniex-spike/`, launcher/splash, widget launches, notifications, scheduling and deep links (details: BUGS "Physical acceptance of build 1212"). Corrected in source: Settings footer build number (#107, with the owner's MAJOR.MINOR.PATCH.BUILD version scheme), assistant settings status/action/instructions (#108), widget/Quick Chat placeholder (#109), startup backronym line; palette **proposed** in `docs/lodnarb-palette-proposal.md`, not applied. Untested: accelerated GenieX inference; the app's own creation of the router directories (existing ones are still shell-owned). Earlier APK 1210 (`e3ccf9a` (pre-rewrite `caf92cb`)) archived in `recovery/lodnarb-1210-official/`; 1208, 1209, 1211 and 1213 (agent Kotlin compile) are allowed gaps. Palette and theme decisions settled 2026-12-06 (theme T-1…T-4); the palette is applied by theme T1, not in round 3. Next: an authorized official build and round 3 (`docs/reports/2026-12-06-round3-physical-checklist.md` §A, with G23 and G24-M1) |
| G23–G26 | Assistant reliability, diagnostic event log, no automatic reporting, onboarding presets | Investigated 2026-12-06 (`docs/investigations/2026-12-06-assistant-reliability-diagnostics-privacy.md`; BUGS #110–#119). **G24-M1 and G23 implemented in source** on `rebrand-lodnarb`; D-A1–D-A4, D-P1, D-V1 and theme T-1…T-4 resolved; #117 verified on the archived 1210/1212 APKs; #118 (refusal wording/attribution) corrected in source; #119 (scheduling intent admission, pre-existing) **fixed in source 2026-12-07** on `scheduling-intent-admission` (E-1 approved); #120 (polite question-shaped requests) **fixed in source 2026-12-07** on the same branch; #121 (label absorbs opening words) recorded, open; 1214 findings #122/#123 (G23) and #124–#126 (G24) **fixed in source 2026-12-07**; execution policy and optional action suggestions planned (G11-EP) | `scheduling-intent-admission` (`.worktrees/ln`; from `rebrand-lodnarb` at `b5bceab` (pre-rewrite `267b418`), which it contains) | Round 3: `docs/reports/2026-12-06-round3-physical-checklist.md` (§E′, §E″, §E‴ and §F′ are acceptance). **Run 2 on 0.4.1.1215** (`705a3ac` (pre-rewrite `85a9309`), archived, 2026-12-08): §E‴1/E‴3/E‴10, event persistence (46 retained + `process_start`), no write failures, no sentinel leak with content off, legacy traces withheld: confirmed. Not yet passed: content opt-in, expiry, purge, logging-off rows (all exports had the opt-in off) | Finish round 3 on 1215 (the remaining §E‴, §F/§F′ opt-in and logging-off rows; the control is Diagnostics → Event log → "Include what I say (24 h)"). Then G25-M1 (not before round 3 passes). **Owner priority 2026-12-08: accelerated inference (G22, then G03) ahead of further parser refinement**; see `docs/investigations/2026-12-08-accelerated-inference-and-performance.md` |
| UI modernization (no goal ID yet) | Navigation shell, settings, modules, in reviewed phases | **Phase 1 source checkpoint, not yet accepted** (2026-12-17): `docs/reports/2026-12-17-ui-modernization-phase1.md` | `ui-modernization` (`.worktrees/ui`, from `765af85`) | Physical checklist in the report (§7), including #133 | Owner review; Phase 2 not started |
| Trip fixes (brief 005) | #137 #138 #139 #140 #141, late reminders; #131 measured; point 8 design | **Build 1223 tested on the phone** (2026-12-25, `docs/reports/2026-12-25-build-1223-phone-test.md`): #137, #138, #139 and on-time reminders pass; #141 fails on the lock screen; new #142 to #145; a reminder across a restart is still untested. **PC part done** (2026-12-24): `docs/reports/2026-12-24-trip-fixes-report.md`; one local commit per fix. History cleaned the same day (brief 006) | `trip-fixes-clean` (cleaned history; the original `trip-fixes` in `.worktrees/ui` must never be pushed), from `ui-modernization` at `8162e09` | Phone acceptance in the report (#137 on the NPU, reminders with the screen off, title and tab screenshots, speech settings) | Owner's yes for one official build, then the phone step |
| Large models and writing (brief 007) | Prompt for a silent model on every first answer; warning before a too large model goes on the NPU; writing mode per conversation; late-reminder note; reminders missed during a restart are shown as late; the NPU start-up race; #131, #141, titles of chats opened from the assistant | **IMPLEMENTED in source** (2026-12-25); the writing instruction is a draft until the owner has read it | `large-models-writing` (`.worktrees/lm`), from `trip-fixes-clean` at `708f213` | Everything on a phone, with a restart: one reminder due before the first unlock (shown once, as late, with its time), one after it (on time), one cancelled (never shown), nothing shown again after a second restart; Play, Pause, Continue and Stop on an answer, also after Open chat; a long spoken answer moves to the chat after its countdown, stays with "Stay here", and says how to continue on the lock screen; loading shows seconds or a percentage (brief 015) | Owner reads the writing text; then a build with the owner's yes |
| BigMoE lane (brief 011, no goal ID yet) | Expert (MoE) models larger than memory, run by the BigMoE engine: the NPU reads, the CPU writes | **IMPLEMENTED in source** (2026-12-25): native process module, backend, registration, compute choice, prebuild plugin; tests with a fake server. **No APK yet**; never run on a phone through LODNARB. `docs/BIGMOE-BACKEND.md` | a branch of its own, from `5cc3886` | First APK with `LODNARB_ENABLE_BIGMOE=1`, then the phone checks: long chat, stop, screen off, switch to another model and back, airplane mode | Owner approves the commit and the first build |
| Soft limits (brief 027 A and B) | Every limit that is not technical can be passed at the user's own risk; Diagnostics names each engine | **IMPLEMENTED in source** (2026-12-28): `docs/LIMITS.md`, #162, #163; not tried on a phone | `trip-build` | An expert model with "NPU only", GPU without code for the quantization, "not checked" | Decide the open rows in `docs/LIMITS.md` |
| Public builds on GitHub (briefs 010 and 037) | Profile `public` without Qualcomm binaries, gate on the finished APK, signed build from GitHub Actions, build numbers from the clock, the engine pinned by commit, public state in `docs/STATUS.md` | **IMPLEMENTED in source** (2026-12-25): `docs/RELEASING.md` → "Public builds", `docs/REMOTE-DEVELOPMENT.md` | `trip-build` | First run on GitHub; installing its APK over the last one | Owner: Actions on, environment and secrets, default branch, push |
| G25 offline bug reports (briefs 017 and 039) | Collect, edit, preview, copy and save bug reports on the phone; crash offer at the next start; nothing is sent; the diagnostic report can be added (`docs/bug-reports.md`) | **IMPLEMENTED in source** (2026-12-27) | `bug-reports` (`.worktrees/bug-reports`), from `large-models-writing` at `3e27f00` | On a phone: a report from each way in; preview, copy and file have the same text; the clipboard preview hides it; airplane mode; a real crash and a native crash are offered at the next start; reports survive an update | A build with the owner's yes |
| Sampling settings (brief 018) | Temperature, top-p, top-k, min-p, repetition penalty and its window, seed and longest answer: defaults for all chats and values for one chat, presets, reset (`docs/chat-sampling.md`) | **IMPLEMENTED in source** (2026-12-27); migration 23 | `sampling-settings` (`.worktrees/sampling`), from `trip-build` at `a44f177` | On a phone, on each engine: a changed value is in Diagnostics after the next answer, nothing loads again; an alarm asked for with a creative style is still set correctly, and how long the second question takes on the NPU | Merge, then a build with the owner's yes |
| GenieX models on BigMoE | In the app without GenieX: take over GGUF files, name a GGUF for QAIRT bundles, ordinary models without a switch, list of tested models (`docs/BIGMOE-BACKEND.md`) | **IMPLEMENTED in source** (2026-12-27); no migration | `geniex-handover` (`.worktrees/geniex-handover`), from `trip-build` at `cd00f88` | On a phone: take over one GenieX GGUF, the free space stays the same, it answers on the NPU, deleting it frees the space | Merge; more tested models in `lib/bigmoe/engine-models.ts` |
| Long messages, models from an address (brief 021) | No fixed message length, room left, drafts per chat, full-screen editor; `.gguf` from HTTPS or from the PC over USB (`docs/models-over-usb.md`); #152 to #155 | **IMPLEMENTED in source** (2026-12-28); no migration, no Kotlin | `trip-build` | On a phone: 60,000 characters pasted and sent; a draft after a restart; a large file over `adb reverse` with the cable pulled once | Build with the owner's yes. |
| BigMoE phone fixes | `GGML_HEXAGON_FA_SELECT=2`, free memory before an engine start, a question when little is free (`docs/BIGMOE-BACKEND.md`) | **IMPLEMENTED in source** (2026-12-27); no migration | `bigmoe-phone-fixes` (`.worktrees/bigmoe-phone-fixes`), from `trip-build` at `cb7412e` | On a phone: change from another loaded model to a BigMoE model and compare the engine's cache size with a fresh start; the question appears with little memory free | Merge; add the best options of the speed test to `BigMoeTuning` |
| BigMoE speed | Fast engine options with threads, cache and batch worked out for each phone, and one careful second try (`docs/BIGMOE-BACKEND.md` "Options for speed") | **IMPLEMENTED in source** (2026-12-27); no migration | `bigmoe-speed` (`.worktrees/bigmoe-speed`), from `bigmoe-phone-fixes` at `064e63e` | On a phone: Diagnostics shows the values; reading and writing speed with the app open; a load with little memory falls back and says so | Merge; take over changed values of the final speed run |
| Processor per model (brief 019, stage 1) | One choice for all engines with a default, OpenCL through llama.rn with a check against the CPU, the reason per phone when there is no GPU mode, a hardware report to copy (`docs/COMPUTE-MODES.md`) | **IMPLEMENTED in source** (2026-12-27); no migration | `compute-modes` (`.worktrees/compute-modes`), from `bigmoe-phone-fixes` at `064e63e` | On an Adreno phone with a Q4_0 model: GPU only and GPU + CPU load, pass the check and answer; reading and writing speed against the CPU; a second load skips the check; BigMoE and GenieX choices made earlier are still there; on a chip without i8mm the GPU modes are grey with that reason; the hardware report names the GPU and its driver | Merge; decision on Vulkan (stage 2) |
| Vulkan engine (brief 019, stage 2) | llama.cpp's server with Vulkan in a process of its own runs the GPU modes on chips llama.rn has no code for (`docs/COMPUTE-MODES.md` "Other GPUs"); built from public sources by a script, known to the public gate | **IMPLEMENTED in source** (2026-12-28); engine built for Android and tried on a PC, never on a phone; no migration | `vulkan-engine` (`.worktrees/vk`), from `trip-build` at `f17051e`, with `8233287` merged in | On a phone with Mali or Xclipse graphics: the chip is found, a small Q4_0 model loads, passes the check and answers; time of the first message after a load (GPU programs are compiled each time); speed against the CPU; stop; the app survives a driver crash; nothing left running after the app is closed | First run of the job in `public-apk.yml` (needs a push and the variable `VULKAN_ENGINE`); an app build and a phone test; a cache for the GPU programs (`docs/COMPUTE-MODES.md`) |
| Context and thinking (brief 020) | Context size per model with automatic, a limit for thinking, the cause and the right buttons at a cut-off, only the needed actions and memories in the prompt, prompt list in Diagnostics, the maker's sampling, memories only in quiet time (`docs/CONTEXT-AND-THINKING.md`) | **IMPLEMENTED in source** (2026-12-28); no migration | `context-thinking` (`.worktrees/context-thinking`), from `compute-modes` at `4f28046` | On a phone with Qwen3.6 on BigMoE: the size automatic chooses and the engine's cache beside it; an answer after long thinking; each button; reused tokens in the second turn and in a new chat; requests in both languages still lead to an action | Merge with `bigmoe-speed`: its cache calculation must take off the context's memory; then a build |
| Editable instructions and kinds of writing (brief 022, decides D17) | Story, Roleplay, Lyrics, Music planning and Free, each with only its own instruction; a screen to change, switch off, add and restore parts, for all chats, one chat or as a named version; a warning at the action part; the user's text survives updates (`docs/PROMPTS.md`) | **IMPLEMENTED in source** (2026-12-28); migration 24 | `prompt-editor` (`.worktrees/prompt-editor`), from `context-thinking` at `9717a8f` | On a phone: a lyrics chat shows only the lyrics instruction, a changed part reaches the model, an alarm still works, an older writing chat is unchanged |
| NPU engine in chats and fallbacks (brief 026) | Every mode of every GGUF for one chat and in the list of fallbacks, a list that runs to its end, old GenieX choices moved, load times shown (`docs/model-execution-planner.md` "The list of fallbacks") | **IMPLEMENTED in source** (2026-12-28); no migration | `trip-build` | On a phone: a chat with its own NPU model beside one on the CPU; a refused NPU goes on to the next step inside one answer; free memory between the steps; the load times | Build together with `thinking-end` (brief 024) |
| Low memory (brief 029, steps 1 and 2) | A running answer survives the end of the app; own watch on free memory, unload in good time and in the background (`docs/LOW-MEMORY.md`); #164 to #166 | **IMPLEMENTED in source** (2026-12-28); migration 25, new Kotlin method `memoryState` | `trip-build` | End the app and only the engine, idle, loading, reading, writing; full storage; two chats; the two levels with the NPU engine loaded | A build with the owner's yes. Step 3 (suspended state) after the phone proof of the engine's v4 |
| Memory of the NPU and findings on the trip build (brief 030) | No mode takes more NPU memory than the phone has, a native guard, no repeated failed load; a changed mode applies from the next message; live figures, following the answer, wishes; on screen low memory only warns; #167 to #169 | **IMPLEMENTED in source** (2026-12-28); no migration, Kotlin of the NPU engine changed | `trip-build` | With a small model only: "NPU only" loads and the guard leaves it alone; a changed mode at the next message; dragging the panel; scrolling up during an answer | A build with the owner's yes |
| Device test and layers that fit (briefs 032 and 036) | The engine decides about NPU memory, and the wait for it is shown and can be cancelled; layers worked out from the file and adjustable; fewer after a refusal, what worked is remembered with its speed; a slider for a model's memory; a test of the NPU's memory (shown, not used yet); "Test this model" (`docs/BIGMOE-BACKEND.md`, `docs/LIMITS.md`); #170 | **IMPLEMENTED in source** (2026-12-28); no migration, Kotlin and the engine binary changed | `trip-build` | On a phone, a small model first: the memory test and what the phone does during it; the wait while Android closes apps, and its cancel; the slider under TalkBack; "Test this model" with a large dense model, and stopping it | A build with the owner's yes. Models use the measured window only after the owner's phone check. Not started: the CPU/GPU part of the device test, expert models in the model test, estimated speeds |
| Clean end of thinking, instructions shown, reports of answers (brief 024) | Thinking ends after a sentence with a closing one and the answer is written on; thinking in an answer is noticed, with "Write only the final version"; a note at small limits; own instructions shown in the chat with "Show what is sent"; a report under every local answer (`docs/CONTEXT-AND-THINKING.md`, `docs/bug-reports.md`); #157 to #159 | **IMPLEMENTED in source** (2026-12-28); no migration | `thinking-end` (`.worktrees/thinking-end`), from `trip-build` at `404d59c` | On a phone with Qwen3.6 on BigMoE: a strict task with limit 512 gives a finished answer; the wait between thinking and answer with a short and a long prompt; a report of a good answer names the limit and why the thinking ended | A build with the owner's yes (merged into `trip-build`) |
| Live figures (brief 027, part C) | A movable panel over the app with speed, context, memory, expert cache, load, temperature and battery; lines, size, interval and colour limits are the user's choice; a record on the phone as CSV and for bug reports (`docs/LIVE-FIGURES.md`) | **IMPLEMENTED in source** (2026-12-28), merged into `trip-build`; Kotlin compiles, no APK yet; no migration of `lodnarb.db`, one in the bug report database | `live-figures` (`.worktrees/live-figures`), from `thinking-end` | On a phone: writing speed with the panel off and on; which figures are "not available"; dragging, folding and typing under it; the record after a real crash | A build with the owner's yes |
| G22-M1 | GenieX execution for an installed GGUF (shared bytes, explicit compute choice) | **IMPLEMENTED; physically working on APK 1219** (`01a386a` (pre-rewrite `bcf30a1`), 2026-12-10): #132 corrected, Q4_K_M registered without download, GenieX GPU and CPU inference, CPU↔GPU switching, return to llama.rn, restart with GPU and per-thread compute routing all confirmed (owner, two reports; `computeAttested: false`). **Not yet accepted:** deletion safety (G1–G5) untested; D3 and A2/A3/A5/A6, F1, H unreported; thread navigation showed an empty conversation once (#133, separate) | `geniex-gguf-lane` (`.worktrees/ln`; from `scheduling-intent-admission` at `125f8ce` (pre-rewrite `4fada49`), which it contains) | On 1219: G1–G5, D3 and the unreported rows (`docs/reports/2026-12-08-g22-m1-physical-checklist.md`, both results sections) | Owner runs G1–G5 (deletion safety) on 1219 or the first M2 APK. #133 and #134 to be scheduled separately. Round 3 rows on 1215 still outstanding |
| G22-M2 | Q4_0 from the catalog with an explicit runtime/compute choice at download | **IMPLEMENTED in source** (2026-12-10, D-M2-1…5 approved): strict Q4_0 entry for Qwen3 4B Instruct 2507, card identity by file/metadata/provenance, explicit lane (llama.cpp or GenieX CPU/GPU/HTP/hybrid) with M1 registration after verification, four-unit chooser for M1 too. No native change; **no APK yet** | `geniex-gguf-lane` (`.worktrees/ln`) | Physical: `docs/reports/2026-12-10-g22-m2-physical-checklist.md` on the first M2 APK (one Q4_0 download; NPU, hybrid, GPU, CPU on the same file; UI responsiveness comparison for G29) | Owner authorizes an official APK from this branch, then runs the M2 checklist. Then G03 |

The last finished line of work is the SDK 58 migration + assistant overlay integration
(`docs/expo-sdk58-migration.md`, `docs/integration-sdk58-assistant-overlay.md`). Its seven
outstanding acceptance items are distributed into G06, G08, G09, G10 and G15 below.

---

## Goal summary

| ID | Name | Bugs | Status | Depends on | Proposed branch |
|---|---|---|---|---|---|
| G01 | LODNARB rebrand | #92, #95, #99–#102, #105, #107–#109, #96, #97, #98 | IMPLEMENTED (source); round 2 on 1212 mostly passed; #107–#109 fixed in source | owner palette decision | `rebrand-lodnarb` |
| G02 | Diagnostics truthfulness | #88 #90 #17 #94 #12 #16 #129 | NOT STARTED | — | `diagnostics-truthfulness` |
| G03 | Qualcomm Hub discovery | #91 | NOT STARTED; history and exact target identifiers recovered 2026-12-08; **priority after G22-M1** | — | `npu-hub-discovery-sm8850` |
| G04 | Tool-turn rendering and reasoning | #89 #7 #54 #55 #65 #3 | NOT STARTED | — | `tool-turn-rendering` |
| G05 | Build tooling and code health | #93 #92 | NOT STARTED | — | `build-number-windows-lock`, `react-compiler-lint` |
| G06 | Device re-test sweep | many (list in G06) | NOT STARTED | an APK from any goal | none (test-only) |
| G07 | Chat message interaction | — | NOT STARTED | — | `selectable-message-text` |
| G08 | Assistant surface | #83 #20 | PARTIAL | — | `assistant-surface-ux` |
| G09 | Widget and quick entry | #84 #85 | PARTIAL | — | `widget-compact-voice` |
| G10 | MCP: bidirectional | #86 | PARTIAL (inherited server) | G01 (setup text), G11-M1 (client) | `mcp-security-foundation`, `mcp-server-redesign`, `mcp-client-*` |
| G11 | Execution pipeline and profiles | — | PARTIAL; execution-policy track G11-EP PLANNED (2026-12-06) | #119 (for EP) | `profile-tool-policy`, `execution-policy-core` |
| G12 | Router lifecycle to production | #82 #22 #23 #24 | PARTIAL (Phase 1, 2A) | — | `router-model-install` |
| G13 | Router diagnostics export | #82 | NOT STARTED | G12 (production fields) | `router-diagnostics-export` |
| G14 | Scheduling and time | #5 #26a #26b #27 #30 #37 #4 #19 #127 #128 | PARTIAL; relative-time scheduling recorded 2026-12-07 | — (formatting via G27, soft) | `scheduling-time-correctness`, `relative-time-scheduling` |
| G15 | Model management and resources | #18 #21 #50 #51 #52 | PARTIAL | — | `model-download-resume` |
| G16 | Memory v2 | #2 #8 #9 #10 | NOT STARTED | G11 (later) | `memory-v2-admission` |
| G17 | Context, composer and failure UX | #13 #14 #15 | NOT STARTED | — | `context-aware-composer` |
| G18 | Frontier providers follow-ups | — | PARTIAL | G11 (escalation) | `frontier-escalation-consent` |
| G19 | Publication and lineage | — | DECISION ONLY; M1 update discovery PLANNED | owner; M1: G25-M1 | none; M1 `update-discovery` |
| G20 | Deferred directions | — | PARKED | — | none |
| G21 | User-customizable visual theming | — | NOT STARTED (static palette exists); architecture and T-1…T-4 decided, document under owner review | G01 (soft), G11 (per-profile themes) | `theme-tokens-runtime` |
| G22 | GenieX llama.cpp lane for ordinary users | #103 #104 #132 #133 #134 | **M1 IMPLEMENTED**, on `geniex-gguf-lane` (`.worktrees/ln`, from `scheduling-intent-admission` at `125f8ce` (pre-rewrite `4fada49`)); 1218 failed A1 (#132); **1219: registration, GPU/CPU inference, switching, restart and per-thread routing physically working**, deletion rows untested; **M2 IMPLEMENTED in source** (2026-12-10; no APK yet). #133 (empty conversation on thread return) and #134 (thread model bar) recorded, separate | G15 M6 (import UX, soft) | `geniex-gguf-lane` |
| G23 | Assistant interaction reliability (alarm clarification, Open chat) | #110 #111 #112 #113 #118 #119 #120 #121 #122 #123 | **IMPLEMENTED in source** on `rebrand-lodnarb` (D-A1), #118 corrected in source; **#119 intent admission fixed in source** on `scheduling-intent-admission` (2026-12-07); **#120 polite requests fixed in source** (2026-12-07); #121 open (cosmetic label); **round 3 partially run on 0.4.1.1214** (`61393b4`): compact time, #118, #119, Open chat transfer confirmed; **#122 (metadata truncation) and #123 (lifecycle wording) fixed in source 2026-12-07** (acceptance §E‴) | G24-M1 (done) | `rebrand-lodnarb` up to `b5bceab`, then `scheduling-intent-admission` |
| G24 | Local diagnostic event log | #114 #115 #124 #125 #126 | **M1 IMPLEMENTED in source** on `rebrand-lodnarb` (`814ac13` (pre-rewrite `e76f7e4`)); persistence across restart **confirmed on 1214**; **#124, #125 (thread chat) and #126 fixed in source 2026-12-07** on `scheduling-intent-admission` (one diagnostic privacy rule at capture; process start at init; chat turn/action events), not in an APK, acceptance checklist F′; rest of M2–M4 not started | D-A1 (base, M1) | M1 on `rebrand-lodnarb`; later `diagnostic-event-log` |
| G25 | No automatic external reporting | #116 | **Offline bug reports IMPLEMENTED in source** on `bug-reports` (2026-12-27); the rest NOT STARTED (audit done; M1 mechanism and migration requirements accepted, start held until round 3 passes) | round-3 validation of G23/G24-M1 | `privacy-no-auto-reporting`, `user-bug-report` |
| G26 | Onboarding configuration presets | — | NOT STARTED (recorded) | G11, G24, G25 | none yet |
| G27 | Regional formatting preferences | — (absorbs the 12/24-hour request of 2026-12-02) | NOT STARTED (recorded 2026-12-07) | — | `regional-formatting` |
| G28 | Optional local privacy reviewer | — | NOT STARTED (recorded 2026-12-07; future) | G11 (profiles), G24-M4, G25 | none yet |
| G29 | Turn and startup performance instrumentation | #130 #131 | NOT STARTED (planned 2026-12-08) | G24 (event log, soft) | `performance-instrumentation` |

---

## Recommended sequence

**Owner priority, 2026-12-08:**
- **Order:** accelerated inference for ordinary use comes first: **G22-M1**, then **G03**.
  **G12** stays a major priority; **G29** measures before anything is tuned.
- **G14:** further scheduling-parser refinement waits, except for open correctness defects.
- **Why:** CPU turns of about 55–63 s on 1215 match previous experience, whereas NPU turns took
  a few seconds.
- **Plan:** `docs/investigations/2026-12-08-accelerated-inference-and-performance.md`.
- **The order below is the original one;** where they conflict, this paragraph takes
  precedence.

1. **G01 LODNARB rebrand** (owner priority, 2026-12-02). Identity touches the application ID,
   native namespaces, deep links, widget, assistant registration, notification channels, build
   infrastructure and every user-visible string. Each later goal adds more of these, so the
   rebrand is cheapest now. It is isolated: no feature, no architectural change, no unrelated
   fix. Decisions made and source migration implemented 2026-12-02; APK 1210 built 2026-12-05;
   its first physical round was not accepted, the findings are fixed in source, and a new
   official APK plus a second round are outstanding.
1a. **G24-M1 then G23: implemented in source 2026-12-06** on `rebrand-lodnarb` (D-A1: no
   intermediate round-3 APK, separate goal commits), with D-V1 (base 0.4.1, #117). Next: owner
   review, then one authorized official build and a single physical retest covering G01
   round 3, G24-M1 and G23 (`docs/reports/2026-12-06-round3-physical-checklist.md`). #117 is
   verified on the archived APKs. **G25-M1** (D-P1 resolved: replace the push stack with a
   LODNARB-owned local module, guards, network tests, migration without loss or duplicates)
   starts **only after round 3 physically validates G23/G24-M1** (owner, 2026-12-06).
   **Theme T1** (`docs/theme-architecture.md`, T-1…T-4 decided) waits for the owner's review
   of that document. G24-M2+ ride with the goals they instrument; G26 waits for G11; G19-M1
   (update discovery) is planned only.
2. **G02 Diagnostics truthfulness** (#88, #90 first). Small, TypeScript-only, and it improves
   the evidence every later physical test relies on. It was first in the post-acceptance order.
3. **G03 Qualcomm Hub discovery** (#91). Narrow, and it blocks NPU model choice on the
   owner's SM8850 device.
4. **G04 Tool-turn rendering** (#89 first). A visible answer-quality defect.
5. **G05 Build tooling** (#93, then the build-number planned items; #92 is resolved by G01 or
   here, whichever lands first). Lets the concurrent-build restriction be lifted. It can run
   at any point, but no two release builds may run concurrently until #93 is resolved.
6. **G06 Device re-test sweep.** Not a branch: it rides along on the APKs that steps 1–4
   produce, and closes the "fixed, device re-test outstanding" backlog.
7. **G07 Selectable message text** (requested twice), then the long-press menu.
8. **G08 Assistant surface** and **G09 Widget**: the PLANNED UX from the 1206/1207 acceptance.
9. **G10 MCP**: security foundation, then the server redesign, then the client. The client's
   tool-permission milestone needs **G11-M1** (a tool-policy model) first.
10. **G12 Router lifecycle** P2→P4, with **G13** alongside once production preparation exists.
11. **G22 GenieX llama.cpp lane for ordinary users** (#103): restores, for new users, the
    accelerated GGUF execution that build 1094 had only through a developer import. By owner
    preference relative to G02–G04; it does not block G01.
12. **G14, G15, G17, G16, G18, G21, G27** by owner preference; none blocks another's acceptance.
    G21 (theming) is a future goal and must not delay G01. Until it starts, new UI work takes
    colors from the central theme module rather than adding hardcoded ones, which keeps G21's
    migration small. Likewise, until G27 starts, new time/date/number presentation should go
    through one helper per surface rather than ad-hoc string building, which keeps G27 small.
    **G28** (privacy reviewer) is a future direction: it does not start before G11 profiles,
    G24-M4 and G25-M1 exist.

Rationale for putting the small diagnostic and discovery fixes (2–4) after the rebrand rather
than before it: each touches very few identity strings, so the rebrand does not make them
harder, while every feature goal (7+) adds new user-visible text, native components or setup
instructions that would otherwise be renamed twice.

---

## Dependency graph

```text
G01 rebrand ──────────────┬─> G10 MCP (guided setup examples name the app)
                          └─> G09/G08 (new UI strings, widget components)   [soft]
G02 diagnostics ──> G06 re-test sweep (better evidence)                      [soft]
G05 build tooling (#93) ──> lifting "no concurrent release builds"
G11-M1 tool policy ──> G10-CL2 client tool permissions ──> G10-CL3 orchestration
G11 profiles ──> G16 memory scoping, G18 escalation consent                   [soft]
G12 router P2 ──> G12 P3 ──> G12 P4 ──> router-mediated action (BLOCKED until P4)
G12 P2 ──> G13 production router diagnostics fields
G10-S1 security foundation ──> G10-SV1 server redesign, G10-CL1 client registry
G01 rebrand ──> G21 theming (brand palette/assets settle first)               [soft]
G11 profiles ──> G21-M6 per-profile themes
G21-M1 runtime theme tokens ──> every later G21 milestone; G08/G09 UI work     [soft]
G24-M1 event log ──> G23 physical retest (evidence)                           [soft]
G11 profiles, G24, G25 ──> G26 onboarding presets
G27 regional formatting ──> G14 relative-time confirmations, G08/G09 surfaces   [soft]
G11 profiles, G24-M4, G25 ──> G28 optional privacy reviewer
```

"Soft" means the later goal can start but would redo work if the earlier one lands after it.

---

## G01 — LODNARB rebrand

**Status:** IMPLEMENTED (source), 2026-12-02, on `rebrand-lodnarb` in `.worktrees/ln` (from
`integration-2026-10-25` at `0a31b6f` (pre-rewrite `f33ef31`)). Not merged. The first LODNARB APK is **1210** (official, `full`, `e3ccf9a` (pre-rewrite `caf92cb`)); its round 1 was
not accepted. Round 2 on **APK 1212** (official, `full`, `68fb50a` (pre-rewrite `0fec2e1`); archived in
`recovery/lodnarb-1212-official/`; 1211 was an allowed gap, #106) mostly passed on 2026-12-06.
Its corrections (#107–#109, the startup backronym line) are in source, and a palette proposal
awaits the owner. G01 is not yet accepted.

**Signing (2026-12-04).** The owner generated, verified and backed up the permanent PostCog
release key; its public certificate SHA-256
`CB:75:2B:5C:A0:5C:AF:FE:4C:CE:B7:0B:3D:C2:86:6D:6C:C6:B7:C1:C2:F3:B9:C7:D2:48:38:9A:CE:65:79:CB`
is pinned in `apps/mobile/signing/release-cert.sha256`. Because LODNARB is public open
source, signing has three explicit modes (`lodnarbSigningMode`, `build-release.ps1
-Signing`): **official** (PostCog key, pinned certificate), **community** (a developer's own
key and own `LODNARB_COMMUNITY_CERT_SHA256`, refused if it is the official certificate; no
PostCog credential needed) and **development** (debug key, announced). No default, no
fallback; disjoint `LODNARB_OFFICIAL_*` / `LODNARB_COMMUNITY_*` properties (the pre-release
`LODNARB_UPLOAD_*` / `-DevSigning` are retired). Logic in `plugins/lodnarb-signing.gradle`
(source, applied by `with-android-signing.js`, survives clean prebuild): the selected
keystore (PKCS12 or JKS, type read from the file header) is opened and its certificate
checked before packaging. Build provenance schema 3 records the mode (Diagnostics → Build →
Signing). `build-release.ps1 -PromptForCredentials` injects passwords for one `--no-daemon`
Gradle run as `ORG_GRADLE_PROJECT_*` process variables. Owner and community instructions:
`docs/RELEASING.md`.

**Owner decisions (2026-12-02), resolving D-R1…D-R10:** publisher PostCog (`postcog.com`);
product LODNARB; application ID **and** Kotlin namespace `com.postcog.lodnarb` (D-R1 b, D-R2);
`lodnarb://` exclusively (D-R3); persisted internal identifiers renamed where safe, since the app
starts empty (D-R4, overriding the earlier recommendation); comprehensive internal rename of
project-owned identifiers including `LODNARB_*` build variables, but the shared allocator
directory `.git/vesta-build-numbers/` and its state are preserved (D-R5); default assistant name
LODNARB, kept separate from the platform identity, existing artwork retained until the permanent
LODNARB artwork is ready (D-R6); upstream EAS owner/project removed after verifying nothing uses
them, slug `lodnarb` (D-R7); a new permanent owner-controlled release certificate, fail-closed,
no silent debug fallback (D-R8); future repository `lodlock/lodnarb`, renamed later by the owner
(D-R9); versionName 0.4.0 (D-R10). LODNARB installs beside Vesta; no uninstall, no data
clearing, no migration, no assumed access to Vesta's private storage or credentials.

**What the source migration did** (details: CHANGELOG `[Unreleased]`, commit message):
inventory rows 1–13 and 16–20, 23 and 24 renamed; row 14 verified unaffected (no router digest
changed; the canonical-inference and tool-surface freeze tests pass unchanged); row 15 artwork
replaced on 2026-12-05 (below); row 21 is the owner's later action; row 22
preserved and extended (README "Upstream and attribution"). `apps/mobile/lib/brand.ts` holds
`PLATFORM` and `DEFAULT_ASSISTANT_NAME`. Guard tests: `lib/__tests__/brand.test.ts` (identity
agrees with `app.json`, every Kotlin package, JNI symbols, AIDL, R8 rules for the reflective
loads, system prompt in EN/IT) and `lib/__tests__/rebrand-guard.test.ts` (every remaining
Vesta-era token in code, native, plugins, scripts and CI is on an explicit allowlist with its
reason). Signing: see "Signing (2026-12-04)" above.

**Artwork (2026-12-05).** The owner's *LODNARB Production Artwork v1* package (its SHA-256
manifest verified 30/30) replaces every active upstream image:
- the launcher icon and the adaptive foreground, background and monochrome layers;
- the splash;
- the widget and Quick Chat logo (`ic_lodnarb_logo`, `drawable-nodpi`);
- a white alpha small icon for the foreground service (`ic_lodnarb_notification`, previously
  the stock `ic_dialog_info`) and for reminders (`expo-notifications` `icon`);
- the chat empty state: the dragon plus the light-surface wordmark image, with
  `accessibilityLabel` LODNARB;
- the README lockups.

All of it is wired through `app.json`, `native/android/src/main/res` and the existing config
plugins, so it survives a clean prebuild. The mapping, SDK 58 scaling notes, generated sizes
and SHA-256 values are in `apps/mobile/assets/brand/ARTWORK.md`. The guard is
`lib/__tests__/brand-artwork.test.ts`.

Rotating backronyms beneath the name use the owner's 59-line catalog (2026-12-06,
`lib/backronyms.ts`): a persisted local shuffle bag (no repeat until the bag is exhausted, none
across a refill), one line per empty conversation, as accessible text kept separate from the
graphics. The upstream
`assets/brand/vesta-*` files stay in the tree, unreferenced.

**Intentional legacy identifiers** (allowlisted): router manifest/eval contract fields
`minVestaVersion`/`maxVestaVersion`/`vestaVersion` and reason codes `vesta-too-old`/
`vesta-too-new`/`vesta-version-unknown`; `vesta-router` artifact names, repository and the
`vesta_router` Python package; `.git/vesta-build-numbers/`; upstream artwork
`assets/brand/vesta-*`; the frozen `lib/dev/prompt-v2.ts`/`prompt-v3.ts`; the fork's own
`github.com/lodlock/vesta/` URL until the repository rename (#95 contacts now name lodlock). Historical docs keep Vesta; upstream-authored `docs/ARCHITECTURE.md`,
`SPEC.md` and `PRD.md` carry an Italian note pointing to the current identifiers.
**Related:** BUGS #92 (the hardcoded "v0.1.0 — Fase 5" footer is a branding string);
ROADMAP "LODNARB rebrand" (requirements); handoff "LODNARB rebrand / application-ID change".
**Proposed branch:** `rebrand-lodnarb`.

**Objective.** Establish LODNARB as the product and project identity everywhere a user, a
client, the OS or a build tool sees it, while preserving Git history, fork ancestry and upstream
attribution.

**Scope.** Every item in the dependency inventory below that the owner's decisions put in
scope, plus the tests and docs that name those identifiers.

**Non-goals.**
- No feature, bug fix, refactor or architecture change, even where a renamed file has an open
  bug (record it instead).
- No history rewrite, no squashing, no force-push, no detaching from the upstream fork.
- No mass rename of internal TypeScript/Kotlin identifiers or code comments that no user, OS
  or client sees (unless D-R5 decides otherwise).
- Historical documents (`docs/GAMEPLAN.md`, `docs/FASE0-RESULTS.md`, ADRs, BUGS entries,
  CHANGELOG history) keep the name Vesta: they describe what happened under that name.
- No moving the local checkout (`<project root>`) or its worktrees; the filesystem
  boundary rules apply.
- No push or GitHub repository rename as part of the branch; those are owner actions (G19).

### Dependency inventory

Found by inspection of `d777de6` (2026-12-02). Paths are relative to `apps/mobile/` unless
stated. "Persisted" means Android or the app stores the identifier, so changing it has a
migration cost.

| # | Surface | Where | Persisted / external contract | Notes |
|---|---|---|---|---|
| 1 | **Application ID** | `app.json` `android.package` = `com.cosmico.vesta` (also `ios.bundleIdentifier`, iOS parked) | **Yes.** It *is* the Android app identity | Changing it makes a different app: no upgrade over existing installs. See D-R1. |
| 2 | Kotlin/Gradle namespace | `native/android/src/main/java/com/cosmico/vesta/*.kt` (19 files), `native/android-npu/VestaNpuModule.kt`, `native/android-router/*.kt` (+ `test/`, `androidTest/`) | No (independent of the application ID in Gradle) | Can be changed with or without #1 (D-R2). |
| 3 | AIDL package | `native/android-router/aidl/com/cosmico/vesta/IVestaRouter*.aidl` | Binder interface descriptor between the app and `:router` | Same APK on both sides, so it moves with #2 atomically. |
| 4 | JNI symbols | `native/android-router/cpp/needle/needle_jni.cpp` (`Java_com_cosmico_vesta_*`) | Native linkage | Must be renamed together with #2, or Needle fails with `UnsatisfiedLinkError`. |
| 5 | R8 keep rules | `app.json` `expo-build-properties.extraProguardRules` (`com.cosmico.vesta.**`, two `VestaNpuModule`/`VestaRouterModule` constructors) | Build | A missed rule shows up only in a release (R8) build as "feature not built in". |
| 6 | Reflection by class name | `SystemActionsPackage.kt` `Class.forName(...)` for the NPU and router modules | Runtime | Moves with #2. |
| 7 | Config plugins that copy/inject native code | `plugins/with-system-actions.js` (manifest components, Kotlin copy paths, `MainActivity` hooks), `plugins/with-needle-router.js` (service, `:router` process, AIDL/JNI paths), NPU plugin, plugin tests (`plugins/__tests__/*`) | Generated tree | Requires a clean prebuild via `build-release.ps1`. |
| 8 | Manifest components | `.VestaVoiceActivity` (ACTION_ASSIST), `.VestaQuickChatActivity`, `.VestaWidgetProvider`, `.VestaService`, router service | **Yes**, if the application ID is kept: placed widgets, launcher shortcuts and the assistant activity are bound to the component name | With a kept ID, renaming a component class removes placed widgets. With a new ID it is free. |
| 9 | Deep-link scheme | `app.json` `scheme: "vesta"`; `vesta://chat` (voice_text, req, focus), `vesta://settings`; built in `VestaVoiceActivity.kt`, widget PendingIntents and `lib/` routing; tests for #84 | External contract (shortcuts, automations, other apps) | If both apps are installed side by side, two apps claiming `vesta://` produce a chooser or misroute. D-R3. |
| 10 | Widget | `VestaWidgetProvider.kt`, `res/xml/vesta_widget_info.xml`, `res/layout/vesta_widget_layout.xml`, `res/values/widget_strings.xml` (`widget_label`), `vesta_widget_preview.xml`, `ic_vesta_*` drawables | Placed instances (kept ID only) | Label and preview are user-visible. |
| 11 | Assistant registration | ACTION_ASSIST activity (ADR-020, `with-system-actions.js`), `ROLE_ASSISTANT` held by the package; lock-screen assist (`VestaLockAssist.kt`, headless task `VestaLockedAssist`) | **Yes**: the default-assistant role belongs to the package | A new ID means the user re-selects the default assistant; the headless task name is a JS↔Kotlin contract. |
| 12 | Notification channels | foreground service channel in `VestaService.kt` (name "Vesta Service", description "Keeps Vesta's AI model loaded in memory"); `reminders` channel in `lib/native/reminders.ts` | **Channel IDs are persisted by Android** with the user's per-channel settings | Names and descriptions can change freely; changing an ID orphans the user's settings (kept app ID only). |
| 13 | Display name and persona | `app.json` `expo.name`; chat system prompt `You are Vesta…` / `Sei Vesta…` (`lib/orchestrator/prompt-builder.ts`); UI strings (EN + IT) across `app/`, `components/`, `lib/`; spoken text; widget/notification text; Settings footer (#92) | System prompt bytes = KV prefix | Changing the persona name changes the static system prompt once: one cache-invalidating prefix change, accepted deliberately, and prompt-builder tests updated. Bilingual. |
| 14 | Router policy text | `lib/router/policy.ts`, `context-template.ts` | Inference-contract digests | **Not affected:** "Vesta" appears only in comments there (verified 2026-12-02). Keep it that way so no router digest changes. |
| 15 | Icons and splash | `assets/brand/vesta-*.png` (icon, adaptive foreground, splash), `native/android/src/main/res/drawable/ic_vesta_*` | No | New artwork must be supplied (D-R6). |
| 16 | Persisted internal identifiers | `vesta.db`; Keystore alias `vesta.secret.v1` (`VestaSecretStore.kt`); config keys; `filesDir` paths (`router/…`, GenieX bundles); FileProvider authority `${applicationId}.fileprovider` (follows #1 automatically); `res/xml/vesta_file_paths.xml` | **Yes** | Recommend keeping them (D-R4): renaming needs migrations and gives the user nothing. With a new app ID they start empty anyway. |
| 17 | MCP identity | MCP `serverInfo`, pairing/setup text on the MCP screen, `claude mcp add … <name>` example | External contract (client configs) | Change with G10's guided setup examples, or here if G10 has not started. |
| 18 | Build infrastructure | env vars `VESTA_ENABLE_NPU`, `VESTA_ENABLE_ROUTER`, `VESTA_SCHEDULING_ONLY`, `VESTA_PREBUILD_RUN`, `VESTA_BUILD_NUMBERS`, signing vars (`plugins/with-android-signing.js`); `plugins/build-features.js` profiles; `scripts/build-release.ps1` (APK names `Vesta-<n>-…`); provenance stamps (`plugins/with-build-provenance.js`, `lib/build/`); shared allocator dir `.git/vesta-build-numbers/`; `.github/workflows/ci.yml`, `release.yml` | Provenance verification compares stamps; ledger is append-only | **Build numbers continue monotonically across the rebrand** (gaps fine, reuse never), whatever the app ID. Renaming env vars breaks every documented command. D-R5. |
| 19 | Expo/EAS identity | `app.json` `slug: "vesta"`, `owner: "rldfst90"`, `extra.eas.projectId` | External (EAS) | `owner`/`projectId` look like the upstream author's EAS project. Decide whether to remove or replace (D-R7). |
| 20 | Signing | `with-android-signing.js`; current APKs are signed with the debug certificate `fac61745…033b9c` | **Yes**: signature continuity is required for in-place upgrades | A new app ID is a natural point to introduce a release keystore (D-R8); with a kept ID the certificate must not change. |
| 21 | GitHub identity | `origin` = `lodlock/vesta`; companion `lodlock/vesta-router` (router releases, update index URLs, manifest examples and fixtures, `docs/router-*.md`) | External | A GitHub rename keeps the fork network and redirects old URLs. Router update URLs are data in `index.json`, not compiled in. D-R9; executed under G19. |
| 22 | Upstream attribution | `README.md` (fork statement, credits to RisorseArtificiali/vesta by Rinaldo Festa), `LICENSE` (upstream copyright notice), `CHANGELOG.md`, `upstream` remote | Legal/attribution | Must be **preserved**: LODNARB is stated as a fork of Vesta, the upstream copyright line stays, the `upstream` remote stays, history is not rewritten. |
| 23 | Agent/project docs | `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `AGENT_HANDOFF.md`, current subsystem docs | No | Current-state docs adopt the new name; historical docs keep "Vesta" (non-goal above). |
| 24 | Diagnostics/export wording | report headers and file names in `lib/diagnostics/`; tests that embed `/data/user/0/com.cosmico.vesta/…` paths (redaction, NPU, router-lifecycle fixtures) | Exports already shared keep old names | Fixtures move with #1; redaction must still cover the new paths. |

### Decisions as presented (all resolved 2026-12-02; see "Owner decisions" above)

- **D-R1 — Application ID (required before work starts).**
  - (a) Keep `com.cosmico.vesta`: upgrades in place, keeps data, models, credentials, the
    assistant role and placed widgets; the internal identity no longer matches the product.
  - (b) New ID (for example under a domain the owner controls, `com.<owner-domain>.lodnarb`):
    clean identity, can be installed **side by side** with the old app, but it is a fresh
    install: multi-GB models re-downloaded or re-imported, ChatGPT re-sign-in (Keystore keys
    cannot move), assistant role re-selected, widgets re-placed, conversations/memories lost
    unless an export/import path is built (that path would be its own goal, not part of G01).
  - Recommendation: (b), chosen by the owner, with fresh-install acceptance and no automated
    data migration in G01; `cosmico` appears to be the upstream author's namespace. If the
    owner's existing on-device data must survive, choose (a).
- **D-R2 — Kotlin namespace.** Rename with the application ID (recommended: #2–#7 then move
  together in one isolated change), or keep `com.cosmico.vesta` as an internal namespace.
- **D-R3 — Deep-link scheme.** `lodnarb://` as the only scheme (recommended with a new app
  ID, so the old and new apps never compete for `vesta://`), or keep `vesta://` as an alias
  (only if external automations depend on it).
- **D-R4 — Persisted internal identifiers** (#16, notification channel IDs #12). Recommended:
  keep them unchanged; change only user-visible names.
- **D-R5 — Code and build identifiers.** Recommended: keep `VESTA_*` env vars, the allocator
  directory, Kotlin/TS class names (`Vesta*Module`, JS module names) and comments in G01;
  rename later only if the owner wants it, with aliases. Alternative: rename env vars now with
  backward-compatible aliases.
- **D-R6 — Name presentation and assets.** Exact display form ("LODNARB"?), how it is
  spoken by TTS in English and Italian, and the new icon/splash/widget artwork.
- **D-R7 — EAS** `owner`/`projectId`/`slug`: remove, replace or keep.
- **D-R8 — Signing.** Introduce a release keystore with the new ID, or keep the debug
  certificate for now.
- **D-R9 — GitHub repositories.** Rename `lodlock/vesta` (and `lodlock/vesta-router`), and
  when. Executed by the owner (G19), never by an agent without explicit authorization.
- **D-R10 — versionName.** Whether the rebrand bumps `expo.version` (0.3.0 → 0.4.0 for
  example) to mark the identity change.

### Acceptance

- **Automated:** tsc; full Jest; plugin suites; JVM `:app:testDebugUnitTest` (router and assist
  tests reference the package); a guard test listing every remaining `com.cosmico.vesta` /
  `vesta://` occurrence against an explicit allowlist (historical docs, intentional aliases);
  `build-release.ps1 -Profile full` tree and APK verification; R8 dex check that the keep rules
  hit the renamed classes; JNI export check on the Needle library.
  - *Done 2026-12-02 (source):* tsc; Jest (all suites, incl. the two new guards and the
    signing tests); plugin suites; clean `full` prebuild + `verify-tree`; JVM
    `testDebugUnitTest` (app 128/128); Gradle dry-run of the signing guard (refuses without the
    key, names missing properties, debug builds unaffected); shared allocator byte-identical,
    next = 1208.
  - *Done 2026-12-04 (signing modes):* plugin/script/provenance suites (template anchors 22,
    release-signing 16, build-release script 45 under Windows PowerShell 5.1 and PowerShell 7,
    provenance plugin and app parser, Diagnostics rows); clean `full` prebuild + `verify-tree`
    with the new wiring; real-Gradle self-test with **throwaway** keys only (no owner
    credential accessed): `--dry-run assembleRelease` passes for community PKCS12 and JKS
    keys and refuses no mode, an unknown mode, missing properties, a wrong store or key
    password, a certificate mismatch, a community fingerprint equal to the official pin, an
    Android debug key, a store-type mismatch, a relative path, a keystore inside the checkout,
    conflicting password sources, and an official build with a non-pinned key; development
    warns; `assembleDebug` unaffected; `:app:signingReport` shows AGP loading the PKCS12 key
    through the release config. Allocator byte-identical before/after, next = 1208.
  - *Done 2026-12-05 (APK 1210, `e3ccf9a` (pre-rewrite `caf92cb`), not rebuilt):* the official signer check, after the
    #98 verifier fix, with apksigner 37.0.0 and 36.1.0; `build-features verify-apk full` (build
    1210, commit); embedded provenance `dirty: false`, signing `official` + pin; badging
    `com.postcog.lodnarb` 1210/0.4.0; R8: `LodnarbNpuModule`/`LodnarbRouterModule`
    `(ReactApplicationContext)` constructors and `NeedleNative` native methods kept (dexdump);
    `liblodnarb_needle_jni.so` exports the 5 matching `Java_com_postcog_lodnarb_NeedleNative_*`;
    no `cosmico`/`vesta://` in the dex, manifest or JNI libraries. Archived with its R8 mapping
    and hashes in `recovery/lodnarb-1210-official/`.
  - *Formerly outstanding, now done above:* `build-release.ps1 -Profile full -Signing official` APK
    verification incl. the signer check and the embedded signing stamp (the Gradle →
    `createReleaseExpoConfig` → provenance path is exercised only by a real APK build; a
    missing stamp fails the post-build check closed); R8 dex check (`LodnarbNpuModule`/`LodnarbRouterModule` constructors kept);
    `liblodnarb_needle_jni.so` exports `Java_com_postcog_lodnarb_NeedleNative_*` (the Needle
    engine is in place in `.worktrees/ln`, #96; readiness checked 2026-12-05).
  - *Done 2026-12-05 (artwork):*
    - the package's SHA-256 manifest, 30/30;
    - tsc; lint at the baseline (40 problems / 25 errors);
    - full Jest, including the new artwork guard;
    - a clean prebuild + `verify-tree` for each of the three profiles (`full`, `default`,
      `npu-scheduling-only`): each generates byte-identical LODNARB launcher and splash
      resources plus both notification icons, and no flame drawable;
    - JVM `testDebugUnitTest` on the `full` tree, 128/128 (compiles the new `R.drawable`
      references);
    - offline mask simulations: adaptive foreground radius 32.3 dp of the 33 dp safe zone;
      splash radius 76.6 dp of the 96 dp mask radius;
    - shared allocator byte-identical.
- **Physical (one full-profile APK, fresh install beside Vesta, which stays installed and
  untouched):** the APK's signer is the pinned official certificate and Diagnostics → Build
  shows *Signing: official (PostCog) CB752B5C…*; launcher label and icon (circle and
  squircle masks, the Android 13+ themed icon); the splash, uncropped; the chat empty-state
  dragon and wordmark; the first-token indicator; Settings footer; system prompt persona answer in EN and IT; widget add, chat bar,
  mic, cold/warm/backgrounded links; default-assistant selection, ACTION_ASSIST, lock-screen
  assist and Open chat; foreground service notification (the LODNARB white small icon, not the info glyph) and
  channel names; a reminder notification (same icon); the widget and Quick Chat dragon logo; deep links; `:router` bind with Needle and FunctionGemma load/Init (JNI and
  AIDL; weights and `com.postcog.lodnarb` paths in `docs/router-device-testing.md`); NPU model load; ChatGPT sign-in; MCP screen still off by default; if side by side,
  that each link opens the app it belongs to.
  - *Round 1 on APK 1210 (owner, 2026-12-05): not accepted.* Findings and where they stand
    (BUGS "Physical testing of build 1210"):
    - Router artifacts read as missing: probable cause, `adb shell mkdir` made shell-owned
      directories (#99). Fixed in source: the app creates its directories, and diagnostics
      separate missing from inaccessible. The recovery procedure is in
      `docs/router-device-testing.md` §3.
    - "Set LODNARB as assistant" did nothing (#100, pre-existing). Fixed in source.
    - About five seconds of blank spinner after the splash (#101, pre-existing). Fixed in
      source: the splash continues while init runs.
    - Italiano shown on a fresh install (#102, pre-existing since upstream). Fixed 2026-12-06:
      English by default (owner decision).
    - Only llama.cpp CPU, and no GenieX compute settings (#103). Not a regression: the lane
      needs the Diagnostics developer import. The procedure is in #103; the user-facing lane
      is G22.
    - Branding corrections: the transparent emblem in the empty state, larger; the owner's
      About text; the "Message…" placeholder. Done in source.
    - The whole catalog is CPU-only (#104, inherited). Every GGUF entry is Q4_K_M on llama.rn
      CPU; GenieX is reachable only through the developer import; the only accelerated entry
      is the SM8850 QAIRT card behind Hub discovery (#91). G22 and G03.
    - Tagline: the owner's backronyms, supplied and wired 2026-12-06.
    - Diagnostics never created `files/geniex-spike/` (#105; 1210 lacked the code, and the
      `84af404` attempt could not work). Fixed natively 2026-12-06.
  - *Round 2 (next official APK) must add:*
    - Router developer screen, both engines:
      - the app-owned directories exist on first open;
      - the artifact rows read `present` after the push, or after the §3 recovery on this
        device;
      - Needle and FunctionGemma load and Init.
    - Assistant button:
      - with the role not held, the chooser opens;
      - choosing LODNARB and coming back reports "now your digital assistant";
      - Back without choosing reports "unchanged";
      - pressing it again reports "already".
    - Cold launch keeps the dragon on screen until the chat appears, with no jump.
    - The empty-state emblem, unpadded and uncircled, and its size next to the wordmark.
    - The About text and the composer placeholder.
    - Models screen: whether the SM8850 QAIRT card appears and installs (#104, #91).
    - Settings shows English on a fresh install; the empty state shows a backronym, and a new
      chat shows a different one.
    - Diagnostics GenieX section: `files/geniex-spike/` exists, owned by the app, before any
      push, and no "Do not push" note is shown.
    - The GenieX HiFi Q4_0 import through Diagnostics:
      - the compute selector appears in Models and Settings;
      - CPU, GPU, HTP and hybrid each load and are labelled by what ran.
    - The remaining items of the original checklist, which round 1 did not report as
      passed.
  - *Round 2 on APK 1212 (owner, 2026-12-06): mostly passed, not yet accepted.* Full record:
    BUGS "Physical acceptance of build 1212".
    - **Passed:**
      - installation and Diagnostics identity;
      - startup dragon and empty-state branding; backronyms; the neutral composer
        placeholder; About and the explicit language preference;
      - unlocked assistant invocation, Open chat and cancellation;
      - Needle and FunctionGemma Spike 25/25, both overlap tests and the reload checks;
      - `geniex-spike/` created by the app (`u0_a917`);
      - launcher masks, the themed icon and splash cropping; widget cold and warm launches;
      - notification icons and channels; timers, alarms and reminders;
      - separate LODNARB and Vesta deep links.
    - **Failed, now corrected in source:**
      - the Settings footer lacked the build number (#107); it now shows the
        four-component version `MAJOR.MINOR.PATCH.BUILD` (owner decision, same day; see
        `docs/build-numbers.md`);
      - the assistant button's label and action disagreed, and setup had no instructions
        (#108);
      - the widget and Quick Chat said "Message LODNARB…" (#109).
    - **Refinements:**
      - the startup loading screen shows a backronym from the shared bag (done in source);
      - a default palette proposal from the dragon artwork is in
        `docs/lodnarb-palette-proposal.md` (**owner review**; nothing applied).
    - **Untested:**
      - accelerated GenieX inference (no eligible accelerated model registered; G22/G03);
      - the app's own creation of `files/needle/` and `files/functiongemma/`: the existing
        directories are still shell-owned, though readable, so it is **not** verified.
    - **Recorded for other goals:**
      - G08/G11 lock-screen per-capability permissions;
      - G22 accelerated acquisition;
      - G03 (21 Hub models, all excluded);
      - G15/G22 on-device Hugging Face GGUF browser;
      - G12 `ERR_SESSION_NOT_READY` in ordinary chat (designed, no production session);
      - G02 KV reuse 1575 of 1528 (#17).
  - *Round 3 (next official APK) checks only:*
    - the About footer and Android App Info show the same `MAJOR.MINOR.PATCH.BUILD`, also
      shown in Diagnostics → Build;
    - the assistant card: status shown separately; the button opens Android settings in both
      states; the instructions match the device; returning updates the status (now, still,
      no longer, unchanged);
    - the widget and Quick Chat show `Message...`;
    - the startup loading line;
    - the palette, if the owner has settled one by then.
  - *Follow-ups recorded 2026-12-06 (investigation; nothing implemented):*
    - **Next base version:** **0.4.1**, confirmed (D-V1) and set in `app.json` 2026-12-06. BUILD
      stays the allocated versionCode; the four-component scheme is unchanged.
    - **#117 fixed in source 2026-12-06:** era-aware `verify-apk` rule (pre-scheme <= 1212),
      `--output-file`, release script pinned to the four-component rule. Not yet run against the
      archived 1210/1212 files.
    - **Historical verification (BUGS #117):**
      - `verify-apk` without `--output-metadata` still verifies 1210 and 1212;
      - with it, the pre-scheme `0.4.0` versionName fails the new rule.
      - Proposed: choose the rule by the artifact's era, plus an explicit expected file name.
      - Historical APKs and archives are not to be modified.
    - The 1212 assistant incident (alarm loop, Open chat, missing diagnostics) is **not** a G01
      regression: G23/G24 (BUGS #110–#115).
    - The palette is still pending owner review; it is not to be implemented yet.

---

## G02 — Diagnostics truthfulness

**Status:** NOT STARTED. **Proposed branch:** `diagnostics-truthfulness`.
**Related:** BUGS #88 (export lacks per-generation output limit), #90 (fallback "primary
succeeded" + "no final model produced an answer"), #17 (impossible token accounting; the
SDK 58 line saw KV reuse 1,764 of 1,751), #94 (ChatGPT timing fields blank in the UI but
present in the export), #12, #16. ROADMAP "Collapsible diagnostic sections", "Routing metadata
for deterministic / model-skipped turns", "More precise session-reset reason", "Current vs
historical diagnostics", "Conversation context-state diagnostics".

- **Objective:** the diagnostics UI and export state each fact once, correctly, on a defined
  basis, with absent values absent.
- **Scope:** M1 #88 and #90 (first); M2 #17 and #94; M3 #12/#16 and the session-reset reason;
  M4 collapsible sections.
- **Non-goals:** router diagnostics (G13); resource instrumentation (G15); new metrics.
- **Decisions:** none blocking. #17 may show that a runtime figure cannot be put on a common
  basis; then it is renamed, never clamped.
- **Acceptance:** focused Jest for `lib/diagnostics/`, `lib/llm/` metadata and the screens
  touched; tsc. Physical: one export after a fallback turn, an output-limited turn and a
  ChatGPT-plan turn, checked field by field.

**Boundary with G24 (2026-12-06):** G02 corrects the truthfulness of existing diagnostics; the new persisted event log, its controls and its coverage of non-model interactions are G24.

**Recorded from the 1212 round-2 test (2026-12-06; not implemented in G01; BUGS "Physical acceptance of build 1212"):** a chat response showed "KV cache reuse: 1575 of 1528 tokens", a recurrence of #17. Investigate what each figure measures; do not clamp the display.

## G03 — Qualcomm Hub discovery (SM8850)

**Status:** NOT STARTED. **Branch:** `npu-hub-discovery-sm8850`. **Related:** BUGS #91;
`docs/NPU-BACKEND.md`.

- **Objective:** a Samsung-targeted SM8850 artifact is offered as a compatibility *candidate*
  on an SM8850 device.
- **Scope:** catalog target matching, `lib/models/chipset-identity.ts` aliases, admission
  wording.
- **Non-goals:** relaxing wrong-SoC refusal; claiming verified compatibility; NPU loop #3 (G04).
- **Acceptance:** chipset/discovery unit tests including wrong-SoC refusal; physical discovery
  on the SM8850 device lists the candidate and a load decides.

**Recorded from the 1212 round-2 test (2026-12-06; not implemented in G01; BUGS "Physical acceptance of build 1212"):** Hub returned 21 models on the owner's SM8850 device, all excluded by the SM8850 filter, so the current browser offers no compatible model (#91).

**History and exact identifiers (2026-12-08).** This is an established catalog issue, not a new
finding and not an NPU execution failure.
- **The target change:** Hub's `qualcomm-snapdragon-8-elite-gen5` (generic SM8850) was replaced
  by `qualcomm-snapdragon-8-elite-gen5-for-galaxy`.
- **Physical proof of the Galaxy bundle:** it ran on the OnePlus 15 / SM8850 through local import
  plus "Try anyway" (`bcffd07`, 2026-10-03). The owner observed no quality or performance
  difference.
- **Hugging Face:** `qualcomm/Qwen3-4B-Instruct-2507` is now README and metadata only. Its
  assets are on `qaihub-public-assets` S3, Galaxy-only for Gen 5, and not checked as reachable
  from the device.
- **Regression tests use these identifiers:**
  - the generic key: compatible;
  - `…-gen5-for-galaxy`: a candidate, not verified, never silently aliased;
  - `qualcomm-snapdragon-8-elite` and `…-elite-for-galaxy` on SM8850: refused.
- **Plan:** investigation §5.

## G04 — Tool-turn rendering and reasoning

**Status:** NOT STARTED. **Branch:** `tool-turn-rendering`. **Related:** BUGS #89 (first), #7,
#54 (a prompt-stability **decision**), #55, #65, #3 (NPU Qwen3 1.7B loop, investigation);
`docs/structured-output.md`, `docs/thinking-capability.md`; ROADMAP "Consistent reasoning UI
across backends".

- **Objective:** a tool turn always ends in a truthful, useful visible result, and reasoning is
  handled consistently without leaking into history.
- **Scope:** M1 #89; M2 #7/#55/#65; M3 #3 investigation (raw CPU vs NPU stream comparison).
- **Non-goals:** sampler or prompt redesign beyond what a milestone's root cause requires;
  router changes.
- **Decisions:** #54 (whether reasoning is ever replayed into history) needs owner approval
  because it changes prompt bytes.
- **Acceptance:** structured-output and orchestrator tests; physical repro of the #89 prompt.

## G05 — Build tooling and code health

**Status:** NOT STARTED. **Branches:** `build-number-windows-lock` (M1–M2),
`react-compiler-lint` (M3). **Related:** BUGS #93, #92 (if G01 has not removed it);
`docs/build-numbers.md` "Planned"; handoff build-number follow-ups; lint 34 errors
(`docs/expo-sdk58-migration.md` per-site classification, + 1 overlay `react-hooks/purity`).

- **Objective:** a build-number allocator that is reliable on Windows and whose ledger can
  answer "which numbers have an APK"; a clean lint baseline.
- **Scope:** M1 #93 root cause (test harness vs real O_EXCL lock); M2 completion events,
  end-to-end Gradle validation, importing the external `vesta-build-env` history when the
  owner supplies it, `setup-android.js` on a fresh SDK; M3 React Compiler lint cleanup.
- **Recorded 2026-12-17 (owner requirement, not implemented):** keep sanitized, portable
  versions of the shared build environment's initialization, native dependency (Needle)
  installer and release wrapper scripts in the tracked `scripts/` directory; the generated
  `.build-env/`, caches, credentials and machine-specific configuration stay out of Git
  (`docs/ROADMAP.md` "Tracked, portable build-environment scripts").
- **Non-goals:** enabling Gradle's configuration cache; changing the numbering rule.
- **Recorded 2026-12-06 (from G01, not changed):** `:app:compileDebugKotlin` (like any task
  outside `READ_ONLY_TASKS`/`NON_ARTIFACT_PATTERNS` in `plugins/build-number.js`) consumes a
  build number; it consumed 1213 (BUGS "Build number 1213", an allowed gap). Whether
  `compile*Kotlin`/`compile*JavaWithJavac` join the non-artifact list is a G05 question. This
  is not an allocator redesign. Until then, use `:app:testDebugUnitTest` for a non-APK compile.
- **Acceptance:** plugin suites repeated (≥20 runs of the concurrency test on Windows); a real
  release build shows exactly one `allocate` and one `complete` record. The rule "no concurrent
  release builds" is lifted only when M1 is accepted.

## G06 — Device re-test sweep

**Status:** NOT STARTED. **Branch:** none: test-only, no code. If a re-test fails, the failure
becomes a BUGS entry and a scoped fix goal; it is not fixed inside the sweep.

**Items** (all "fixed, device re-test outstanding" or "needs a device re-read" in BUGS): #39,
#44, #45, #46, #47, #48, #49, #53, #56, #57, #58, #59, #60, #61, #62, #63, #64, #67, #69, #70,
#72, #73, #74, #75, #22, #23, #4 (original paste), #79b (native redactor, NPU build), the
stall-recovery prompt-ending fix, and the 1207 outstanding items: widget per-request delivery
(repeated request, no duplicate; with G09), #83 lock-screen Open chat producer (with G08).

- **Acceptance:** each item is recorded in BUGS as device-verified (build number, device,
  date) or reopened.
- **Ordering:** group by the APK that steps 1–4 of the sequence produce; no dedicated build.

## G07 — Chat message interaction

**Status:** NOT STARTED. **Branch:** `selectable-message-text` (M1), `message-long-press-menu`
(M2). **Related:** ROADMAP "Selectable message text", "Long-press message menu", "Message
details refinements", "Developer/debug training capture", "Search past conversations".

- **Scope:** M1 selection across nested Markdown `Text` runs + whole-message copy; M2 the menu
  (copy, details, retry, edit-and-resend, delete); M3 training capture (debug only, local);
  M4 conversation search.
- **Non-goals:** branching conversations unless approved; any change to prompt rendering.
- **Acceptance:** component tests; physical selection and copy in user and assistant bubbles,
  EN/IT.

## G08 — Assistant surface

**Status:** PARTIAL (overlay accepted on 1207). **Branch:** `assistant-surface-ux`.
**Related:** ROADMAP "Mostly transparent assistant background", "Result display duration:
Never, Indefinite and custom seconds"; BUGS #83 (re-test), #20 (parked);
`docs/integration-sdk58-assistant-overlay.md`, `docs/lockscreen-policy.md`.

- **Scope:** M1 transparent background (Activity theme/window); M2 Never/Indefinite/custom
  durations (two distinct values, confirmation never auto-dismissed).
- **Non-goals:** changing invocation ownership or the dismissal rules. Open chat transfer and
  navigation (#113) and clarification continuity (#110) are **G23**.
- **Acceptance:** assist-store and plugin tests; physical over-app invocation, Open chat,
  Done/Back/Home, lock screen.

**Recorded from the 1212 round-2 test (2026-12-06; not implemented in G01; BUGS "Physical acceptance of build 1212"):** lock-screen time requests currently fall under "general questions" (the owner allows them with details hidden). Wanted, with G11: independent lock-screen permissions for deterministic time/date and other individual capabilities, without relaxing general model answers or private data. Feature request.

## G09 — Widget and quick entry

**Status:** PARTIAL (#84 navigation verified on 1207). **Branch:** `widget-compact-voice`.
**Related:** ROADMAP "Compact chat-bar widget…", "Configurable widget voice behavior"; BUGS
#84 (remaining repeated-request / duplicate-delivery checks), #85 (Quick Chat).

- **Scope:** M1 compact single-row widget; M2 voice behavior setting (prefill default; direct
  execution through the normal orchestrator, guards and confirmation, without ACTION_ASSIST);
  M3 Quick Chat decision.
- **Decision:** #85, restore an entry point or remove Quick Chat.
- **Acceptance:** plugin/Kotlin tests; physical add/resize, cold/warm links, repeated requests,
  both voice modes, non-default-assistant device state.

## G10 — MCP: bidirectional

**Status:** PARTIAL. The inherited MCP **server** exists (`lib/mcp/`, `McpHttpServer.kt`,
`McpServerModule.kt`; design `docs/superpowers/specs/2026-07-07-vesta-mcp-server-design.md`,
ADR-017). It is off by default and **remains disabled**; its end-to-end connectivity has never
been tested (1207 outstanding item). No MCP **client** exists.
**Related:** ROADMAP "MCP: bidirectional (server and client)" (the requirements; this entry
only stages them); BUGS #86.

**Objective.** The app (LODNARB after G01) can act as an MCP **server** that exposes only
explicitly authorized capabilities to external clients, and as an MCP **client** that consumes
tools from external MCP servers through the existing orchestration, routing and guard path.
The two roles are independently configurable and both disabled by default.

**Non-goals (whole goal).**
- Bridging external MCP tools to inbound MCP clients. Never automatic; it would need its own
  explicit permission and its own goal.
- Letting the router propose MCP tools: the router's canonical tool surface is fixed
  (CLAUDE.md §8).
- Sending tools to a ChatGPT-plan thread (that lane sends no tools; changing it is G18).
- TLS, mDNS discovery, a cloud relay (later hardening; record separately if wanted).

**Milestones.** Each is independently testable and gets its own branch.

| Milestone | Content | Depends on | Branch |
|---|---|---|---|
| **S1 Security foundation** | Threat model; capability and permission model shared by both roles; credentials (inbound tokens, outbound client credentials) in the Keystore-backed secret store (`VestaSecretStore` pattern), never plain SQLite; `redactSecrets` coverage for every new log/export path; audit records for inbound calls and outbound tool calls; external tool output treated as untrusted data (prompt injection) | — | `mcp-security-foundation` |
| **SV1 Server redesign** | The approved ROADMAP redesign: configurable port with availability check, per-client revocable/rotatable tokens, client-neutral connection info, guided setup examples for supported cloud and local clients, USB `adb forward`, loopback default, LAN opt-in stating plain HTTP | S1, G01 (names in examples) | `mcp-server-redesign` |
| **SV2 Server capability authorization** | Per-client grants of which local tools/data are exposed (read-only first); integration with profiles and privacy policy; inbound action tools only with on-device confirmation (separate approval) | SV1, G11-M1 | `mcp-server-capabilities` |
| **CL1 Client server registry** | Add/remove external MCP servers (Streamable HTTP; stdio is not available on Android), per-server enable, credentials in the secret store, local vs remote network class, offline behavior (unreachable server → its tools are absent, never blocking), guided setup examples for supported cloud and local servers | S1 | `mcp-client-registry` |
| **CL2 Client tool permissions** | Discovery and schema validation; per-tool allow/ask/deny (deny by default); per-profile and privacy-policy scoping (which threads/profiles may use a tool, what data may leave the device); stored catalog snapshot. **Notifications (D-P1):** a server's returned data may only *propose* a notification; LODNARB evaluates it under the profile/permission policy and builds and delivers it locally. No server gets a push channel or notification authority, in any profile or preset | CL1, G11-M1 | `mcp-client-permissions` |
| **CL3 Client orchestration** | Dynamically generated system-prompt tool catalog (see D-M2); calls through output classification → validation → grounding/admission → confirmation → dispatch with provenance; tool-loop bounds; provider-routing rules (local model vs frontier threads); diagnostics provenance | CL2 | `mcp-client-orchestration` |
| **A Acceptance** | Server: physical connectivity from at least one desktop client over USB and over LAN, token revoke/rotate. Client: one local (LAN) and one cloud server; offline behavior; permission refusals; confirmation of a consequential tool | per milestone | — |

**Outstanding decisions (owner).**
- **D-M1 Outbound network policy.** CLAUDE.md §19 says a default build's only outbound request
  is a user-picked model download. A user-configured remote MCP server is an opt-in outbound
  connection like ChatGPT plan. Confirm that reading, and whether remote (internet) servers are
  allowed at all or only loopback/LAN.
- **D-M2 Tool catalog vs KV stability.** CLAUDE.md §7 requires a static system prompt.
  Proposed: the catalog is a deterministic, sorted function of the *configuration*
  (enabled servers × permitted tools × profile), changes only when that configuration changes,
  and each change is an accepted re-prefill. It never varies per turn or with server
  reachability (an unreachable tool is refused at call time rather than removed from the
  prompt). Needs approval.
- **D-M3 Confirmation default** for client tools that the server marks read-only vs everything
  else (proposed: everything not marked read-only asks).
- **D-M4 Frontier threads.** Whether external MCP tools may ever be offered on a frontier
  (cloud model) thread; proposed: no, until G18 designs it.
- **D-M5 Inbound action tools.** Whether inbound clients may invoke consequential actions at
  all (the current slice is read-only), and the on-phone confirmation UX if so.
- **D-M6 Current server UI.** Leave the inherited server's toggle visible (off by default) or
  hide it until SV1 lands.
- **D-M7 Supported clients** for guided setup examples (for example Claude Code, Claude
  Desktop, Cursor; for the client role, which cloud and local servers).

## G11 — Execution pipeline and profiles

**Status:** PARTIAL (per-thread model override implemented 2026-10-19). **Branch:**
`profile-tool-policy` (M1). **Related:** ROADMAP "Per-chat customization", "Editable system
prompt", "Editable pre-model routing layer", "Editable post-model layer", "Deterministic
calculator (lock-screen eligible)", "Role-aware model selection".

- **Scope:** **M1 tool-policy model** (which tools a profile/thread may use, the shape MCP
  CL2/SV2 plug into); M2 editable persona/system-prompt layer separated from internal
  tool/safety rules; M3 per-chat profile; M4 editable pre/post layers; M5 calculator; M6 roles.
- **Decision:** what "user profile" means (per-chat profile vs account profile; the ChatGPT
  account profiles are a different thing) and whether M1 is global-only first.
- **Invariant (D-P1, 2026-12-06):** no profile, preset or policy can enable remote push. A
  notification is always built and delivered locally, after the profile and permission policy
  evaluates whatever an integration returned.
- **Acceptance:** policy unit tests; prompt-stability tests for M2; physical per-thread policy.
- **Execution policy track G11-EP (PLANNED 2026-12-06; owner requirements; not started).**
  Modes: assistant-first (today's behaviour, default), conversation-first, fiction (no implicit
  real-world actions), and conversation-only (no real-world execution). They are inherited
  global → profile → thread, with a per-thread override column, and enforced in host code:
  - before deterministic interception;
  - at authority issuance;
  - in the router lane;
  - at orchestrator admission;
  - at `dispatchToolCall`.

  An explicit `/do` invocation is allowed in fiction. The policy only narrows. It must
  eventually cover custom rules, Tasker, MCP and provider handoff. It reuses the lock-policy
  ladder, the routing-override column and the frontier overlay. Sequence:
  - #119 first (fixed in source 2026-12-07);
  - EP1 policy core;
  - EP2 enforcement and test matrix;
  - EP3 per-thread override;
  - EP4 explicit invocation;
  - EP5 profiles;
  - EP6 integrations.

  Decisions E-1…E-6. Document: `docs/investigations/2026-12-06-execution-policy.md`.

**Recorded from the 1212 round-2 test (2026-12-06; not implemented in G01; BUGS "Physical acceptance of build 1212"):** per-capability lock-screen permissions (deterministic time/date and others) are a policy requirement shared with G08; see G08.

## G12 — Router lifecycle to production

**Status:** PARTIAL. Phase 1 session gate merged (`39f187e`); Phase 2A native safety committed
(`dc415af` (pre-rewrite `8986441`)) and carried in the SDK 58 line; on build 1202 the developer lifecycle passed and
production host control was DEFERRED. **Related:** BUGS #82 (FunctionGemma timeouts, do not
just raise the timeout), #22, #23, #24; handoff "Router lifecycle" (Phase 2 prerequisites
1–7); ROADMAP "Router model artifact, training and release contract" subsections;
`docs/router-*.md` (note: `router-backends.md` §2f/§6 are stale for FunctionGemma).

- **Milestones:** 2A device validation (`RouterEngineDeviceTest`, arm64 FunctionGemma
  serialization, `prepareSession`, host-control identity); **P2** `router-model-install`
  (import/verify/activate UI, readiness, warm-up calling `prepareSelected`, resumable router
  download reusing existing download machinery); **P3** `router-provenance-identity`; **P4**
  physical acceptance; then the router-mediated action (BLOCKED until P4); bundled baseline
  model once a trained artifact exists; on-device A/B (blocked by `docs/router-evaluation.md`
  §8).
- **Decision:** whether P2 proceeds before any trained Vesta router model exists (today only
  stock Needle 3 and an experimental FunctionGemma r2e2).
- **End-user installation requirements (owner, 2026-12-05; recorded, not implemented in G01):**
  P2 must install both Needle and FunctionGemma in-app with no ADB, developer screen or manual
  filesystem step; official models come from the independent `vesta-router` repository
  (possibly versioned release assets); evaluate prepackaged models (size, redistribution
  licence); SAF import of the user's own compatible artifacts; consider user-configurable
  repositories/URLs; show identity, version, source, size, compatibility, integrity and
  status; progress, cancel, retry, update, remove; verify before admission; reuse the planned
  lifecycle and private storage; never download without the user's authorization. Full list:
  ROADMAP "End-user router model installation". Motivated by BUGS #99.
- **Clarification handling setting (PLANNED, recorded 2026-12-07; after P4):**
  - *Ask directly* versus *Consult selected router first*. With the second, when deterministic
    interpretation is incomplete, the router interprets the original request and the
    unresolved parameters before LODNARB asks.
  - Kept unchanged: deterministic fast paths for fully resolved commands; parser-owned
    authority; host-owned validation and time calculation; all execution safeguards; and
    fallback to the parser's clarification whenever the router is unavailable or its proposal
    fails a check.
  - To assess at start: the policy-version and inference-contract impact. The default is an
    owner decision.
  - Spec: ROADMAP "Clarification handling setting".
- **Acceptance:** per `docs/router-evaluation.md` and the handoff prerequisites; physical on
  arm64.

**Recorded from the 1212 round-2 test (2026-12-06; not implemented in G01; BUGS "Physical acceptance of build 1212"):** both router engines pass the standalone Spike tests (Needle and FunctionGemma 25/25) while ordinary chat reports `ERR_SESSION_NOT_READY`, the designed fail-closed result with no prepared production session. Keep standalone inference and the production session lifecycle as separate facts; the lifecycle is this goal's.

## G13 — Router diagnostics export

**Status:** NOT STARTED. **Branch:** `router-diagnostics-export`. **Related:** ROADMAP "Router
diagnostics in the full diagnostic export"; BUGS #82. Developer-spike fields can start
independently; production fields depend on G12 P2. Bounded, privacy-first, survives `:router`
death.

## G14 — Scheduling and time

**Status:** PARTIAL. **Branches:** `scheduling-time-correctness`, `relative-time-scheduling`.
**Related:** BUGS #5, #26a, #26b, #27, #30, #37, #4, #19, #127, #128; ROADMAP "Relative-time
scheduling", "Demand-driven current-time tool use"; `docs/router-temporal-rules.md`.

- **Relative-time scheduling (recorded 2026-12-07, NOT STARTED):** relative alarms, timers,
  reminders and calendar events computed locally and anchored to the original request's
  timestamp, never recalculated after confirmation or transfer; alarm and timer kept distinct;
  elapsed targets, midnight rollover, timezone change, DST and Android's limits (#127). The
  next-occurrence caveat is shown only when true, from one shared check that the routed and
  model paths also use (#128 with #26b; wording per #123). Requirements: ROADMAP "Relative-time
  scheduling". Owner decision 2026-12-07: confirmation stays required when *Confirm actions* is on.
  **Reconciled with G12's clarification setting:**
  - the parser handles only a bounded common grammar of relative forms as a fast path;
  - long-tail phrasing goes to the router (*Consult selected router first*) or to the parser's
    clarification;
  - the host owns anchor and target arithmetic in one shared function. The parser does not
    duplicate the router's natural-language interpretation.
  - Soft dependency: the router-assisted part of G14 needs G12 P4.
- **Non-goals:**
  - changing the `[Time context: …]` rendering (KV invariant);
  - the spoken clock forms of the 1212 incident (#111, #112) are **G23**, because they are
    fixed and retested together with the assistant follow-up path;
  - time/date **presentation** preferences, which moved to **G27** (formerly G14's
    `time-format-setting`).
- **Decision:** whether fixing #26a/#30 widens grounding evidence (that would bump
  `ROUTER_ADMISSION_POLICY_VERSION`).
- **Acceptance:** parser/grounding tests EN+IT; physical spoken/written time answers.

## G15 — Model management and resources

**Status:** PARTIAL. **Branch:** `model-download-resume` (M1). **Related:** BUGS #18, #21,
#50, #51, #52; ROADMAP "Resumable model downloads", "Generic Unload button in Settings",
"Explicit reload/loading state", "Advanced GGUF Runtime Tuning", "Broaden local model / bundle
import", "Resource instrumentation & capacity", "Broader capability metadata"; 1207
outstanding physical tests: embedding-model release, download retry/cancellation.

- **Scope:** M1 resumable verified downloads; M2 Unload button and reload state; M3 engine debt
  #50–#52; M4 resource instrumentation; M5 capability metadata; M6 GGUF tuning and import.
- **Acceptance:** download/integrity tests (fail-closed); physical interrupted multi-GB
  download, retry, cancel, embedding release under memory pressure.

**Recorded from the 1212 round-2 test (2026-12-06; not implemented in G01; BUGS "Physical acceptance of build 1212"):** plan, with G22, an on-device Hugging Face GGUF browser and acquisition workflow that ordinary users can use without a computer, ADB or developer-only import screens.

## G16 — Memory v2

**Status:** NOT STARTED. **Branch:** `memory-v2-admission`. **Related:** BUGS #2, #8, #9, #10;
ROADMAP "Memory system v2", "Memory management extensions". Not to be done opportunistically
(CLAUDE.md §16). Profile scoping waits for G11.

## G17 — Context, composer and failure UX

**Status:** NOT STARTED. **Branch:** `context-aware-composer`. **Related:** BUGS #13, #14,
#15; ROADMAP "Context-aware composer", "Oversized-paste handoff", "Preserve partial output on
failure", "Rolling conversation summarization", "Exact prior-message retrieval".
History-window and summary changes are prompt-stability changes.

## G18 — Frontier providers follow-ups

**Status:** PARTIAL (catalog, handoff, ChatGPT plan A+B accepted). **Branch:**
`frontier-escalation-consent`. **Related:** ROADMAP "Frontier provider routing" PLANNED list;
`docs/chatgpt-plan-oauth.md` §9; handoff deferred items (custom-provider **Save model** form
raw validation text; compact producer debug truncation in short bubbles). Escalation is never
automatic by default.

## G19 — Publication and lineage

**Status:** DECISION ONLY; no agent action without explicit authorization.
- Nothing since the 2026-10 integration work has been pushed. `main` (`3d59c9c`) is an older
  lineage that does not contain the integration line.
- Decisions: when to push `integration-2026-10-25`; whether `main` is fast-forwarded,
  merged or retired; the GitHub rename (D-R9); the companion router repo.
- Constraints: preserve history and fork ancestry; no force-push; keep the `upstream` remote.
- **M1 Distribution-aware update discovery (PLANNED 2026-12-06; owner: plan only, do not
  implement).** ROADMAP "Distribution-aware update discovery". A distribution-channel build
  input independent of signing mode and feature profile; GitHub/APK builds may check public
  GitHub Releases for a newer compatible version, opt-in and off by default, with a
  configurable frequency, release notes and installed/available version comparison;
  acquisition only by explicit user action (no automatic download, no silent install); store
  builds delegate to the store and contain no GitHub check. Any "update available"
  notification is local (**cross-reference G25**, D-P1): no push, device registration,
  telemetry or automatic reporting. Guards: signing compatibility, application identity,
  feature-profile compatibility, downgrade protection. **Depends on:** G25-M1 (the local
  notification module), G19 publication decisions (the official release repository).
  **Proposed branch:** `update-discovery`.

## G20 — Deferred directions (PARKED)

Not scheduled; each needs owner approval to become a goal: vision/image input, web/search,
RAG retrieval beyond the brute-force scan, router model training (in `vesta-router`, outside
this repo), iOS port and Mac Hub (parked), encryption at rest.

## G21 — User-customizable visual theming

**Status:** NOT STARTED. **Architecture for review (2026-12-06):**
`docs/theme-architecture.md`: typed semantic tokens, light (mist `#EAF1EF`) and dark presets,
validated overrides, reactive resolution, native access before JS, staged plan T1–T5.
**Owner decisions T-1…T-4 (2026-12-06):** follow the system appearance by default with explicit
Light/Dark overrides (effective from T4); white bordered assistant bubbles; mist splash if it
integrates cleanly (offline check passed, physical at T4); success `#36704F`. The live
miniature interface preview stays a requirement (T5). T1 starts after the owner reviews the
document. The owner approved the palette and asked for the foundation to be brought
forward. The advanced editor is not to be built yet. Future goal, added 2026-12-02 at the owner's request; it must not
delay G01. **Related:** ROADMAP "User-customizable visual theming"; ROADMAP "Mostly transparent
assistant background" (G08) and "Compact chat-bar widget" (G09) are surfaces it will theme.
**Proposed branches:** `theme-tokens-runtime` (M1), then one branch per later milestone.

**Current state (inspected at `d777de6`).** A single static palette, `apps/mobile/lib/theme.ts`
(`colors`, ~99 lines, light only, imported by ~32 screens/components). Roughly 15 inline color
literals remain in `app/` and `components/`. The widget has its own Android resources
(`native/android/src/main/res/values/widget_colors.xml`, drawables). `app.json` fixes
`userInterfaceStyle: "light"` and the splash/adaptive-icon background. Nothing is
user-configurable and the palette cannot change at runtime.

**Objective.** Every application-owned visual element draws from configurable theme
properties, which the user can choose from presets or override individually, with live preview
and advisory readability checks.

**Scope (milestones).**
- **M1 Runtime theme tokens.** A semantic token set (surfaces, text, accents, semantic states,
  bubbles, overlay scrim, borders, controls) supplied at runtime instead of the static import;
  migrate the existing `colors` consumers and the inline literals; a guard test that flags new
  hardcoded colors outside the theme module (with an allowlist).
- **M2 Presets.** Basic built-in presets (for example the current light palette, a dark
  preset, a high-contrast preset) and a "follow system" light/dark choice.
- **M3 Advanced overrides.** Individual color and opacity overrides per token, layered over a
  preset (preset → user override, the same "absent key = inherit" idea the frontier catalog
  uses); reset per token and for the whole theme.
- **M4 Surface coverage.** Chat (bubbles, Markdown, code, confirmation cards, producer/debug
  details), assistant overlay (card, scrim/transparency with G08), navigation and headers,
  controls (buttons, switches, inputs, sliders), diagnostics screens, settings, and the widget
  (Android resources/RemoteViews: only the colors RemoteViews can apply, refreshed on theme
  change).
- **M5 Theme management.** Duplicate, rename, reset, import and export (a versioned, validated
  JSON document holding no secrets and no device data; an invalid or newer-version file is
  refused with a reason, never half-applied); live preview before applying.
- **M6 Per-profile themes (optional).** A profile or thread may name a theme; depends on G11's
  profile model.
- **M7 Readability.** Advisory contrast warnings (WCAG-style contrast ratio for text/background
  pairs, low opacity over busy backgrounds) shown in the editor. **Advisory only:** they never
  block saving a theme.
- **M8 Android-controlled surfaces.** A document (in this goal's subsystem doc) listing what
  the app cannot fully theme and why: system status and navigation bars beyond what the
  platform allows, the splash screen (fixed at build time in `app.json`), the launcher icon and
  adaptive icon, notifications and their channels, system dialogs (permissions, role picker,
  share sheet, keyboard), the lock screen and the default-assistant system UI, Material You
  dynamic color where the OS owns it, and widget limits imposed by RemoteViews and launchers.

**Non-goals.**
- Changing layout, typography scale or component structure (could be a later goal).
- Replacing brand artwork (G01 owns identity assets).
- Any theme state entering prompts, diagnostics provenance or model context.
- Downloading themes from a network catalog (offline-first; import is from a local file).

**Dependencies.** G01 soft (brand palette and assets settle first; the rebrand also renames the
"Vesta Design System" header in `lib/theme.ts`); G11 for M6; coordinates with G08/G09 so new
overlay and widget work uses tokens.

**Outstanding decisions (owner).**
- **D-T1** Preset list and whether "follow system" dark mode ships in M2.
- **D-T2** Whether per-profile themes (M6) are wanted at all, and whether a thread-level theme
  is allowed.
- **D-T3** Whether Android 12+ dynamic color (Material You) is offered as a preset source.
- **D-T4** Theme export format name/extension and whether it may embed images (proposed: no
  images, colors and opacities only).

**Acceptance.**
- **Automated:** token resolution and override-layering unit tests; import/export validation
  tests (malformed, wrong version, unknown keys); contrast computation tests; the
  hardcoded-color guard; screen snapshot or render tests for representative surfaces under at
  least two presets.
- **Physical:** switch presets live across chat, overlay (including over another app),
  navigation, controls, diagnostics and the widget; an override with reduced opacity; export,
  re-import, duplicate and reset; a low-contrast override shows a warning and still saves;
  follow-system light/dark switching; EN and IT labels in the editor.

---

## G22 — GenieX llama.cpp lane for ordinary users

**Status:** **M1 IMPLEMENTED 2026-12-08; physically working on APK 1219** (2026-12-10: registration and GenieX GPU inference; acceptance rows C, D, G outstanding). **M2 PLANNED 2026-12-10**, awaiting owner decisions. Recorded 2026-12-05 from the build-1210 physical round. **Branch:**
`geniex-gguf-lane` (`.worktrees/ln`, from `scheduling-intent-admission` at `125f8ce`). **Related:** BUGS #103; ROADMAP "GenieX llama.cpp lane for ordinary
users", "Broaden local model / bundle import" (G15 M6).

**Objective.** A fresh user can get a GGUF onto the GenieX llama.cpp lane and choose its compute
unit (CPU, GPU/OpenCL, HTP, hybrid) the way build 1094 did, without `adb` or the Diagnostics
harness. Present the fastest practical compatible local options without silently substituting
a lane or claiming unverified acceleration.

**Scope.** Discovery/download/SAF import of GenieX-compatible GGUFs; registration through the
existing GenieX model manager import (`importGenieXGguf`, LOCALFS); quantization read from GGUF
metadata (`general.file_type`) instead of the filename; for a compatible artifact, an explicit
choice of ordinary llama.cpp vs GenieX llama.cpp; the existing per-model compute selector;
structurally compatible lanes offered as experimental before any success on the device.

**Catalog (from the #104 audit).** Every built-in GGUF entry is Q4_K_M on llama.rn CPU
(`gpuLayers: 0`), and nothing offers a GenieX lane before or after download. In scope:
- each catalog entry declares the lanes its artifact is structurally compatible with;
- Hexagon-supported quant variants (Q4_0 etc.) where HTP is offered;
- the user chooses the runtime/lane at download time, and can change it afterwards on the
  installed row (an alternate registration of the same bytes, not a silent move of
  `InstalledModel.backend`);
- whether the llama.rn lane should ever use GPU layers is a decision to record here. It is
  not assumed.

**Non-goals.** Qualcomm Hub chipset expansion (G03); new runtimes; changing evidence or
attestation rules; automatic lane switching.

**Dependencies.** None hard; G15 M6 import UX is related.

**Acceptance.** Unit tests for metadata-based compatibility and registration; physical on the
owner's device: download or import, choose GenieX, run CPU, GPU, HTP and hybrid, each labelled
by what actually ran, and per-thread selection as on build 1094.

**Recorded from the 1212 round-2 test (2026-12-06; not implemented in G01; BUGS "Physical acceptance of build 1212"):** every ordinarily downloadable model available to the owner registered for CPU execution; GenieX is present but no eligible accelerated model is registered, so accelerated GenieX inference is physically untested on 1212. Ordinary on-device acquisition and runtime selection belong here (#103, #104), with the HF browser planned with G15.

**Investigation 2026-12-08** (`docs/investigations/2026-12-08-accelerated-inference-and-performance.md`
§4); **owner top priority.**

**Findings:**
- **Runtime:** 1215 carries the GenieX llama.cpp plugin and `libggml-opencl` / `-hexagon` /
  `-htp-v81`.
- **Q4_0:** GPU, HTP and hybrid have run before (Vesta line, HiFi Q4_0, 2026-10-05). GPU first
  turn: TTFT 7.18 s, prefill 244 tok/s, decode 18.2 tok/s.
- **Q4_K_M** (the catalog): GPU is plausible but has never run; HTP is not applicable.
- **Installed bytes cannot be reused today:**
  - the only GenieX registration is the developer import, which takes a Q4_0-named file from
    `geniex-spike/` and copies it through the manager's LOCALFS import;
  - native `loadLlamaCpp` loads by manager name only, although the SDK's `LlmCreateInput` takes
    a path.
- **The "recent GenieX load failure"** is not recorded anywhere in the repository. The owner's
  error text or export is needed.
- **GPU can be tested on 1215 now** with a Q4_0 GGUF and ADB (§4.3).

**G22-M1, the shortest path to GPU for an installed GGUF:**
1. a GGUF `general.file_type` reader;
2. a native path load for the llama.cpp lane, restricted to app-private model files (needs an
   APK);
3. an alternate `geniex_llama_cpp` row sharing the bytes, with deletion protected by a
   reference check (migration);
4. the existing compute selector, with HTP and hybrid only for Hexagon quants, EXPERIMENTAL until
   evidence, and labels from what ran.

**M1 as implemented (2026-12-08):** `docs/reports/2026-12-08-g22-m1-implementation.md`. The
registration is "Run with GenieX (experimental)" on an installed `llama_cpp` GGUF row; the
path contract is in `docs/NPU-BACKEND.md` §6. Acceptance: the physical checklist
`docs/reports/2026-12-08-g22-m1-physical-checklist.md` on an APK from this branch. **1218** (`ecb6b2c` (pre-rewrite `c0bbcd9`)) failed A1: the action was drawn only for
Installed-section rows, never on catalog cards (BUGS #132); fixed in source 2026-12-09.
**1219** (`01a386a`, 2026-12-10): #132 physically corrected. The installed Q4_K_M was registered
for GenieX GPU without download and answered: `loadSource: registry-path`, GPUOpenCL bound,
`n_gpu_layers=-1`, durable GPU evidence, session reuse. Observed turns: CPU 51022 ms, GPU first
8304 ms, GPU warm 2441 ms (latency, not a benchmark; `computeAttested: false`). Not accepted
until checklist C, D and G pass (BUGS "G22-M1 physical results on 0.4.1.1219").

**Further M1 results on 1219 (owner, 2026-12-10):** GenieX CPU inference, CPU↔GPU switching,
return to the llama.rn row and back, restart with GPU selected, and per-thread compute routing
confirmed. Model processing: GenieX CPU 28.453 s, GenieX GPU 9.601 s, llama.rn CPU 66.014 s,
GPU again 10.985 s, warm GPU 4.126 s, GPU after restart 10.718 s (observations). Deletion
safety (G1–G5) still untested. Returning to a thread once showed an empty conversation (BUGS
#133, a separate navigation/history-loading defect).

**G22-M2 (implemented in source 2026-12-10; D-M2-1…5 approved as recommended):**
`docs/investigations/2026-12-10-g22-m2-plan.md`; `docs/reports/2026-12-10-g22-m2-implementation.md`.
- a strict Q4_0 catalog entry for Qwen3 4B Instruct 2507: the exact file, its published
  SHA-256, and metadata that must declare Q4_0;
- catalog cards own rows by file, metadata quantization and provenance, never by repository
  alone; ambiguous rows stay under Installed (`lib/models/catalog-identity.ts`);
- an explicit runtime/compute choice at download, with no preselection; GenieX reuses M1's
  registration after the row is verified, and an interrupted registration is never resumed
  automatically;
- the same four-unit chooser for M1's "Run with GenieX".

No native change and no evidence or attestation change. Physical acceptance:
`docs/reports/2026-12-10-g22-m2-physical-checklist.md`, which needs one Q4_0 download and no
deletion. Not included: the thread model bar (#134, cannot be isolated cleanly; a separate
scoped correction).

**Then:**
- **G03;**
- **the shared G15/G22 HF browser.**

---

## G23 — Assistant interaction reliability

**Status:** IMPLEMENTED in source 2026-12-06 on `rebrand-lodnarb` (owner decision D-A1), as its
own commit after G24-M1. M1–M3 done, including D-A2 (confirm cards carry the proposal
unexecuted for a fresh confirmation) and D-A3 (spoken "open chat"); D-A4 done
(`ROUTER_ADMISSION_POLICY_VERSION` 2). Physical retest outstanding (needs an owner-authorized
APK). The lock-screen Open chat path is unchanged (non-goal). **Proposed branch (superseded by
D-A1):** `assist-clarification-reliability`. **Related:** BUGS #110, #111, #112, #113; report
`docs/investigations/2026-12-06-assistant-reliability-diagnostics-privacy.md` §1–§2.

**1214 follow-up fixed in source 2026-12-07** on `scheduling-intent-admission` (own commit after
the G24 corrections):
- #123: one action-lifecycle vocabulary (`lib/orchestrator/action-wording.ts`). Cards ask,
  completion is worded only from a successful result, failures carry their reason and declines
  say nothing was done. It covers deterministic, router and model routes, thread chat, the
  assistant, Open chat and the metadata line, in EN and IT. Confirmation, admission and
  grounding are unchanged.
- #122: the metadata line wraps outcomes and refusals; only the model name and metrics are
  bounded; the screen reader hears the full summary.

Report: `docs/reports/2026-12-07-g23-action-wording.md`; acceptance: checklist §E‴ on the next
APK. #121 and #128 (G14) remain open.

- **Objective:**
  - a spoken alarm/timer/reminder clarification is completed deterministically by any common
    spoken time form;
  - Open chat always takes the user into LODNARB, with this invocation's exact interaction or
    an explained new chat.
- **Scope:**
  - M1, parser:
    - compact clocks (`701 pm`, `1230 am`, anchored `1901`);
    - `oh`/`o` minutes;
    - an `unreadable-time` clarification;
    - grounding agreement (D-A4);
    - EN and IT.
  - M2, the assist store: keep the parser's `SchedulingClarification` and complete follow-ups
    through `answerClarification` (thread chat's path); an unreadable time reply re-asks and
    never falls to the model.
  - M3, Open chat: navigation separated from transfer eligibility, per the report's matrix
    (clarification written and re-held per conversation; truthful failure; new empty chat with
    an explanation; D-A2 for confirm cards; D-A3 for a spoken command).
- **Non-goals:**
  - the lock-screen Open chat path (follow-up);
  - router or model changes; G24's logging (only its M1 events are used);
  - changes to ownership, cancellation or duplicate-dispatch rules.
- **Dependencies:** D-A1 (base branch); G24-M1 (soft: evidence for the physical retest).
- **Acceptance:**
  - parser tables in both languages;
  - assist integration tests with the **real** parser (`set an alarm` + `7 o'clock`;
    `for 701 p.m.`; unreadable → re-ask, no model);
  - Open chat tests for every matrix row, plus a stale tap and `not_owner`;
  - tsc and full Jest.
  - Physical: the incident's exact utterances; `seven oh one PM`; Open chat from clarify,
    failed and done cards; Done/Back/Home unchanged. Full list:
    `docs/reports/2026-12-06-round3-physical-checklist.md` (sections B–E).
- **#118 (1212 pre-upgrade finding): FIXED IN SOURCE 2026-12-06.** "Set an alarm for 1001 pm"
  → question → "1001 pm" → "You didn't ask for an alarm…".
  - Investigation: the deterministic turns were in the model's input. The sentence was LODNARB's
    refusal; on 1212 the parser could not read the time, so there was no authority. G23 reads
    both utterances with no model.
  - Correction: the wording comes from the rejection evidence (`unanswered-question`,
    `other-family`, `withheld`, `no-request`), and the decision is unchanged. A denied
    permission is a classified dispatch failure. The producer record and compact line show that
    LODNARB wrote the refusal while the model's metrics are kept. The refusal rule, basis and
    dispatch outcome go into the diagnostic evidence.
  - Tests: `deterministic-model-transition.test.ts`, `admission.test.ts`, producer format and
    line tests.
- **#119 (intent admission): FIXED IN SOURCE 2026-12-07** (owner decision E-1), pre-existing.
  - Branch `scheduling-intent-admission`, created in the existing `.worktrees/ln` from
    `rebrand-lodnarb` at `b5bceab` (all rebrand, G23, G24-M1 and versioning corrections
    included). `rebrand-lodnarb` itself is unchanged at `b5bceab`. Not merged, not pushed.
  - `asksForScheduling` (`lib/scheduling/parse.ts`): a family is read only from a clause
    phrased as a request (imperative, desire, or verbless nominal command), outside quotations.
    Statements, stories, quotations and bare nouns are conversation with no authority and no
    clarification; "an alarm" is no longer 13:00; correction-shaped answers ("Actually, make it
    8 PM") complete the pending question; the router lane no longer dispatches a scheduling
    proposal on an utterance that does not ask for one.
  - The 26 former `it.failing` defects are ordinary regression tests; dispatch-level tests on
    thread chat, the assistant surface and the router lane check that no native call is made.
  - `ROUTER_ADMISSION_POLICY_VERSION` unchanged (2): new refusals only (reasoning in
    `lib/guards/admission-policy.ts`).
  - Acceptance: round-3 checklist §E′ (now required, no longer waived).
- **#120 fixed in source (2026-12-07, `scheduling-intent-admission`):** cause: `isQuestion` ran
  before #119's gate, so "can you …" / any "?" was declined first. A polite frame (EN/IT) is now
  read as the command it stands for, with or without "?"; capability questions ("can you set
  alarms?"), hypotheticals and reported speech ("she asked, can you …", with or without the
  comma) are not requests. Router lane stricter (same gate); policy version stays 2. Acceptance:
  round-3 checklist §E″. Report Part 6.
- **#121 (open, pre-existing, cosmetic):** a label can absorb the opening words ("hey, set an
  alarm for 7" → "hey"). Recorded only.
- **Execution policy (PLANNED, G11-EP):** the owner's 1212 finding "wake me up in the afternoon,
  babe" is context-dependent, so it is handled by a conversation/profile execution policy, not
  the parser. Plan and sequence: `docs/investigations/2026-12-06-execution-policy.md`. Optional
  action suggestions (a dismissible "Set an actual alarm?" chip; no pending state, no extra model
  call, a tap is explicit invocation) are planned there as §10 / EP4b, decision E-7.

## G24 — Local diagnostic event log

**Status:** M1 IMPLEMENTED in source 2026-12-06 on `rebrand-lodnarb` (`814ac13`): migration 20
`diagnostic_events`, assistant events, Diagnostics controls (on/off, 24 h content opt-in,
reproduction marker, Clear), export section, #115 fixed. M2+ NOT STARTED. Persistence across restart **confirmed on 0.4.1.1214** (2026-12-07: the same ten
events before and after restart, different process IDs). **1214 corrections fixed in source
2026-12-07** on `scheduling-intent-admission` (targeted expansion, not the whole M2–M4 backlog):
- #126: one diagnostic privacy rule (`lib/diagnostics/privacy-policy.ts`), applied at capture
  by every store. The turn trace keeps no words without the expiring opt-in. Opt-out and expiry
  purge every store. Logging off records nothing new. Clear leaves chat history alone.
- #124: `process_start` is written at app init, including for an export straight after a
  restart; a late start is flagged `enabledLater`.
- #125: thread-chat turn, deterministic, router, model, proposal, confirmation, dispatch and end
  events, correlated by conversation, turn and action ids.

Report: `docs/reports/2026-12-07-g24-diagnostic-privacy.md`. Acceptance is checklist F′ on the
next APK. Application-wide coverage of the other subsystems (M2–M4) remains a requirement.
**Proposed branch:** `diagnostic-event-log`.
**Related:** BUGS #114, #115; ROADMAP "Local diagnostic event log"; report §3–§4.

- **Objective:** one shared, persisted, bounded, privacy-separated local event log that makes
  every meaningful interaction diagnosable, and is on by default during development, with a
  switch to turn it off.
- **Scope:**
  - **M1:** the foundation (a migration, the writer, retention, redaction, the
    operational/content split, controls, an export section) plus assistant, scheduling,
    clarification, dispatch, Open chat and end events. This is the minimum for retesting G23.
  - **M2:** lifecycle and errors; the handoff trace moved onto it (#115).
  - **M3:** router, model, tools, permissions and alarm/timer/reminder.
  - **M4:** network metadata and privacy/profile policy decisions.
- **Non-goals:**
  - any transmission (G25);
  - truthfulness corrections to existing sections (G02);
  - router export fields (G13).
- **Acceptance:**
  - a real-SQLite migration test;
  - retention bounds;
  - a secret-shape test through every emitter;
  - logging off is a no-op with app behaviour unchanged;
  - content stays absent without the opt-in, and expires.
  - Physical: an export after a reproduction contains the correlated events across a process
    restart.

## G25 — No automatic external reporting

**Status:** NOT STARTED (dependency and APK audit done 2026-12-06). **D-P1 RESOLVED 2026-12-06:**
strictly local notifications; M1 is a separately scoped milestone, not started; removal
mechanism in `docs/investigations/2026-12-06-d-p1-local-notifications.md`, **accepted by the
owner 2026-12-06**. **Start held** until the round-3 physical validation of G23/G24-M1 passes.
**Migration requirement (owner):** preserve notification channels, user permissions, pending
reminders, timers, alarms, cancellations, reboot recovery and the foreground service, with no
duplicate delivery (document §6: a bridge release imports expo's pending reminders into a
LODNARB-owned table before the swap). **Cross-reference:** G19-M1 update discovery uses this
module for any local "update available" notification. **Proposed
branches:** `privacy-no-auto-reporting` (M1), `user-bug-report` (M2). **Related:** BUGS #116; ROADMAP
"No automatic external reporting" (a standing requirement) and "User-initiated bug
reporting"; report §5.

- **Objective:** prove, and keep proving, that no diagnostic, error or crash information
  leaves the device automatically; offer only explicit, previewed, user-initiated reporting.
- **Scope:**
  - **M1:**
    - an APK manifest allowlist in `verify-apk`;
    - a Jest static network-call allowlist;
    - the physical network tests (per-UID netstats, jobscheduler, DNS log, an
      offline → online cycle);
    - removal of FCM, Installations and datatransport (D-P1 resolved): replace
      `expo-notifications` with a LODNARB-owned local-notification module (AlarmManager,
      channels, cancellation, permissions, boot re-arm), with no push code path; guards in
      `verify-apk` (manifest denylist/allowlist, no `com/google/firebase/` or `datatransport`
      classes in dex) and a Jest dependency guard; reminders, reboot recovery, foreground
      service, alarms and timers checked physically;
    - an audit of LiteRT-LM, GenieX and the install-referrer caller.
  - **M2:** the user-initiated report flow (destination, public disclosure, optional
    attachments, preview and redaction, explicit submit, no queue).
- **Non-goals:** user-authorized network features (model downloads, ChatGPT plan), which are
  only labelled as such.
- **Acceptance:** the guards fail on a seeded violation. The physical tests show zero bytes
  for the app UID outside deliberately exercised, labelled user operations. No upload job
  after reconnecting.

## G26 — Onboarding configuration presets

**Status:** NOT STARTED (recorded 2026-12-06; do not implement yet). **Related:** ROADMAP
"Onboarding configuration presets".

- **Scope (future):**
  - Privacy First, Balanced/Hybrid and Functionality First presets that initialize
    individually editable settings;
  - not modes;
  - never consent to transmit private data;
  - never able to enable automatic reporting.
- **Dependencies:** G11 (profiles; per-profile isolation preserved), G24 (logging setting),
  G25.

## G27 — Regional formatting preferences

**Status:** NOT STARTED (recorded 2026-12-07). **Proposed branch:** `regional-formatting`.
**Related:** ROADMAP "Regional formatting preferences" (it supersedes "Configurable 12-hour /
24-hour / system time format", 2026-12-02).

- **Objective:** one shared formatting module and preference set. Its defaults come from
  Android's locale and clock settings, each preference has a user override, and every surface
  uses it: deterministic responses, confirmation cards, the assistant overlay, TTS, chat,
  notifications and widgets.
- **Scope (future):** 12/24-hour time, date formats, preferred display currency, decimal and
  number formatting, measurement units, and spoken forms that match the written ones, in EN and
  IT. Canonical internal values stay separate from presentation.
- **Non-goals:**
  - currency conversion (never silent);
  - changing the `[Time context: …]` prompt rendering (KV invariant);
  - making input parsing depend on the display preference.
- **Decisions to take at start:** milestone order (time and date first is the natural M1);
  whether model-visible text follows preferences at all.
- **Acceptance (when scoped):** formatter tables per locale and override; one test per surface
  showing it uses the shared module; a physical check of 12/24 h on cards, overlay, TTS,
  notifications and widget with the Android setting both ways.

## G28 — Optional local privacy reviewer

**Status:** NOT STARTED (recorded 2026-12-07; future direction, do not implement yet).
**Related:** ROADMAP "Optional local privacy reviewer".

- **Objective (future):** an optional on-device review of proposed actions and external data
  disclosures that adds warnings or holds.
- **Invariants:** it supplements and never replaces mandatory host-side permission, profile and
  privacy enforcement. Disabling it, or its failure, never bypasses those safeguards, and a
  failure is labelled "not reviewed", never "passed".
- **Open questions:** false positives and false negatives, failure behaviour, latency, local
  compute and engine ownership.
- **Dependencies:** G11 (profiles), G24-M4 (policy-decision events), G25 (no transmission).
- **Note:** the owner's voluntary diagnostic dumps during development help find leaks. They
  relax no requirement and authorize no automatic transmission.

## G29 — Turn and startup performance instrumentation

**Status:** NOT STARTED (planned 2026-12-08). **Branch:** `performance-instrumentation`.
**Related:** BUGS #130, #131; `docs/investigations/2026-12-08-accelerated-inference-and-performance.md`
§2.

- **Objective:** attribute every millisecond of a chat turn and of a launch to a measured phase,
  so a fix targets the real cost.
  - **A turn:** owner and lock wait, background-extraction overlap and KV eviction, prompt build
    and token composition, prefix-restore outcome, new versus cached prompt tokens, prefill,
    observed first token, decode, postprocessing.
  - **A launch:** cold or warm, first frame, composer interactive, model ready, prefix restored,
    and a breakdown of the model phase.
- **First step, no code:** read `cachedPromptTokens` and `prefillMs` from the existing 1215
  exports.
- **Also to explain (owner, 1218; BUGS "Owner performance observations on 0.4.1.1218"):** an
  8.978 s CPU-reported answer, about ten times faster than this device's usual CPU turns (not a
  baseline, not GPU evidence), and a KV reuse report of 1634 cached of 1589 prompt tokens
  (impossible as a fraction; a reporting defect).
- **Also to explain (owner, 1219, 2026-12-10):** native model initialization takes about 24 s,
  separate from inference (GenieX GPU row). KV reuse reporting still exceeds the actual prompt
  size, and the 1218 8.978 s CPU result is still unexplained.
- **Also to record and explain (owner, 1219 second report, 2026-12-10):**
  - **UI responsiveness under GPU inference:** Android animation is visibly degraded while
    GenieX GPU inference runs; keyboard dismissal takes about three slow steps. GPU contention
    with rendering is plausible, not proven. The G22-M2 checklist §E compares idle, GPU, NPU
    and hybrid runs.
  - **Background extraction reset:** after background extraction, `sessionScopeReset: true`,
    `sessionIncrementalReuse: false`, `sessionHolds: nothing`. It is not assumed to cause #133
    or the UI degradation.
  - **No broader performance overhaul in G22-M2.**
- **Non-goals:** any tuning, prompt, cache-policy or engine change. Each fix candidate is
  approved separately after the measurements.
- **Invariants:**
  - numbers and codes only, never content;
  - the diagnostic capture policy applies;
  - nothing enters the prompt or KV prefix;
  - absent stays absent;
  - an observed first-token time is labelled as observed, never as runtime TTFT.
- **Acceptance:** unit tests per field; on the device, three cold and three warm launches plus a
  two-turn CPU chat, exported and explained phase by phase.

## Cross-goal outstanding decisions (summary)

| ID | Decision | Blocks |
|---|---|---|
| D-R1…D-R10 | ~~Rebrand identity decisions~~ **Resolved 2026-12-02** (see G01 "Owner decisions"); the certificate pin (2026-12-04) and the LODNARB artwork (2026-12-05) are integrated; the backronym catalog and the #95 contacts were supplied 2026-12-06 | — |
| D-I1 | ~~Fast-forward `integration-2026-10-25` to the index commit~~ **Resolved 2026-12-02:** owner authorized the documentation-only fast-forward | — |
| D-M1…D-M7 | MCP network policy, catalog/KV rule, confirmation default, frontier threads, inbound actions, current server UI, supported clients | G10 milestones |
| #54 | Reasoning replay into history | G04-M2 |
| #85 | Quick Chat restore or remove | G09-M3 |
| G11 | Meaning of "user profile"; global-only tool policy first | G11-M1, G10-CL2 |
| G12 | Router P2 before a trained router model exists | G12-P2 |
| G19 | Push, `main` reconciliation | publication |
| D-T1…D-T4 | Theme presets, per-profile themes, dynamic color, export format | G21 milestones |
| ~~T-1…T-4~~ | **Resolved 2026-12-06:** system appearance by default with Light/Dark overrides; white bordered assistant bubbles; mist splash (conditional); success `#36704F` (`docs/theme-architecture.md` §6) | — |
| Theme doc | Owner review of `docs/theme-architecture.md` before T1 | G21-T1 |
| ~~E-1~~ | **Approved 2026-12-07:** fix #119 before the next official build. Fixed in source on `scheduling-intent-admission` | — |
| E-2…E-7 | Still pending the owner's review of the execution-policy document. Execution-policy mode names/default, explicit invocation form, fiction read-only answers, conversation-first interception, profile ceilings, and (E-7) optional action-suggestion defaults and timing (`docs/investigations/2026-12-06-execution-policy.md` §9, §10) | G11-EP |
| Round 3 | Official build **1215** done (`705a3ac` (pre-rewrite `85a9309`), archived 2026-12-08); run 2 partly reported. Finish the remaining rows of `docs/reports/2026-12-06-round3-physical-checklist.md` on 1215 | G01, G23 (incl. #119, #120), G24-M1 acceptance; G25-M1 start |
| G22-M1 rows | 1219: A1, A4, B1–B4, C1–C4, D2, F2 passed; D1 passed for routing only (#133). Run G1–G5 (deletion safety) and the unreported D3, A2/A3/A5/A6, F1, H rows | G22-M1 acceptance |
| G22-M2 APK | Authorize an official APK from `geniex-gguf-lane` for the M2 checklist (D-M2-1…5 approved 2026-12-10) | G22-M2 acceptance |
| #133, #134 | Schedule the empty-conversation investigation (#133) and the thread model bar correction (#134), each as its own scoped task | — |
| GenieX load failure | Owner to supply the build, model row and error text/export of the reported GenieX load failure (not in the repository) | G22 diagnosis |
| ~~#120~~ | **Resolved 2026-12-07 (owner brief):** admit polite requests; fixed in source on `scheduling-intent-admission` | — |
| ~~#102~~ | **Resolved 2026-12-06:** English by default until other localizations exist | — |
| ~~Backronyms~~ | **Resolved 2026-12-06:** owner supplied 59 lines | — |
| ~~D-A1~~ | **Resolved 2026-12-06:** continue on `rebrand-lodnarb`, no intermediate round-3 APK; G24-M1 then G23 as separate commits; no merge of unaccepted rebrand work | — |
| ~~D-A2~~ | **Resolved 2026-12-06:** Open chat invalidates the card's confirmation; the proposal transfers unexecuted and needs a fresh confirmation in chat. Navigation never authorizes or repeats an action | — |
| ~~D-A3~~ | **Resolved 2026-12-06:** an explicit spoken Open chat command (implemented, G23) | — |
| ~~D-A4~~ | **Resolved 2026-12-06:** policy version bumped to 2 (implemented, G23) | — |
| ~~D-P1~~ | **Resolved 2026-12-06:** strictly local notifications; remove the push stack (G25-M1, separately scoped; mechanism in `docs/investigations/2026-12-06-d-p1-local-notifications.md`) | — |
| ~~D-V1~~ | **Resolved 2026-12-06:** base version 0.4.1 (set in `app.json`); #117 resolved by era-aware verification without weakening new-APK rules | — |
| G01-V1 | RESOLVED 2026-12-06. The archive lists 9 original files (not 11, as first reported). Owner authorized copying the three never-archived 1210 outputs (`native-debug-symbols.zip`, `sdkDependencies.txt`, manifest-merger report) into a separate supplemental folder with its own checksums and provenance, and seeding an in-project Gradle home from `~/.gradle` (9.4.1 distribution + `modules-2` only). Clean `full` prebuild, Kotlin compile and 128 JVM tests passed; no build number consumed | G01 Kotlin compile (done); APK 1211 still needs owner authorization |
