# Integration: Expo SDK 58 migration + assistant overlay

## Status (2026-12-02)

- **ACCEPTED by the owner on build 1207, with qualifications** (2026-12-02). This is **19/26**
  checklist items passed with 7 outstanding, not an unconditional 26/26. The owner rated the
  outstanding items nonblocking for the migration. See "Owner acceptance (build 1207)" below.
- Merged and automated-tested on `integration-sdk58` (worktree `.worktrees/i58`). Built 1206
  (`7fd4afd`) and 1207 (`06a662f`), both full profile and clean. Not pushed.
- `integration-2026-10-25` was fast-forwarded to the accepted `integration-sdk58` HEAD after
  acceptance (user decision, 2026-12-02). Before that, it was `1f33754`. The handoff records
  the exact references.

## Topology

```text
1f33754  Merge router lifecycle Phase 1 session gate   (= integration-2026-10-25, unchanged)
 ├─ f7665d7  fix(vesta): restore assistant overlay lifecycle and provenance
 │           (assistant-overlay-dismiss-race; SDK 55, legacy allocator)
 └─ dc415af  router host-control native safety
     └─ 164f1f3 (pre-rewrite 4b3ae10) … fd0d211 (pre-rewrite 912266d)  expo-sdk58-migration (SDK 58, shared allocator, build 1202 accepted)
          └─ integration-sdk58: merge --no-ff f7665d7 + integration follow-ups
```

`main` (`3d59c9c`) is an older lineage and does not contain `1f33754`.

## Merge result

`git merge --no-ff f7665d7` onto `fd0d211` brings in the overlay commit's 47 files (+6,655/−181, 549 of those lines its handoff). The merge commit differs from `fd0d211` in 53 files, which includes the integration changes below.

There were two content conflicts:
- **`apps/mobile/plugins/with-system-actions.js`.** The only conflict was in the `module.exports`
  tail. Both sides are kept:
  - SDK 58's `registerSystemActionsPackage` and `addAppDependency`;
  - the overlay's `applyAssistInvocationHooks`.

  The rest auto-merged:
  - the overlay's `withMainActivity` import and assist-hook block;
  - SDK 58's hard-error anchors.

  Neither side warns on template drift any more.
- **`AGENT_HANDOFF.md`.** The SDK 58 side is the base. The overlay's 545-line in-progress
  section ("UNCOMMITTED … ready for APK 1115") was stale, so it was reduced to a current-state
  paragraph. The full chronology stayed in that handoff, which was later taken out of the
  repository's history (2026-12-24) and is kept locally.

`apps/mobile/app/_layout.tsx` auto-merged; tsc is clean.

## Integration changes beyond the merge

- **`AssistInvocationCoreTest` wired into Gradle.**
  - `with-system-actions.js` copies `native/android/test/*.kt` into `app/src/test/java` in
    every profile.
  - It declares `testImplementation("junit:junit:4.13.2")` through `addAppDependency`. A
    default build has no router block to borrow JUnit from.
  - The router's identical JUnit line in its own block is harmless: same coordinates.
- **SDK 58 template-anchor regression tests** (`plugins/__tests__/template-anchors.test.ts`).
  They run against the installed `expo/template.tgz` `MainActivity.kt` and check that:
  - each of the five lifecycle forwards is injected exactly once;
  - `onActivityCreated` comes immediately after `super.onCreate`;
  - the `Intent`/`Bundle` imports are present;
  - the template overrides none of the hooked methods;
  - the injection is idempotent;
  - a template drifted away from the `onCreate` anchor throws;
  - JUnit lands in the template's dependencies block.
- **`AGENTS.md`:** the Project Filesystem Boundaries section, carried over verbatim from the
  main checkout's uncommitted change. The main checkout itself was not modified.
- **Docs:**
  - BUGS #82 updated with the native-log evidence;
  - ROADMAP "Router diagnostics in the full diagnostic export" (PLANNED);
  - the acceptance classification in `docs/expo-sdk58-migration.md`.

## Automated verification (2026-12-02, `integration-sdk58` working tree)

| Check | Result |
|---|---|
| `tsc --noEmit` | clean |
| Jest, full suite | **335/335 suites, 6,377/6,377 tests** on the second run. The first run, on a cold transform cache, had 10 Jest 5 s timeouts in `app/__tests__/fallback-profile.test.tsx` and `models-activation.test.tsx`; both passed 32/32 on their own and in the second full run. These suites are not touched by the overlay. |
| Config-plugin tests (`jest plugins`) | 12/12 suites, 357/357 tests; `template-anchors` 18/18 |
| Native JVM (`:app:testDebugUnitTest`, full profile) | **128/128**, BUILD SUCCESSFUL (Gradle 9.4.1, 2 m 14 s): `AssistInvocationCoreTest` **41/41**, first run under Gradle, the same count as its standalone SDK 55 run; router **87/87**, unchanged |
| Generated `MainActivity.kt` (real SDK 58 prebuild, full profile) | all five hooks present; `onActivityCreated` follows `super.onCreate(null)` after the expo-splashscreen block; `Intent` import added |
| `npx eslint .` | 34 errors, against 33 on SDK 58 alone. **One new:** `react-hooks/purity` at `components/AssistOverlay.tsx:303` (`Date.now()` in the countdown's render). Two others only moved lines (`settings.tsx`, `AssistOverlay.tsx` set-state-in-effect). |
| Expo Doctor | 19/20. **Not from the overlay:** `expo-sdk58-migration` now gives the same result. Expo has published newer patch releases of five packages (`expo` 58.1.1, `expo-contacts`, `expo-file-system`, `expo-notifications`, `expo-router`). They were deliberately not upgraded, to keep the dependency set that build 1202 was accepted on. |
| Build numbers | **none consumed.** Prebuild, tsc, Jest, lint and `:app:testDebugUnitTest` (Gradle printed "Vesta build number unchanged: this Gradle invocation produces no app artifact") left `ledger.jsonl` and `counter.properties` byte-identical (SHA-256 `d0ab065f…` / `42b9e7fc…` before and after). Ledger entries 2, no lock left, `--status` next = **1206** |

About the new lint error: the countdown re-renders through a `useReducer` tick scheduled at
whole-second boundaries, so reading the clock during render is intended. It is correct without
the React Compiler, which is not enabled. It is a React Compiler diagnostic like the other 23,
and it was not suppressed.

## SDK 58 compatibility findings for the overlay

- **Template.** SDK 58's `MainActivity` template still has every anchor the overlay needs. The
  hooks inject and the anchor tests pass.
- **Kotlin against RN 0.88 / AGP 9.** See the JVM row above. `testDebugUnitTest` compiles the
  debug main sources, including the overlay's `AssistInvocationCore`, `VestaAssistInvocations`,
  the `SystemActionsModule` / `VestaAssistBridge` / `VestaVoiceActivity` edits and the generated
  `MainActivity`.
- **R8.**
  - The overlay's classes are covered by the existing `-keep class com.cosmico.vesta.** { *; }`.
  - It adds no reflection or JNI by name.
  - It has never run under R8 on a device. That is the physical check below.
- **Lint:** one new React Compiler diagnostic (above).

## Build numbers

- Shared state: counter 1206; ledger `adopt 1205`, `import 1117`, `allocate 1206`; **next = 1207**.
- No APK may come from a legacy-allocator tree: `f7665d7`, `router-lifecycle-native-safety`,
  `integration-2026-10-25` or `main`.
- The external `vesta-build-env` protocol and `<old worktree outside the project>` (outside the project root) are retired.
- Historical import of the external ledger (up to 1116) is a separate follow-up, not a blocker.
- Build 1202 is preserved at `.worktrees/e58/.e58-logs/build-1202/`.
  - APK SHA-256 `f9314c86…0b4b`, re-verified 2026-12-02.
  - `mapping-1202.txt` SHA-256
    `d8385a17994348ec82432ef80d770e5d6d11a21c4669b76d63b3676da2b7df54` (60,981,925 bytes).
  - `output-metadata.json`.

## Combined physical-device acceptance checklist (integration APK)

Install over 1202: same application ID and signing identity, higher versionCode, no
uninstall. Use one arm64 device. R8 is on.

**A. SDK 58 regression** (`docs/expo-sdk58-migration.md` checklist):
1. Startup and New Architecture.
2. Upgrade survival from 1202: conversations, memories, models and settings.
3. llama.cpp lane: load, stream, Stop, unload, RAG.
4. GenieX llama.cpp and QAIRT NPU lanes: load/generate, chipset, progress, cancellation,
   teardown.
5. Router runtime spot check: Needle and FunctionGemma spike Bind/Load/Init/infer and
   kill/reload. Production host control stays DEFERRED. BUGS #82 is tracked and does not gate.
6. Calendar and contacts: unambiguous, ambiguous (asks) and number.
7. Scheduling and notifications: timer, alarm, reminder on the high-importance channel.
8. Assistant surfaces: quick chat, widget, foreground-service persistence, memory-pressure
   embedding release. The overlay is covered in B.
9. MCP server: token-gated loopback.
10. ChatGPT plan sign-in, Responses streaming, Manage usage.
11. Keyboard and scrolling in the memories editor and provider forms.
12. Download retry countdown.
13. Diagnostics Build card: versionCode, commit and profile of the installed APK.

**B. Assistant overlay** (the device-validation list from `f7665d7`'s handoff, first time on
SDK 58 and R8). Use the stock Clock app, warm and cold:
1. "Set a 30 second timer":
   - the card appears with Done and Open chat, speaks, and auto-dismisses to the previous app,
     never to Vesta's chat;
   - Done and Back return immediately.
2. Open chat:
   - opens a NEW conversation with the request, the receipt chip and the debug line
     (`Deterministic · scheduling parser · set_timer · executed · router not invoked`) at the
     original time;
   - exactly one timer exists in Clock;
   - replying "thanks" sets no second timer.
3. Two invocations in quick succession: each card keeps its own result; Open chat on the
   second opens the second.
4. Native-gap probes:
   - (a) 20 fast re-invocations, with the `MainActivity` instance count shown by
     `dumpsys activity activities`;
   - (b) (a) again with "Don't keep activities" on;
   - (c) Home during the spoken result;
   - (d) Done in a task the assistant reused versus an assistant-only task;
   - (e) a launcher tap while a card is up, then Done;
   - (f) Recents after an auto-dismiss;
   - (g) a forged `ASSIST_INVOCATION` extra via `am start`, which must show nothing and finish.
5. Confirm → Cancel, and Home on a confirmation: nothing is set.
6. Result window:
   - 10 s default after speech; 5 and 60 s, surviving a restart;
   - a long utterance is never cut off;
   - "Speak answers" off gives 10 s from appearance;
   - a long scrolled answer stays up;
   - Home ends the window; the clock app's own pause does not.
7. Regression: lock-screen Open chat, unlock, provider-handoff confirm/Open chat.

**C. Overlay follow-ups never built before** (in `f7665d7`, after 1114):
1. Model-path timers (the parser declines) with no Open chat create no new conversations. Open
   chat on one creates exactly one conversation with the ✓ badge and debug line.
2. A model answer is saved with its model line (model provenance). A tap on a replaced card
   writes nothing (Open chat attribution).
3. The "Auto-dismiss in Ns" countdown:
   - appears only after speech and matches the setting;
   - resets on scrolling a short answer;
   - is gone on Done, Open chat or a new invocation;
   - TalkBack does not announce every second.

## Build 1206 (2026-12-02)

`.\scripts\build-release.ps1 -Profile full` from `.worktrees/i58` at `7fd4afd`. It needed no
integration fix.

- Script verification passed: the tree and the APK carry this run's token, profile `full`,
  build 1206 and commit `7fd4afd` (pre-rewrite `b200163`).
- Provenance: `dirty: false`; NPU on, Router on, Scheduling-only off.
- Identity: `com.cosmico.vesta` 1206 / 0.3.0. One v2 signer, cert SHA-256 `fac61745…033b9c`, the
  same as 1202.
- R8 ran. All five assistant hooks are in the shipped `MainActivity` dex, once each. The
  overlay, router, GenieX and LiteRT-LM classes keep their names in the mapping.
- CMake 3.31.6 / Ninja 1.12.1 in all 7 native projects.
- Archived at `.i58-logs/build-1206/` (gitignored):
  - APK `Vesta-1206-full-b200163-sdk58-overlay.apk`, SHA-256 `1f6dcd17…a297ff`;
  - `mapping-1206.txt`, SHA-256 `91b5398f…2413a7`.
- 1202 and its mapping were re-hashed afterwards and are unchanged.

Not blockers, but they remain open:
- lint 34 (React Compiler cleanup is a separate task);
- the five Expo patch updates;
- BUGS #82;
- router production host control;
- historical ledger import.

## Build 1207 (2026-12-03)

`.\scripts\build-release.ps1 -Profile full` from `.worktrees/i58` at `06a662f`. The fixes are in
`5814b69` plus `06a662f`, the pre-build corrections: an output limit above the presets bounded by
the remaining context, and widget delivery per request. BUILD SUCCESSFUL, exit 0.

- **Script verification passed:** "build 1207 of 06a662f5 (pre-rewrite fe5613d1)… matches profile 'full'". Generated
  and APK features both show NPU on, Router on, Scheduling-only off.
- **Provenance:** commit `06a662f`, `dirty: false`.
- **Identity:** `com.cosmico.vesta` 1207 / 0.3.0. minSdk 27, targetSdk 36, compileSdk 37,
  arm64-v8a.
- **Signing:** one v2 signer, cert SHA-256 `fac61745…033b9c`, the same as 1202 and 1206, so it
  installs over them.
- **R8** ran (`minifyReleaseWithR8`).
  - The shipped `MainActivity` dex calls each of the five `VestaAssistInvocations` hooks once.
  - ModelConfig, LlmWrapper, litertlm Engine, VestaRouterModule, NeedleNative,
    VestaAssistInvocations and AssistInvocationCore keep their names in the mapping.
  - Both widget URL builders (`VestaVoiceActivity`, `VestaQuickChatActivity`) carry `&req=` in
    the dex.
- **CMake 3.31.6 / Ninja** (from `Sdk/cmake/3.31.6`) in all 7 native projects.
- **Build numbers:** the ledger gained exactly one record, `allocate 1207` (`06a662f` (pre-rewrite `fe5613d`),
  `assembleRelease`). The shared counter and this checkout's counter are 1207, with no lock
  left. A later JVM test run left both byte-identical.
- **Tests at `06a662f`:**
  - tsc clean;
  - Jest 339/339 suites, 6,446/6,446 tests. `plugins/__tests__/build-number.test.ts` →
    "never issues one number twice across processes" failed intermittently, once in a full run
    and once in three reruns. The cause was Windows `EPERM` taking the lock file in its temp
    directory. `build-number.js` is unchanged, and the real counter and ledger were untouched.
    This is recorded as a test flake and not investigated here;
  - plugins 12/12 suites, 357 tests;
  - JVM `:app:testDebugUnitTest` on the 1207 tree 128/128;
  - lint: the one error in a touched file (`settings.tsx:316`) is pre-existing and not on a
    changed line.
- **Archived** at `.i58-logs/build-1207/` (gitignored):
  - `Vesta-1207-full-fe5613d-sdk58-overlay.apk`, 134,542,546 bytes, SHA-256
    `6bfb29f4fbe86021c66d487ded96a630ea6590a7e3a255e3232908f94a46c55b`;
  - `mapping-1207.txt`, 61,027,400 bytes, SHA-256
    `2cb67e8fd0bae43c0c6ad812c98710dcd24386458bb6bdf1eca57891587eb09a`;
  - also `output-metadata.json`, `app.config`, `SHA256SUMS`, the build and JVM logs, and the
    ledger before and after.
- 1202 and 1206, with their mappings, were re-hashed afterwards and are unchanged.

## Owner acceptance (build 1207)

Owner-reported on 2026-12-02 for build 1207 (`06a662f` (pre-rewrite `fe5613d`)):

| Area | Passed | Notes |
|---|---|---|
| Lock-screen provenance | 4/4 | BUGS #83 |
| Countdown behavior | 5/5 | |
| Output limits | 5/6 | The settings, the custom 4,096 preference and the "Cut off" notice worked. Failed: the full diagnostic export has no per-generation requested/effective limit (BUGS #88). |
| Widget | 5/8 | Navigation works on cold, warm and backgrounded launches. Voice pre-fills without sending. Header and chat-bar taps open the most recent conversation. The independent repeated-request and duplicate-delivery checks remain **unverified**. |
| Previously outstanding functionality | 0/3 | Deferred, not failed: embedding-model release, download retry/cancellation, MCP connectivity. |
| **Total** | **19/26** | 7 outstanding, all rated nonblocking by the owner. |

Export evidence (Qwen3 4B NPU, context 4,096):
- A T-bone steak answer: 1,746 prompt tokens, 128 generated, with the visible 128-token cutoff
  notice.
- A carnival and circus answer: 1,746 prompt tokens, 388 generated.
- So the old 320-token ceiling is no longer enforced universally.

**Outstanding physical tests** (retained, not blocking):
- embedding-model release;
- download retry and cancellation;
- widget per-request delivery (repeated requests, no duplicate);
- MCP connectivity.

The corrected `adb forward` instruction does not complete the MCP redesign, and it is not
evidence of connectivity.

**New issues and requirements from this testing,** recorded and not implemented during
finalization:
- BUGS:
  - #88 output limit missing from the export;
  - #89 a `general_chat` tool call rendered only "Done!";
  - #90 the contradictory fallback summary;
  - #91 SM8850 Qualcomm Hub discovery: 0 compatible, 21 excluded;
  - #92 the hardcoded "Fase 5" Settings footer;
  - #93 the Windows build-number lock-file EPERM.
- ROADMAP, PLANNED:
  - 12/24-hour/system time format;
  - collapsible diagnostic sections;
  - Never/Indefinite/custom result-display durations;
  - compact widget with optional thread shortcuts;
  - configurable widget voice behavior.

Previously recorded items stay open: the MCP redesign, the mostly transparent assistant
background, selectable message text, Quick Chat (BUGS #85), router diagnostics in the export and
FunctionGemma (BUGS #82).

## Build 1206 physical testing and follow-up fixes (2026-12-02)

The user tested 1206 on the device. The fixes below are committed on `integration-sdk58` after
`7fd4afd` (`5814b69`, `06a662f`) and are **built as 1207**. The root causes are in
`docs/BUGS.md` #83–#87.

### What changed

| # | Finding on 1206 | Root cause | Change |
|---|---|---|---|
| 1 | Lock-screen Open chat: the answer had no generation details | The lock-screen record dropped the orchestrator's `producer` (and a confirmed proposal's record) | `locked-turn.ts` carries `producer` + `generation` on every path into `writeLockedTurn` (BUGS #83) |
| 2 | The long-answer 120 s window had no countdown | It was a separate timer (`scheduleLeave`) that published no deadline | Long answers armed by the same timer as short ones, so the countdown shows the real deadline; own setting; scroll restarts it |
| 3 | Florida answer cut at 320 tokens | `ASSIST_MAX_TOKENS = 320` (orchestrator) → `GenerationConfig.maxTokens` | Setting with presets plus a custom value; each lane resolves it against its own capacity minus this prompt; requested/effective recorded; "Cut off" notice (BUGS #87) |
| 4 | Widget link → Unmatched Route | `vesta://chat` = `/chat`; no route, no `+native-intent` (pre-existing, SDK 55 too) | `app/+native-intent.tsx` + `lib/navigation/widget-link.ts`; per-request delivery (native `req` id); fresh default-routed conversation (BUGS #84) |
| 6 | MCP dialog recommended `adb reverse` | Wrong direction | `adb forward` (BUGS #86); redesign in ROADMAP |

Not changed:
- Quick Chat has no entry point (BUGS #85).
- The background service evidence (below).
- FunctionGemma (BUGS #82, 1206 observation added).

### New settings (Settings → Assistant), all persisted in `config`

| Setting | Key | Default | Choices |
|---|---|---|---|
| Keep long answers on screen | `assist_long_answer_dismiss_seconds` | 120 s (unchanged) | 30 s, 1, 1.5, 2, 3, 5, 10 min |
| Answer length limit | `assist_max_output_tokens` | 320 tokens (unchanged) | Presets 128, 192, 320, 512, 768, 1024, 1536, 2048, or a custom value from 16 to 131,072 |

- The existing "Keep results on screen" setting (`assist_result_dismiss_seconds`, default 10 s) is
  unchanged.
- A confirm step's 120 s expiry is fixed and does not follow the long-answer setting.
- The answer-length suggestion comes only from this device's last measured foreground decode
  speed in the current process: the largest choice that decodes in about 30 s. Choosing above it
  asks once ("Use anyway"). Without a measurement there is no suggestion and nothing to confirm.
- Thread chat keeps its fixed 4,096-token limit.
- On every lane, the effective limit never exceeds the room left in the lane's own context after
  this prompt. For QAIRT that context is the bundle's `max_cl`. llama.rn counts the prompt with
  its tokenizer; the GenieX lanes estimate it. Details show requested and effective, and why
  they differ.

### Automated verification (2026-12-02, working tree before the commit)

- tsc clean.
- Jest **338/338 suites, 6,426/6,426 tests**.
- Config plugins 12/12 suites, 357/357 tests.
- JVM `:app:testDebugUnitTest` (full-profile tree of 1206; no Kotlin changed) **128/128**.
- Lint **34 errors, unchanged**: the same pre-existing React Compiler errors in `settings.tsx` and
  `AssistOverlay.tsx`, on moved lines; no new error.
- Build numbers: counter, ledger and this checkout's `version.properties` are byte-identical
  before and after all of the above. No lock was left, and next is still **1207**.
- 1202 and 1206 and their mappings were re-hashed: unchanged.

### Focused retest on 1207

Before you start: Settings → Generation metadata **Compact** (or Detailed). Use the same model as
1206 (Qwen3 4B Instruct 2507, GenieX/QAIRT).

**A. Lock-screen provenance (#83)**
1. Lock the phone. Invoke the assistant and say "What time is it?". Tap Open chat and unlock.
   - Expected: the answer has a details line reading "Deterministic · …".
2. Locked again, ask "What is the capital of Florida?". The default policy is redacted: "Your
   answer is ready…". Tap Open chat and unlock.
   - Expected: the model line shows the model, backend and timings. Expanded, it shows Output
     limit, Stop reason and Generated tokens.
3. Unlocked, ask the same question through the assistant overlay, then Open chat.
   - Expected: the same kinds of rows as in step 2.
4. Locked, say "Set a timer for 1 minute", then Open chat.
   - Expected: one timer in the Clock app and a "Deterministic" details line.
5. With Confirm destructive actions on, say "Set an alarm for 7 am" while locked. Confirm, then
   Open chat.
   - Expected: one alarm and a details line.
   - Nothing may run twice at any step.

**B. Long-answer countdown**
1. Unlocked, ask "Tell me about the history of Florida in detail" with Speak answers on.
   - While it is spoken: no countdown.
   - Once speech ends: "Auto-dismiss in 120s" counts down.
2. Scroll the answer: the countdown restarts at 120.
3. Let it run out: the card goes at 0.
4. Set "Keep long answers on screen" to 30 s, swipe Vesta away from Recents, reopen Settings.
   - Expected: 30 s is still selected, and a long answer shows "Auto-dismiss in 30s".
5. During the countdown, try Done, Back, Open chat and Home in turn. Each ends the card at once,
   and the countdown never comes back.
6. Invoke again during a countdown: the new card replaces it, and no old deadline shows.
7. With TalkBack, focus the countdown.
   - Expected: it is read once ("Closes automatically after 120 seconds without scrolling"),
     with no per-second announcements.
8. Short-answer scroll reset (inconclusive on 1206):
   1. Set the system font size and display size to the maximum.
   2. Ask a short question whose answer stays under about 420 characters, so the short result
      window applies.
   3. If the card scrolls, scrolling restarts the result window.
   4. If it still cannot scroll, record the result as inconclusive again.

**C. Answer length limit (#87)**
1. Settings → Assistant → Answer length limit: 320 is selected.
2. Ask the Florida question through the assistant.
   - Expected: if it stops at 320, the card and the opened chat bubble say "Cut off · reached the
     320-token output limit", and details show Output limit 320 tokens and Stop reason length.
3. Choose 1024.
   - After a measured run at about 18.7 tok/s, the suggestion is 512 and choosing 1024 asks first.
     Answer "Use anyway".
   - Ask again: generation runs past 320 tokens, at about tokens ÷ 18.7 seconds of decode.
   - Expected details: Output limit 1024 tokens.
4. Choose 128: the answer is cut at 128, with the notice.
4a. **Custom above the presets.** Type 4096 in "Custom tokens" and tap Set.
   - Expected: it asks first if a suggestion is shown. After "Use anyway", a "Custom: 4096"
     chip is selected.
   - Ask a long question. Expected: details show "Output limit N tokens (requested 4096; capped
     by the context left after an estimated ~P-token prompt of 4096)". N + P is about 4,096.
   - Type 15, then abc. Expected: "Enter a whole number from 16 to 131072", and nothing changes.
5. Restart the app: the choice persists.
6. In ordinary chat (not the assistant), a long answer is not capped at the assistant limit.

**D. Widget (#84)** — add the Vesta widget to the home screen first.
1. **Cold.** Run `adb shell am force-stop com.cosmico.vesta`. Tap the widget mic and say "What
   time is it?".
   - Expected: the chat screen, not Unmatched Route.
   - The composer of an empty, default-routed conversation holds "What time is it?", with the
     keyboard up.
   - Nothing is sent until you press send.
2. **Warm.** Open a conversation that has messages, press Home, use the widget mic.
   - Expected: a new conversation holds the prompt. History shows the old conversation unchanged.
3. **Backgrounded on another screen.** Open Settings, press Home, use the widget mic.
   - Expected: the chat screen, prefilled. Not Settings, and no Unmatched Route.
4. **Encoded text.** Say something with punctuation ("What's 5 plus 3? 50% off & more"). It
   appears exactly as recognized.
5. **Duplicate delivery.**
   1. After a cold prefill, clear the composer.
   2. Visit Settings and come back, or select another model.
   - Expected: the prompt is not re-inserted.
   - Speaking the same phrase twice through the widget prefills it both times.
   - Change the system font size while Vesta shows the prefilled chat, then return. Expected: the
     prompt is not re-inserted (the activity is recreated with the same request).
5a. **Repeated requests in one process.**
   1. Use the widget mic three times in a row with different phrases, returning Home in between,
      without swiping Vesta away.
      - Expected: each phrase replaces the composer text once. Nothing is appended or sent, and
        no conversation is switched to another model or profile.
   2. Optional, to force a new activity in a live process: turn on Developer options → "Don't
      keep activities", press Home, then use the widget mic.
      - Expected: the new phrase is prefilled, not dropped.
      - Turn the option off afterwards.
6. **Profile isolation.** Give a conversation another model (or a ChatGPT-plan model) in the
   thread model picker, then press Home and use the widget mic.
   - Expected: the prompt lands in a NEW default-routed conversation, not in that thread.
7. **Header and chat-bar taps.** Tap the widget header, then the chat-bar text.
   - Expected: each opens the chat with the keyboard up, with no Unmatched Route.
8. **adb (optional).** Run `adb shell am start -a android.intent.action.VIEW -d
   "vesta://chat?voice_text=What%20time%20is%20it%3F" com.cosmico.vesta`.
   - Expected: prefilled, not sent.

**Quick Chat.** There is no reachable Quick Chat entry point on 1206 or 1207 (BUGS #85):
- the widget chat bar opens the app itself;
- there are no launcher shortcuts;
- `VestaQuickChatActivity` is not exported, so adb cannot start it either.

There is nothing to test until it is wired.

**E. Background service, memory pressure, download retry**
- **Service crash/restart history.** `crashCount=1` / `restartCount=1` on 1206 is unexplained;
  it is not classified as a regression. To recover the cause:
  1. Run `adb shell dumpsys activity exit-info com.cosmico.vesta` and read the newest entries:
     `reason` (for example LOW_MEMORY, CRASH, CRASH_NATIVE, SIGNALED, USER_REQUESTED or
     PACKAGE_UPDATED), `timestamp`, `importance` and `description`.
  2. Compare them with the 1206 install time.
  3. Run `adb logcat -b crash -d`.
  4. Copy the reason and description only. Redact anything that looks like a token.
- **Embedding release under memory pressure.**
  1. Run a chat turn that uses documents (Documents → import a file, then ask about it), so the
     embedding model is loaded.
  2. With Vesta in the foreground, run `adb logcat -c`, then `adb shell am send-trim-memory
     com.cosmico.vesta RUNNING_LOW`.
  3. Run `adb logcat -d | grep MemoryPressure`.
     - Expected: `[MemoryPressure] releasing embed context (trim level 10)`.
     - Diagnostics still shows the chat model loaded.
     - The next document question reloads the embeddings (about a second).
  4. Negative check: `RUNNING_MODERATE` must not release anything (the native filter is ≥
     RUNNING_LOW).
  5. Backgrounded: press Home, then `adb shell am send-trim-memory com.cosmico.vesta BACKGROUND`.
     The same log line is expected.
- **Download retry countdown.** This applies to the Qualcomm/GenieX pull path.
  1. Leave Settings → download retry at its default: auto-retry on, 3 attempts.
  2. Start a GenieX/QAIRT model download and turn on airplane mode mid-transfer.
     - Expected: "Download interrupted. Retrying 1 of 3… (in 2s)", counting down. Then attempt 2
       after 5 s and attempt 3 after 10 s, then a failure that keeps the partial file.
  3. Repeat, and turn the network back on during a countdown: the next attempt continues the
     transfer.
  4. Repeat, and tap Cancel during a countdown: it stops at once, with no further attempt.

**F. MCP (existing server).** Credential-safe validation over USB. Never paste a token into a
report, an issue or a chat.
1. Settings → MCP: server on, network access OFF.
   - `adb shell "netstat -ltn | grep 8420"` shows `127.0.0.1:8420`, not `0.0.0.0` or `*`.
2. Create a client named "Test". Do not screenshot the dialog. On the computer, in Git Bash, run
   `read -rs TOK` and paste the token. It is not echoed. Use `curl` from Git Bash in the steps
   below, not PowerShell's `curl` alias.
3. Run `adb forward tcp:8420 tcp:8420`.
4. Without a token, run `curl -s -o /dev/null -w "%{http_code}" -X POST
   http://127.0.0.1:8420/mcp -d '{}'`. Expected: **401**.
5. With a wrong token, send the same request with `-H "Authorization: Bearer wrong"`. Expected:
   **401**.
6. With the token, send `-H "Authorization: Bearer $TOK"` and the body
   `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`. Expected: **200**. Print only the status
   code, not the body.
7. Revoke "Test" in the app and repeat step 6. Expected: **401** at once.
8. Run `adb forward --remove tcp:8420` and `unset TOK`.
9. LAN reachability is out of scope for this check: network access stays off.

## Out of scope

- Router Phase 2B onward: `prepareSession`, `hostControl` and production routing.
- BUGS #82 fixes.
- The router diagnostic export (PLANNED).
- React Compiler lint cleanup.
- The LODNARB rebrand / application-ID change.
- Diagnostic follow-ups:
  - KV reuse > total;
  - blank ChatGPT timing;
  - the contradictory fallback summary (BUGS #90).
- Everything recorded under "Owner acceptance (build 1207)": BUGS #88–#93 and the new ROADMAP
  items.
