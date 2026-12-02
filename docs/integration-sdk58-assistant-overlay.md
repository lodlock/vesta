# Integration: Expo SDK 58 migration + assistant overlay

## Status (2026-12-02)

- **Merged and automated-tested on `integration-sdk58`** (worktree `.worktrees/i58`).
- **Not built, not installed, not pushed.**
- **Physical acceptance of the combined app: NOT STARTED.**
- `integration-2026-10-25` (`53ee6e4`) is preserved unchanged. It is to be fast-forwarded only
  after the combined app passes physical acceptance (user decision, 2026-12-02).

## Topology

```text
53ee6e4  Merge router lifecycle Phase 1 session gate   (= integration-2026-10-25, unchanged)
 ├─ 96dbafb  fix(vesta): restore assistant overlay lifecycle and provenance
 │           (assistant-overlay-dismiss-race; SDK 55, legacy allocator)
 └─ 8986441  router host-control native safety
     └─ 4b3ae10 … 912266d  expo-sdk58-migration (SDK 58, shared allocator, build 1202 accepted)
          └─ integration-sdk58: merge --no-ff 96dbafb + integration follow-ups
```

`main` (`3d59c9c`) is an older lineage and does not contain `53ee6e4`.

## Merge result

`git merge --no-ff 96dbafb` onto `912266d` brings in the overlay commit's 47 files (+6,655/−181, 549 of those lines its handoff). The merge commit differs from `912266d` in 53 files, which includes the integration changes below.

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
  paragraph. The full chronology remains in `git show 96dbafb:AGENT_HANDOFF.md`.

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

- Shared state: counter 1205; ledger `adopt 1205` + `import 1117`; **next = 1206**.
- No APK may come from a legacy-allocator tree: `96dbafb`, `router-lifecycle-native-safety`,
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

**B. Assistant overlay** (the device-validation list from `96dbafb`'s handoff, first time on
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

**C. Overlay follow-ups never built before** (in `96dbafb`, after 1114):
1. Model-path timers (the parser declines) with no Open chat create no new conversations. Open
   chat on one creates exactly one conversation with the ✓ badge and debug line.
2. A model answer is saved with its model line (model provenance). A tap on a replaced card
   writes nothing (Open chat attribution).
3. The "Auto-dismiss in Ns" countdown:
   - appears only after speech and matches the setting;
   - resets on scrolling a short answer;
   - is gone on Done, Open chat or a new invocation;
   - TalkBack does not announce every second.

## Readiness for the next full-profile APK

**Ready to build on authorisation**, with no automated blocker. The command, from
`.worktrees/i58`, is `.\scripts\build-release.ps1 -Profile full`. It runs its own clean
prebuild, which replaces the tree made for the JVM tests. It will be issued 1206 or later.

Not blockers, but they remain open:
- lint 34 (React Compiler cleanup is a separate task);
- the five Expo patch updates;
- BUGS #82;
- router production host control;
- historical ledger import.

## Out of scope

- Router Phase 2B onward: `prepareSession`, `hostControl` and production routing.
- BUGS #82 fixes.
- The router diagnostic export (PLANNED).
- React Compiler lint cleanup.
- The LODNARB rebrand / application-ID change.
- Diagnostic follow-ups:
  - KV reuse > total;
  - blank ChatGPT timing;
  - the contradictory fallback summary.
