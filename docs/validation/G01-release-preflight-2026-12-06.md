# G01: official release preflight (2026-12-06)

**Result: READY for the standard release command; no APK built yet (owner instruction).**
Build number 1211 was consumed without an APK by a JS test run during this preflight. That is an
ordinary allowed gap: the allocator issues the next number by itself, nothing restores or
reuses 1211, and no approval of the gap is needed. The test-isolation defect behind it is fixed
(BUGS #106). Nothing was signed or installed, and both 1210 archives are intact.

**Owner correction, same day (supersedes §3's resolution, §5 and §7 as first written):** the
project-contained environment `.build-env/` exists only to keep *this agent's* writes inside
the project. It is agent-local and optional, never part of the build workflow. The owner and
every contributor run the documented release script in their own shell, where Gradle uses the
normal `~/.gradle/gradle.properties` (or `GRADLE_USER_HOME` if they set one). The signing
"interference" in §3 exists only inside the agent's environment; there is no signing problem
in a normal shell, and no extra wrapper, flag, counter prediction or per-process property is
required. Official, community and development modes, and both `-StoredCredentials` and
`-PromptForCredentials`, are unchanged.

Branch `rebrand-lodnarb`, from HEAD `19f863d`.

## 1. The incident (#106)

`node node_modules/jest/bin/jest.js plugins/__tests__` was run with `.build-env/env.sh` sourced,
to check the release tooling. That environment sets `TEMP` to `.worktrees/ln/.build-env/tmp`,
which lies inside the real git worktree. `build-number.test.ts` creates its fixture source trees
under `os.tmpdir()` and assumes they are outside any repository. One fixture found the real
repository and allocated from `.git/vesta-build-numbers/`:

```
{"v":1,"event":"allocate","n":1211,"at":"2026-12-06T16:52:17.036Z","mode":"git",
 "checkout":".worktrees/ln/.build-env/tmp/lodnarb-build-number-YKHuxd/apps/mobile",
 "ref":"refs/heads/rebrand-lodnarb","commit":"19f863d6…","tasks":null,"after":{"source":"shared","value":1210}}
```

The jest results were 430 passed and 2 failed, both in `build-number.test.ts`; they are
artifacts of the same misplacement. The Gradle check that ran concurrently did not allocate: its
log says "build number unchanged".

| | Before (11:48) | After |
|---|---|---|
| `counter.properties` | 287 B `6165457e…fbfb4c` (1210) | 287 B `33c3fd581bb045bb62002817d337b93df65b016f93fe24583778ce3e85dff710` (1211) |
| `ledger.jsonl` | 1,811 B `4237a973…f04f7` | 2,115 B `ea023596e8f6a2441a910290e844dda895a508a766a92d0ea05400ff3da885c7` |
| `apps/mobile/version.properties` | 614 B `24e09d23…4f94748` | unchanged |
| lock file | none | none |

What was done afterwards:

- Copies of the allocator state are in `.build-env/logs/incident-1211-consumed-by-test/`.
- Nothing was edited, reverted or retried.
- No corrective implementation was made; the fix is recorded as PLANNED in #106.

## 2. Release environment

- **`-XX:-UsePerfData`** was added to `JAVA_TOOL_OPTIONS`, `GRADLE_OPTS` and the daemon
  `jvmargs`. After the run there were no new hsperfdata files, either in system Temp or in
  the project.
- **New project-authored files.** All are ignored and survive prebuilds.

  | File | Purpose | SHA-256 |
  |---|---|---|
  | `.build-env/env.ps1` | PowerShell twin of `env.sh`: the same paths and `EXPO_OFFLINE`; no `CI`, no feature flags (the script sets those), no signing values | `6d6ce7ac…8d213` |
  | `.build-env/gradle-home/gradle.properties` | `org.gradle.jvmargs` (6g heap, `-XX:-UsePerfData`, home/tmp in the project) and `kotlin.compiler.execution.strategy=in-process`. No signing keys; not a copy of `~/.gradle/gradle.properties` | `fb644fae…841e` |
  | `.build-env/env.sh` | updated | `0ac82d1e…b3cf` |
- **The PowerShell script inherits the environment (established from the code).**
  `build-release.ps1` changes only `LODNARB_*` and the four `ORG_GRADLE_PROJECT_LODNARB_*_PASSWORD`
  variables, and restores them. Its children (`node`, `npx`, `gradlew.bat`, `java`, apksigner)
  inherit the process environment. Prebuild without `--template` uses the local
  `node_modules/expo/template.tgz`, the same file G01-V1 used; it reported "package.json no
  changes", so there is no npm install.
- **Live check of the PowerShell build's Gradle step.** I ran Gradle from Bash the way
  `build-release.ps1` calls it: no `-D` or `-P` flags and no CI. That run added `--offline`,
  which the script does not pass:

  ```
  gradlew.bat --offline --no-daemon :app:dependencies --configuration releaseRuntimeClasspath :app:testDebugUnitTest --rerun-tasks
  ```

  - BUILD SUCCESSFUL in 4m 7s; 393 tasks.
  - The release runtime classpath resolved offline, with no failed or unresolved entries. Lint
    32.2.1 for AGP 9.2.1 is in the isolated cache.
  - Gradle forked a single-use daemon, so the isolated `gradle.properties` jvmargs took effect.
    Kotlin compiled in-process with 0 errors.
  - 128/128 JVM tests passed.
  - Write audit: 0 new entries under `~/.gradle`, `~/.android`, `~/.m2`, `~/.expo`,
    `%LOCALAPPDATA%\kotlin` and `%LOCALAPPDATA%\Google`.
- **Writable paths:**
  - Gradle, Java and Kotlin: isolated home/tmp, Kotlin in process.
  - Node, npm and Expo: `npm_config_cache`, `NODE_COMPILE_CACHE`, Expo home, `TEMP`; Metro
    uses `os.tmpdir()`.
  - CMake, Ninja, clang and Prefab: `.cxx`/`build` directories of the in-tree modules, and
    `TEMP`.
  - `apksigner` writes nothing; it is covered by `JAVA_TOOL_OPTIONS`.
- **Unresolved isolation limitations:**
  1. The native C++ build cannot be exercised before the release. Every native task name
     allocates a build number, because the allocator's list of exempt tasks is a closed list.
     A write audit after the release is the check.
  2. `build-release.ps1` runs Gradle **without `--offline`**. The cache resolved everything
     offline, but any network fetch would write only into the isolated home.
  3. `TEMP` inside the repository exposed a test-isolation defect (#106). **Fixed:** the
     build-number fixtures without their own `.git` are fenced to their own directory, and the
     suite fails if the real allocator state changes. 432/432 plugin tests pass with `TEMP`
     inside the worktree, the real counter and ledger byte-identical.
  4. PowerShell could not be executed in this session; the permission classifier refused it
     three times. The `.ps1` files are reviewed but not run.
  5. The JDK, the Android SDK (`<Android SDK>`: CMake 3.31.6, NDK 27.1, build-tools
     37.0.0) and the keystore are read-only prerequisites outside the project.

## 3. Signing compatibility

**Agent environment only.** This section describes what happens when the release script runs
*inside the agent's isolated environment*. It does not apply to a normal shell, where
`~/.gradle/gradle.properties` is read as documented in `docs/RELEASING.md`.

**The isolated Gradle home does interfere with official signing, as confirmed.**
`signing-preflight.js` and `lodnarb-signing.gradle` read `<GRADLE_USER_HOME>/gradle.properties`.
Under isolation that file is the project-authored one, so the owner's `~/.gradle/gradle.properties`
is not read. I did not read that file; I only noted that it exists (238 B).

Probe result:

```
SIGNING PREFLIGHT PROBLEM: LODNARB_OFFICIAL_STORE_FILE is not set (…\.build-env\gradle-home\gradle.properties or ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_FILE)
SIGNING PREFLIGHT PROBLEM: LODNARB_OFFICIAL_KEY_ALIAS is not set (…)
```

The build fails closed before any prompt, prebuild or allocation.

**Supported resolution** (docs/RELEASING.md, "Credential sources" and "Temporary credential
injection"):

- Supply the two non-secret properties for the build process only, as
  `ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_FILE` and `…_KEY_ALIAS`.
- Use `-PromptForCredentials`.

A simulation of the preflight code passed (`ok: true`, "PKCS12 keystore found outside the
checkout"). It used a 4-byte stand-in file, the real pin and the isolated home.

`-StoredCredentials` cannot work under isolation, by design. Stored passwords live only in the
owner's global file, and copying them is prohibited.

The three signing modes stay distinct:

- official reads only `LODNARB_OFFICIAL_*` and requires the pin;
- community requires its own fingerprint;
- development is the debug key.

**Verifiers under the isolated JVM options, on the archived 1210 APK:**

- `release-signing.js --mode official`: "Signed with the pinned official PostCog LODNARB
  certificate" (`CB:75:2B:…:79:CB`, V2 signer).
- `build-features.js verify-apk full --version-code 1210 --commit caf92cb…`: NPU on, Router on,
  Scheduling-only off.
- The `Picked up JAVA_TOOL_OPTIONS` banner goes to stderr; the verifier parses stdout only.

## 4. Readiness checklist

| Item | State |
|---|---|
| Clean branch / provenance | `rebrand-lodnarb` `19f863d…` clean before the docs commit. Seven commits since 1210: the round-1 fixes, the apksigner fix and docs |
| Allocator | counter 1211 (1211 is an allowed gap, #106); the next build takes whatever the allocator issues; no lock; no other allocation |
| Feature profile | `full` (NPU on, Router on, Scheduling-only off); generated tree token `ffc59955…`, `verify-tree full` passed in G01-V1. The release script makes a fresh clean prebuild |
| Vendor artifacts | Needle `libneedle.a` `5e0a5daa…c60a`, `needle.h` `3aa71394…4e55` (ignored, present); GenieX `geniex-android-0.6.1.aar` `2dff6eac…619f` (isolated cache); CMake 3.31.6, NDK 27.1.12297006 |
| Kotlin / generated tree | compiled and tested twice (G01-V1, and this preflight) |
| 1210 archives | all three manifests verify; `PROVENANCE.md`, `SHA256SUMS`, `SHA256SUMS.original` and the supplemental files are unchanged; 0 files newer than the G01-V1 marker |
| Identity / config | `com.postcog.lodnarb`, `expo.version` 0.4.0, no `versionCode` in `app.json`; pin `CB:75:2B:5C:…:65:79:CB`; seed 1205; release build type with R8 (`minifyEnabled`), signing from `lodnarb-signing.gradle` |

## 5. Standard release command (not run; the owner said not to build yet)

The supported path is the documented one (`docs/RELEASING.md`), run from `.worktrees/ln` in the
owner's own PowerShell session, with no agent environment loaded:

```powershell
.\scripts\build-release.ps1 -Profile full -Signing official -StoredCredentials
# or, to type the passwords at hidden prompts instead of storing them:
.\scripts\build-release.ps1 -Profile full -Signing official -PromptForCredentials
```

- Gradle reads the owner's existing `~/.gradle/gradle.properties` exactly as for any
  contributor: `LODNARB_OFFICIAL_STORE_FILE`, `LODNARB_OFFICIAL_KEY_ALIAS` and, for
  `-StoredCredentials`, the two password properties. Nothing is copied, exposed or added.
- The build number is issued automatically by the shared allocator under its lock and
  recorded in its ledger. Nobody specifies or predicts it.
- Before the run: a clean tree, and no other build allocating at the same time (#93).
- On failure, do not reuse the number; a later run simply takes the next one.

`.build-env/release-official.ps1` remains as an optional, agent-local convenience for running
inside the isolated environment only. Its `-ExpectedCounter` parameter and counter check were
removed; it no longer predicts or checks a build number. It is not needed by the owner or any
contributor and is not part of the release workflow.

## 6. Archiving the eventual release

Optional and agent-local: after a build run inside the agent environment, on success or failure, `.build-env/archive-release.sh` (`1014948e…57d4`) archives it. After an ordinary build, `docs/RELEASING.md` applies:

```
bash <project root>/.worktrees/ln/.build-env/archive-release.sh
```

- It reads the number actually issued from the ledger. If none was issued it writes nothing.
- It refuses an existing destination, then copies into a **new** `recovery/lodnarb-<n>-official/`:
  - the whole `android/app/build/outputs/`: APK, baseline profiles, `output-metadata.json`,
    R8 mapping, native debug symbols, SDK dependency report and manifest-merger report;
  - the release JS source maps and the generated `gradle.properties` (stamps and run token);
  - the evidence directory, the allocator copies and the ledger entry;
  - named copies `LODNARB-<n>-full-<sha>-official.apk` and `…-mapping.txt`.
- It compares every copied output with its source using `cmp`.
- It runs both verifiers and records their output.
- It writes `STATUS.txt` (SUCCEEDED or FAILED) and a full `SHA256SUMS`.
- `PROVENANCE.md` is then written from that evidence.
- It never modifies the 1210 archives and never moves source outputs.
- It was syntax-checked only; its fixture test was refused in this session.

## 7. Remaining prerequisites

1. The owner's go-ahead to build (withheld for now).
2. A clean tree on `rebrand-lodnarb` and no concurrent allocation (BUGS #93).
3. The owner's normal signing setup in `~/.gradle/gradle.properties`, unchanged; passwords
   stored there (`-StoredCredentials`) or typed at the prompts (`-PromptForCredentials`).

No genuine blocker remains on the release path itself. The native C++, R8 and packaging steps
are first exercised by the release build (§2 limitation 1).
