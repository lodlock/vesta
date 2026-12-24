# Expo SDK 58 migration (experimental branch `expo-sdk58-migration`)

Status: **compiled, automated-tested and physically accepted on build 1202 for the
migration's scope** (2026-12-02, user-reported). Router prepare/production routing is
**DEFERRED** to router development, not passed; see "Physical-device acceptance results".
Baseline: SDK 55 router-safety commit `dc415af1fb6b7b4ceb4988164d0109c48fe6b8f2`.
Worktree: `.worktrees/e58`. Not pushed. Merged with the assistant overlay (`f7665d7`) on
`integration-sdk58` (`.worktrees/i58`); see `docs/integration-sdk58-assistant-overlay.md`.

Three milestones are kept separate on purpose:

| Milestone | State |
|---|---|
| Successful compilation (full-profile release APK, `build-release.ps1`) | PASS (see "Builds") |
| Automated testing (tsc, Jest, plugin tests, Expo Doctor, router JVM tests) | PASS (router JVM 87/87 as `testDebugUnitTest`); lint not clean, no runtime defect found (see "Remaining limitations") |
| Physical-device acceptance (build 1202) | **11 categories fully PASS, 2 qualified / partially validated**, NOT an unconditional 13/13; see "Physical-device acceptance results" |

## Versions

| Component | SDK 55 baseline | SDK 58 branch |
|---|---|---|
| expo | ~55.0.5 | ~58.1.0 |
| react-native | 0.83.2 | 0.88.1 |
| react / react-dom / react-test-renderer | 19.2.0 | 19.3.0 |
| Hermes compiler (`hermes-compiler`) | 0.14.1 | 260318099.0.5 (Hermes V1, RN 0.88 default) |
| expo-calendar / contacts | 55.0.16 / 55.0.15 | 58.0.8 / 58.0.11 (imported from `/legacy`, see below) |
| expo-dev-client | 55.0.13 | 58.0.22 |
| expo-document-picker / file-system | 55.0.8 / 55.0.10 | 58.0.5 / 58.0.15 |
| expo-linking / notifications / router | 55.0.7 / 55.0.11 / 55.0.4 | 58.0.17 / 58.1.10 / 58.0.33 |
| expo-sqlite / status-bar | 55.0.10 / 55.0.4 | 58.0.18 / 58.0.5 |
| expo-constants | (transitive) | ~58.0.16, direct (required peer of expo-router) |
| expo-splash-screen | (implicit via `splash`) | ~58.0.15, plugin config |
| expo-build-properties | — | ~58.0.12 (CMake + R8 rules) |
| react-native-safe-area-context / screens | ~5.6.2 / ~4.23.0 | ~5.11.1 / ~4.30.1 |
| react-native-gesture-handler / reanimated / worklets | — | ~3.3.0 / 4.7.1 / 0.13.0 (see below) |
| llama.rn | ^0.11.4 (0.11.4) | unchanged, 0.11.4 |
| typescript | ~5.9.2 | ~6.0.3 |
| jest / @types/jest | ^29.7.0 / ^29.5.12 | ~30.5.2 / ^30.0.0 |
| jest-expo / eslint-config-expo | ~55.0.0 | ~58.0.16 / ~58.0.4 |
| @react-native/jest-preset | — | 0.88.1 (required peer of jest-expo 58) |
| @types/react | ~19.2.2 | ~19.3.0 |

Native toolchain as resolved by Gradle (configuration log of build 1201):

| | SDK 55 | SDK 58 |
|---|---|---|
| Gradle wrapper | 9.0.0 | 9.4.1 |
| Android Gradle Plugin | 8.12.0 | 9.2.1 (template keeps `android.builtInKotlin=false`, `android.newDsl=false`; AGP prints deprecation warnings, removed in AGP 10) |
| Kotlin | 2.1.20 | 2.2.10 (plugin version wins over the catalog's 2.2.0) |
| compileSdk / targetSdk / minSdk | 36 / 36 / 24 (27 for NPU) | 37 / 36 / 24 (27 for NPU) |
| build-tools | 36.0.0 | 37.0.0 |
| NDK | 27.1.12297006 | 27.1.12297006 |
| CMake / Ninja | AGP default 3.22.1 / 1.10.x | **3.31.6 / 1.12.1**, declared |
| JDK | 17 | 17 (Temurin 17.0.20) |

Unchanged native pins: GenieX `com.qualcomm.qti:geniex-android:0.6.1`, LiteRT-LM
`litertlm-android:0.9.0-beta`, NanoHTTPD 2.3.1, the Needle 3 vendor drop
(`libneedle.a` sha256 `5e0a5daa…c60a`). The LiteRT-LM pin note in
`plugins/with-needle-router.js` (Kotlin 2.1 reads metadata ≤ 2.2) is now
conservative: Kotlin 2.2.10 reads newer metadata, but moving the pin is a router
decision, not part of this migration.

## Compatibility problems and their resolutions

1. **expo-contacts 58 and expo-calendar 58 root exports throw at runtime.**
   The root `getContactsAsync`, `getContactByIdAsync`, `getCalendarsAsync`,
   `getEventsAsync` are now deprecated stubs documented as "will throw in runtime";
   type-checking still passes for most of them. `lib/native/contacts.ts` and
   `lib/native/calendar.ts` now import `expo-contacts/legacy` and
   `expo-calendar/legacy`, which are the SDK 55 functions unchanged. Tests mock the
   same entry points. Migrating to the new object APIs is separate work.
2. **RN 0.88 TypeScript API.** `ScrollView`, `View` and `TextInput` are typed as
   function components, so `useRef<ScrollView>` no longer names an instance; refs
   use `ComponentRef<typeof X>`. `NativeEventEmitter` is generic over an
   event → arguments map; the three emitters (memory warning, MCP request, NPU
   events) declare theirs. `Linking.openURL` is `Promise<void>` (one test mock).
3. **TypeScript 6.** `baseUrl` is deprecated (removed; `paths` resolve relative to
   `tsconfig.json`), and `types` now defaults to `[]`, so `jest` and `node` are
   listed explicitly, matching what TS 5.9 included implicitly.
4. **Jest 30.** One fake-timer test exposed a real ordering dependency:
   `waitForRetry`'s final interval tick and its completion timeout fall on the same
   millisecond and their order is unspecified. The completion now publishes the
   final `0` itself, exactly once (`lib/models/download-retry.ts`).
5. **Top-level `splash` is no longer a valid app config key.** Moved unchanged into
   the `expo-splash-screen` plugin entry (image, `contain`, `#F8F5F1`; width keeps
   the plugin default 100).
6. **expo-router 58 pulls native peers.** `react-native-drawer-layout` (a
   dependency of expo-router) requires gesture-handler and reanimated; npm resolved
   them above the SDK pins (3.5.1 / 4.8.0 / worklets 0.14.1). They are autolinked
   native modules either way, so they are now direct dependencies at the SDK 58
   tested versions.
7. **CMake (the original problem).** AGP's default CMake 3.22.1 bundles a Ninja
   without Windows long-path support; build 1112 failed from a worktree with
   "Filename longer than 260 characters". `app.json` now declares
   `expo-build-properties` `android.cmakeVersion: "3.31.6"`. Expo's
   `ExpoRootProjectPlugin` writes it to `android.externalNativeBuild.cmake.version`
   of the app **and every Android library subproject**, and also sets
   `-DCMAKE_OBJECT_PATH_MAX=1024`. It survives clean prebuilds (it is app config),
   contains no paths, and needs nothing in `node_modules` beyond the declared
   dependency. AGP installs a missing `cmake;3.31.6` once SDK licences are accepted.
8. **R8 on by default.** The SDK 58 template sets
   `android.enableMinifyInReleaseBuilds=true`. Build 1201 (R8, no Vesta rules)
   compiled and verified, but its mapping showed R8 had renamed GenieX
   (`com.geniex.sdk.bean.ModelConfig → sa2`, fields `nCtx → a`, …) and LiteRT-LM
   classes that their native libraries resolve **by name** (string evidence:
   `Lcom/geniex/sdk/bean/ModelConfig;`, `com/google/ai/edge/litertlm/InputData$Text`,
   `…/LiteRtLmJniException`). Neither AAR ships consumer rules. That APK would have
   failed in the NPU and FunctionGemma lanes on device. `extraProguardRules` now
   keeps `com.geniex.**`, `com.google.ai.edge.litertlm.**`, `com.cosmico.vesta.**`,
   the two reflectively-loaded optional modules' constructors (already covered by
   React Native's NativeModule rule, stated explicitly), and Throwable class names
   (diagnostics report `e.javaClass.simpleName`). **R8 stays enabled; there is no
   opt-out.** `plugins/__tests__/build-properties-config.test.ts` pins these rules
   and fails if R8 is turned off without a deliberate change.
9. **Config-plugin template drift is now fatal.** `with-android-signing` and
   `with-system-actions` used to `console.warn` and continue when an anchor was
   missing (release signing unwired, `SystemActionsPackage` unregistered, native
   sources absent, a dependency undeclared). Each now throws. A new test,
   `plugins/__tests__/template-anchors.test.ts`, runs every text edit against the
   template the installed SDK ships (`node_modules/expo/template.tgz`). The SDK 58
   template still matches every anchor.
10. **No developer path in generated Gradle.** The router block used to write the
    absolute vendor path into `app/build.gradle`. It now emits
    `new File(projectRoot, 'native/needle/android-arm64')`, resolved by Gradle and
    forward-slashed for CMake; an absolute input is refused.
11. **Build numbers.** A fresh worktree has no local counter and would have issued
    `1001+` although builds through 1116 were consumed on this machine. The tracked
    floor `version.properties.seed` was raised to **1200** (first build 1201),
    then to **1205** once 1201–1205 were consumed. The per-checkout allocator was
    then replaced by one shared by every worktree of the clone, with an
    append-only ledger and a lock; listings, lint and JVM unit tests no longer
    consume numbers. See [build-numbers.md](build-numbers.md).

## Remaining limitations and opt-outs (not hidden)

- **AGP 9 legacy opt-outs** from the SDK 58 template itself:
  `android.builtInKotlin=false`, `android.newDsl=false`. Several libraries still
  call the legacy variant API. They become errors in AGP 10.
- **Lint is not clean: 33 errors at `1f19d3c` vs 10 at baseline.** None is a
  runtime defect.
  - 9 carried over unchanged: 3 `eslint-disable` comments naming the unloaded
    `@typescript-eslint/no-require-imports` rule (`plugins/build-features.js:50`,
    `with-build-number.js:49`, `with-needle-router.js:39`), 5 `no-undef __dirname`
    in Node-run plugin files (the plugins lack a Node globals override), and
    `react/no-unescaped-entities` in `components/GenieXComputeSelector.tsx:124`.
    (The baseline's 10th, `with-needle-router.js:450`, went away with the
    vendor-path change.)
  - 15 `react-hooks/refs`, all `components/FlameIndicator.tsx`: the canonical
    `useRef(new Animated.Value(x)).current` idiom. React Compiler diagnostic.
  - 8 `react-hooks/set-state-in-effect`: fetch-on-mount `refresh()` effects
    (`app/documents.tsx:100`, `app/memories.tsx:311`, `app/settings.tsx:291`,
    `app/router-spike.tsx:156`); reset-then-load with a cancellation guard
    (`app/router-spike.tsx:141`, `components/ThreadModelPicker.tsx:113`); reset on
    prop change (`components/AssistOverlay.tsx:63`, one extra render); and a ticker
    seeding its first value (`components/StallRecoveryDialog.tsx:73`). Correct
    under React 19 without the compiler; React Compiler diagnostics.
  - 1 `import/namespace` on `Notifications.AndroidImportance`
    (`lib/native/reminders.ts:27`): false positive. The enum is exported at runtime
    by `expo-notifications/build/NotificationChannelManager.types.js` through
    `build/index.js`, and tsc resolves it.
  The React Compiler is not enabled (`experiments.reactCompiler` unset). Making the
  UI compiler-compatible is a separate decision; rules were not suppressed.
- `userInterfaceStyle: "light"` still needs `expo-system-ui` to take effect on
  Android; this was already true on SDK 55.
- **AGP 9 runs unit tests only for the test build type (debug):**
  `:app:testReleaseUnitTest` no longer exists. The router JVM suite runs as
  `:app:testDebugUnitTest`: **87/87 passed** (build number 1205, no APK), class for
  class the same as the SDK 55 release-variant run. `RouterEngineDeviceTest`
  (instrumented) still needs a device.
- **Fresh-clone setup** is now `node scripts/setup-android.js [--profile …|all]
  [--check]`: npm dependencies from the lockfile, the SDK platform /
  build-tools / NDK from React Native's version catalog and CMake from
  `app.json` via `sdkmanager`, the normal licence prompt (`--accept-licenses`
  for CI), the Needle fetch for router profiles, and the Windows
  `LongPathsEnabled=1` check. CI's Android jobs run it. **Not exercised here:**
  the sdkmanager install path. This machine has every package installed and no
  Command-line Tools, so only `--check`, the idempotent no-op run and the
  "sdkmanager missing" refusal ran locally. The first CI run will be the first
  real install. AGP's own CMake auto-download (`CmakeLocator`) remains
  unexercised and is no longer relied on.
- R8 crash stack traces are obfuscated for library code; keep each APK's
  `mapping.txt` (archived beside it) to retrace.
- CI (`.github/workflows`) was not run: nothing was pushed.

## Physical-device acceptance checklist

Install over the current Vesta build (same application ID `com.cosmico.vesta`,
same debug signing identity, higher versionCode), then:

1. **Startup & New Architecture:** cold start without crash; no "PlatformConstants"
   or TurboModule invariant; splash shows the flame logo on `#F8F5F1`.
2. **Upgrade survival:** existing conversations, memories, models and settings are
   present; no migration error in Diagnostics.
3. **llama.cpp lane (llama.rn JSI):** load a GGUF, stream a reply, Stop mid-stream,
   unload; embeddings/RAG over a document still answer.
4. **GenieX llama.cpp + QAIRT NPU lanes (R8-sensitive):** load and generate on each;
   chipset detection, model pull progress events, profiling data, cancellation and
   teardown outcome.
5. **Router (`:router` process, R8-sensitive):** developer screen Bind / Load /
   Init for Needle and FunctionGemma; a FunctionGemma prepare and a routed proposal;
   service restart and `hostControl` identity reported.
6. **Calendar & contacts (legacy entry points):** "what's on my calendar today",
   contact resolution for an unambiguous name, an ambiguous name (asks, never picks),
   and a number.
7. **Scheduling & notifications:** timer, alarm, reminder; reminder notification
   fires on the high-importance channel.
8. **Assistant surfaces:** ACTION_ASSIST overlay, quick chat, widget, foreground
   service persistence, memory-pressure release of the embedding context.
9. **MCP server:** enable, token-gated loopback request answered (NanoHTTPD).
10. **ChatGPT plan sign-in:** loopback OAuth callback, Responses streaming, Manage
    usage opens the browser.
11. **Keyboard & scrolling:** memories editor and provider forms reveal the focused
    field (ref typing changed).
12. **Download retry countdown** ends at 0 and retries.
13. **Diagnostics:** Build card shows the versionCode, commit and profile of the
    installed APK; exception names readable.

## Physical-device acceptance results

Build **1202** (`164f1f3` (pre-rewrite `4b3ae10`), full profile, SHA-256 `f9314c86…0b4b`), one physical arm64
device, user-reported 2026-12-02. Release build, **R8 enabled**.

**Classification: 11 categories fully passed, 2 qualified or partially validated. This is not
an unconditional 13/13.**
- The interim report had 10 categories passing. The three still outstanding were Needle,
  FunctionGemma and router host controls.
- **Needle:** fully PASSED, which makes 11.
- **FunctionGemma: QUALIFIED.** Runtime testing passed except for two documented sequential
  timeouts (BUGS #82).
- **Router host controls: PARTIALLY VALIDATED.**
  - The developer lifecycle passed: Bind, Load, Init, kill and reload.
  - Production host control is DEFERRED: `prepareSession`, `hostControl` identity and routed
    production chat.

Each router artifact on the device matched its source by SHA-256 before testing.

| Check | Needle (`needle3.cact`, vendor base, already on the device) | FunctionGemma (r2e2 `.litertlm`, copied directly from the vesta-router project) |
|---|---|---|
| Load + Init (developer screen) | PASS | PASS |
| Inference | PASS, typically about 250 ms | PASS, typically about 1 s |
| Sequential batch (25) | **25/25** | **23/25**: tests 5 and 6 returned `ERR_TIMEOUT` at 30,000 ms; tests 7–25 succeeded |
| Overlapping requests | PASS. A: 311 ms round trip / 309 ms native. B: 597 ms round trip / 286 ms native / 309 ms queued | PASS |
| Kill `:router` + reload | PASS | PASS |

- **The FunctionGemma timeouts are QUALIFIED; the cause is not confirmed.**
  - A native log shows test 5 ("Monday is a terrible name for a cat") produced a malformed
    function call with hundreds of repetitions of `general_`.
  - Its input was timestamped 14:57:40 and the unreadable-output warning came at 14:58:59,
    past the 30 s client timeout.
  - That supports, but does not prove, runaway generation blocking the queue. The fact/inference
    split is in BUGS #82.
  - Test 7 took 20,483 ms round trip: 1,141 ms native inference plus 19,340 ms waiting
    in the queue.
  - Test 6 ("I used Tasker years ago") later succeeded on its own in 810 ms.
  - Native timeout, cancellation and queue-recovery behaviour is now a separate router
    follow-up: `docs/BUGS.md` #82.
  - The root cause is not established. Do not just raise `DEFAULT_CALL_TIMEOUT_MS`.
- **What this run shows.** Both native engines (LiteRT-LM JNI and Needle JNI) load and infer
  under R8 in the SDK 58 build, and `:router` survives kill and restart.
  - Tool suppression behaved as expected for the spike's simplified schema
    (`SPIKE_SYSTEM_PROMPT` with 4 toy tools).
  - It says nothing about how well r2e2 routes on the canonical tool surface.
- **DEFERRED, not tested and not passed:**
  - the production `prepareSession` step;
  - `hostControl` identity reporting;
  - a routed proposal from production chat;
  - a router-mediated action.

  On 1202, every routed chat turn fails closed with `ERR_SESSION_NOT_READY`. This is the
  designed behaviour since Phase 1 (`39f187e`), not a regression. These items belong to the
  unfinished router development phases (Phase 2B onward). Checklist item 5's prepare,
  routed-proposal and `hostControl` clauses stay open until then.

## Builds

| Build | Source | Result |
|---|---|---|
| 1201 | `dc415af` + uncommitted migration, R8 without Vesta rules | compiled and verified; **superseded** (R8 renamed JNI-addressed GenieX/LiteRT-LM classes) |
| 1202 | `164f1f3` (pre-rewrite `4b3ae10`), clean tree | **deliverable**: full profile, SHA-256 `f9314c86…0b4b`, versionCode 1202, `CN=Android Debug` `fac61745…3b9c` |

CMake evidence: every native module's fresh `CMakeCache.txt` records
`cmake/3.31.6/bin/cmake.exe` and `cmake/3.31.6/bin/ninja.exe` (Ninja 1.12.1).
Full details, including the archive path, were in the project handoff, which is local and not
in the repository.

Not part of this branch: **1117** is an SDK 55 full APK built by mistake from the main
checkout (`dc415af`, dirty) with the legacy allocator. It was never installed. It is recorded
as consumed in the shared ledger (`import` event) and is otherwise to be disregarded.
