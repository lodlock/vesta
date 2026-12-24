# G01-V1: non-APK validation report (2026-12-06)

**Result: PASSED.** The changed Kotlin compiles and **128 JVM tests pass** (0 failures, errors
or skips).

- Branch `rebrand-lodnarb`, from `7c89d42`; docs commit `9ebc530`.
- No APK or AAB was packaged. Nothing was signed or installed. No device was touched. No build
  number was allocated (counter 1210 before and after).

## 1. Preservation of the 1210 outputs

`SHA256SUMS.original` lists **9** files; an earlier report said "eleven", which was wrong. All
9 verified in the archive and in the live tree. The existing archive files were not modified:
`PROVENANCE.md` `ffed9b09…711585`, `SHA256SUMS` `485b8e58…6e0b2` and `SHA256SUMS.original`
`5f46e562…226e7` are unchanged.

Three live 1210 outputs had never been archived. With authorization they were copied, using
`cp -n --preserve=timestamps` and then checked with `cmp`, into
`recovery/lodnarb-1210-official/supplemental-original-outputs/build-outputs/`:

| File | Bytes | SHA-256 |
|---|---|---|
| `native-debug-symbols/release/native-debug-symbols.zip` | 26,113,983 | `9ac2d093e74f7af200fb997f75ab096aea000bcff4dac6af67ed0351eb2a442e` |
| `sdk-dependencies/release/sdkDependencies.txt` | 85,552 | `a01a791aae528599c0a557c235b3746357ad7eed65a7e3992b64cae5a77df2ff` |
| `logs/manifest-merger-release-report.txt` | 191,734 | `ad637ea0136181aa060287618ca8b03c0102901f1a4c9660bad106953a081bbe` |

Two new files sit beside them:

- `SHA256SUMS.supplemental` (343 B, `8e26c5d3ce42c1a4bb4ae74d4588d0db5c99dd624916ccefa2137f97a81248b3`).
- `PROVENANCE.supplemental.md` (1,680 B, `bd2c6671560d92ec8c5b0274ff40146e22513fff4fcc79b62512808a94f1439e`).
  It records them as original outputs of build 1210 (commit `e3ccf9a (pre-rewrite caf92cb)…`, ledger
  `2026-12-05T16:05:41.326Z`), not newly generated.

Re-inventory of the rest of the old generated tree found nothing irreplaceable:

- 71 files match source or the Expo template.
- The stale Kotlin equals the `e3ccf9a` blobs.
- The hexagon `.so` files equal `node_modules/llama.rn/bin/arm64-v8a`.
- The rest is plugin-modified template output or rendered resources.

## 2. Isolated Gradle environment

| | |
|---|---|
| Source (read-only) | `~/.gradle`: `wrapper/dists/gradle-9.4.1-bin` (640 files) and `caches/modules-2` (4,527 files, 2.3 GB), copied with `tar --exclude='*.lck' --exclude='*.lock' --exclude='gc.properties'` |
| Not copied | `gradle.properties`, init scripts, daemon, logs, `jars-9`, `journal-1`, native/android/kotlin-profile caches |
| Destination | `.worktrees/ln/.build-env/gradle-home`, ignored via `/.build-env/` in `.gitignore`, outside `android/` so it survives prebuilds |
| Links | None on the chain `<project drive folder>` → `apps/mobile` or in `node_modules` (`realpath`, `dir /AL`) |
| Downloads | None |

`source .build-env/env.sh` is process-scoped and sets:

- `GRADLE_USER_HOME`, `ANDROID_USER_HOME`, the Expo home, `TEMP`/`TMP`, `npm_config_cache` and
  `NODE_COMPILE_CACHE`, all inside `.build-env`;
- `JAVA_TOOL_OPTIONS` and `GRADLE_OPTS` with `user.home`/`java.io.tmpdir` inside `.build-env`;
- the `full` profile flags.

`gradle_iso` runs `gradlew --offline --no-daemon --no-configuration-cache` with the Kotlin
compiler in process.

## 3. Commands and results

1. Prebuild:

   ```
   node node_modules/expo/bin/cli prebuild --platform android --clean --no-install --template ./node_modules/expo/template.tgz
   ```

   It ran with `LODNARB_PREBUILD_RUN=ffc59955f48049f6a9cf2eb88ffe3093` and NPU/Router on. A
   first attempt without `./` was read as a GitHub URL and failed; the retry passed.
2. `verify-tree full android --run <token>` passed. The stamps read `npu=true`, `router=true`
   and `schedulingOnly=false`.
3. The generated modules are byte-identical to `native/`:
   - `LodnarbNpuModule.kt` 143,958 B `3132cbd4…`;
   - `LodnarbRouterModule.kt` 38,388 B `d9f476f0…`;
   - `SystemActionsModule.kt` 37,099 B `cfbba903…`.
4. `gradle_iso --dry-run :app:testDebugUnitTest` listed 444 tasks. None is an
   assemble/package/bundle/sign/install/zipalign/Release/AndroidTest task. The allocator
   reported "produces no app artifact".
5. `gradle_iso :app:testDebugUnitTest --rerun-tasks`: BUILD SUCCESSFUL, 392 tasks.
   - `compileDebugKotlin` had 0 errors and 133 warnings (deprecations; none in new code).
   - `javap` shows `ensureImportDir(String, Promise)`.
   - JUnit counts:

     | Test class | Tests |
     |---|---|
     | AssistInvocationCore | 41 |
     | RouterHostCore | 26 |
     | FunctionGemmaDecision | 18 |
     | RouterTemporalContext | 13 |
     | RouterArtifactGuard | 10 |
     | RouterResultCodes | 9 |
     | RouterEngineAvailability | 8 |
     | RouterSha256 | 3 |
     | **Total** | **128** |
6. Allocator before and after:
   - `counter.properties` 287 B `6165457e…fbfb4c`;
   - `ledger.jsonl` 1,811 B `4237a973…f04f7`;
   - `version.properties` 614 B `24e09d23…4f94748`.
7. Write audit: nothing new under `~/.gradle`, `~/.android`, `~/.m2`, `~/.expo`,
   `%LOCALAPPDATA%\kotlin` or `%LOCALAPPDATA%\Google`. The system Temp `hsperfdata_<user>`
   directory changed time but is empty; the source is unattributed. This is addressed by
   `-XX:-UsePerfData` in the release preflight.

## 4. Limitations

- Not exercised: native C++, R8, packaging and the device. The `ensureImportDir` path needs
  physical round 2.
- `.build-env` is about 5.4 GB.
- Later the same day, a test run during the release preflight consumed build number 1211 (an
  allowed gap); the test-isolation defect is fixed (BUGS #106). See
  `G01-release-preflight-2026-12-06.md`.
