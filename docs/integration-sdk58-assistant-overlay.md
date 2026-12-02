# Integration plan: Expo SDK 58 migration + assistant overlay

Status: **PLANNED** (2026-12-02). Nothing has been merged, built or installed under this plan.
Every step that writes a branch, consumes a build number or touches the device needs
explicit authorisation when it is reached.

## Branch topology (verified 2026-12-02)

```text
53ee6e4  Merge router lifecycle Phase 1 session gate   (= integration-2026-10-25)
 ├─ 96dbafb  fix(vesta): restore assistant overlay lifecycle and provenance
 │           (assistant-overlay-dismiss-race; SDK 55, legacy allocator)
 └─ 8986441  feat(vesta): add router host-control native safety
              (router-lifecycle-native-safety; SDK 55, legacy allocator)
     └─ 4b3ae10 … eeab5b4 + acceptance docs
              (expo-sdk58-migration; SDK 58, shared allocator, build 1202 accepted)
```

- `main` (`3d59c9c`) is an older lineage. It does not contain `53ee6e4`.
  `integration-2026-10-25` is the current integration line.
- `expo-sdk58-migration` already contains `8986441`. The overlay branch does not.
- The overlay branch has 47 files, +6,655/−181. It changes nothing in build numbering
  (`build-number.js` and `with-build-number.js` are untouched).
- `git merge-tree expo-sdk58-migration 96dbafb` gives two content conflicts:
  - `AGENT_HANDOFF.md`;
  - `apps/mobile/plugins/with-system-actions.js`.
- `apps/mobile/app/_layout.tsx` auto-merges. The SDK 58 side only typed the
  `NativeEventEmitter` generic.

## Recommended shape

Merge the overlay **into the SDK 58 line**, not the other way round:

1. Create `integration-sdk58` from `expo-sdk58-migration` HEAD in a new worktree under
   `.worktrees/` (for example `.worktrees/i58`).
2. Run `git merge --no-ff 96dbafb`. This matches the existing `Merge …` commits on the
   integration line.

Why not merge the overlay into `integration-2026-10-25` first? Validating that tree would
need an SDK 55 APK from a legacy-allocator branch, which the build-number rule forbids
(below). Its result would also be superseded by SDK 58 immediately.

Whether `integration-2026-10-25` is then fast-forwarded to the result, or a new integration
branch replaces it, is **the user's decision**. Nothing is pushed by this plan.

## Conflict resolution

- **`plugins/with-system-actions.js`: keep both sides.**
  - From SDK 58, keep `addAppDependency` and `registerSystemActionsPackage`, and hard errors in
    place of warnings.
  - From the overlay, add the `withMainActivity` import and the `withAssistInvocationHooks`
    block (`applyAssistInvocationHooks` / `verifyAssistInvocationHooks`), called from
    `withSystemActions`.
  - Export both sides' helpers.
  - The overlay already throws on template drift, so the policies agree.
- **`AGENT_HANDOFF.md`:** take the SDK 58 file as the base.
  - The overlay's +549 lines describe a pre-commit, "ready for APK 1115" state that is stale.
    Reduce them to a short current-state paragraph: what landed in `96dbafb`, the last
    physical evidence (build 1114, 7 categories, user-declared, SDK 55), and what was never
    built (the three post-1114 follow-ups).
  - Leave the overlay's long chronology to git history (`git show 96dbafb:AGENT_HANDOFF.md`).
    `AGENTS.md` forbids cumulative changelogs in the handoff.
- **`app/_layout.tsx`:** check by reading that the overlay's additions sit beside the typed
  `NativeEventEmitter` and still type-check.

## SDK 58 compatibility work the merge needs (no build)

1. **MainActivity template anchors.**
   - The overlay injects five lifecycle hooks into the generated `MainActivity.kt`. It was
     tested against the SDK 55 template and a minimal RN 0.83.2 type check.
   - Build 1202's generated SDK 58 `MainActivity.kt` matches what the overlay needs, but no
     test covers it yet:
     - it has `class MainActivity : ReactActivity() {` and `super.onCreate(null)`;
     - it does not yet override `onNewIntent`, `onUserLeaveHint`, `onSaveInstanceState` or
       `onDestroy`;
     - it imports `android.os.Bundle`; `android.content.Intent` is missing, and the plugin
       adds it.
   - **Add a case to `plugins/__tests__/template-anchors.test.ts`** that runs
     `applyAssistInvocationHooks` against the `MainActivity.kt` in the installed
     `expo/template.tgz`.
2. **Plugin-test mocks.**
   - The overlay added `withMainActivity` to three mocks: `build-features`, `with-npu-minsdk`
     and `with-system-actions`.
   - Check the SDK 58 suites that mock `@expo/config-plugins`, for example
     `build-properties-config` and `with-needle-router`. Any that load `with-system-actions`
     need the same mock.
3. **Kotlin against RN 0.88 / AGP 9.**
   - `AssistInvocationCore.kt`, `VestaAssistInvocations.kt`, and the edits to
     `SystemActionsModule.kt`, `VestaAssistBridge.kt` and `VestaVoiceActivity.kt` have
     compiled only against RN 0.83.2. Check the Activity/ReactContext accessors and the
     `onNewIntent(intent: Intent)` signature.
   - Gate: `:app:testDebugUnitTest` on the prebuilt integration tree. It compiles debug
     sources and, under the shared allocator, **consumes no build number**. Do not use
     `compile*Kotlin` as a gate: an unrecognised task consumes a number.
4. **`AssistInvocationCoreTest` is not in Gradle.**
   - It lives in `native/android/test/` and was run with a standalone K2JVMCompiler (41/41
     on SDK 55).
   - Recommended: copy it into `app/src/test/java` the way `with-needle-router.js` copies the
     router tests, so `:app:testDebugUnitTest` runs it beside the router's 87.
   - This is a small plugin change inside the integration branch. It can instead be deferred
     if the user prefers a pure merge.
5. **R8.**
   - SDK 55 builds of the overlay did not run R8.
   - The overlay's new classes are already covered by the SDK 58 rule
     `-keep class com.cosmico.vesta.** { *; }` in `app.json`. The overlay adds no
     reflection or JNI by name.
   - No new rule is needed. The device run is what confirms it.

## Verification before any APK

- `tsc --noEmit` clean.
- Full Jest. For reference, SDK 58 alone is 324/324 suites and 6,147 tests, and the overlay
  alone on SDK 55 is 323/323 and 6,015. The merged count is whatever the run reports; do not
  predict it.
- Plugin tests, including the new template-anchor case; `npx expo-doctor`.
- `:app:testDebugUnitTest`: the router's 87, plus `AssistInvocationCoreTest` if it is wired
  in.
- Recompute the lint baseline (`npx eslint .`, 33 on SDK 58).
  - The overlay rewrote `components/AssistOverlay.tsx`, which already carries a
    `react-hooks/set-state-in-effect` site.
  - Classify new diagnostics per site, as the migration doc does. Do not suppress them.
- `node plugins/build-number.js --status` from the integration worktree. Expect next = 1206
  or above.

## Build numbers: leaving the legacy allocator

Facts (2026-12-02):
- Shared state is in `.git/vesta-build-numbers/`. The counter is 1205. The ledger holds
  `adopt 1205` and `import 1117`. Next is **1206**.
- The main checkout counter is 1117 (legacy allocator). 1117 was built by mistake and never
  installed; it is recorded as consumed.

Rules for the transition:
1. **No APK from a legacy-allocator tree.** This covers `96dbafb`,
   `router-lifecycle-native-safety`, `integration-2026-10-25` and `main`. The old allocator
   cannot see the shared counter and would reissue 1206+.
   - If one is built anyway, record it with `--import-history` before the next shared build.
2. The overlay's earlier builds used a separate external protocol and directory
   (`<old build folder outside the project>`, canonical counter, worktree `<old worktree outside the project>`).
   - That protocol is **retired**. It must not run against the integration branch.
   - `<old worktree outside the project>` lies outside the project root. `AGENTS.md` forbids recreating or reusing it. The
     integration runs only in `.worktrees/`.
3. That external history is still not in the shared ledger. It covers the numbers up to 1116,
   including 1115–1116, whose builds this repository does not record.
   - Import it with `--import-history <file>` when the user supplies it. Importing never lowers
     the counter.
   - This is housekeeping, not a blocker: the high-water mark (1205) is already above it.
4. After the merge lands, the main checkout should switch to a shared-allocator branch before
   it builds anything. Raise `version.properties.seed` at that checkpoint if any number above
   1205 has been consumed by then.
5. The integration APK is a `scripts/build-release.ps1 -Profile full` run from the integration
   worktree, on authorisation. Its number is whatever the allocator issues.

## Preserving both branches' functionality (physical acceptance of the integration APK)

Run on one device, installed over 1202 (same application ID and signing identity, higher
versionCode):

- **SDK 58 regression set:** checklist items 1–4 and 6–13 in
  `docs/expo-sdk58-migration.md`. Item 8 (assistant surfaces) now covers the overlay's
  changed lifecycle.
- **Router runtime spot check:** Needle and FunctionGemma spike Load/Init/infer and
  kill/reload. Prepare/production routing stays DEFERRED. BUGS #82 is tracked separately and
  does not gate the integration.
- **Overlay categories:** repeat the 7 categories build 1114 passed on SDK 55.
- **Overlay follow-ups never built:** first device test of the three post-1114 changes in
  `96dbafb`:
  - assist action persistence: no auto-persist of an executed action;
  - model provenance and the Open chat attribution;
  - the auto-dismiss countdown.
- **Overlay checks that need SDK 58:** the generated MainActivity hooks under the real
  template (bind/refuse on create, singleTask `onNewIntent`, `onUserLeaveHint`,
  recreation restore, unbind on destroy), with R8 on.

## Out of scope

- Router Phase 2B onward: `prepareSession`, `hostControl` and production routing.
- BUGS #82.
- React Compiler lint cleanup.
- The LODNARB rebrand / application-ID change.
- Diagnostic follow-ups in the handoff: KV reuse > total, blank ChatGPT timing,
  contradictory fallback summary.
