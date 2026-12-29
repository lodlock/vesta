# Build numbers

Android `versionCode` is allocated automatically. **Gaps are fine; reuse is
not.** Two different APKs must never carry the same number, because Android
installs by number and every diagnostic, ledger and bug report names builds by
it. Implementation: `apps/mobile/plugins/build-number.js` (the allocator) and
`apps/mobile/plugins/with-build-number.js` (the Gradle hook and the Expo config
read). Tests: `apps/mobile/plugins/__tests__/build-number.test.ts`.

## The four-component version

The version users see is **MAJOR.MINOR.PATCH.BUILD**, for example `0.4.1.1213`
(owner decision, 2026-12-06):

- **MAJOR.MINOR.PATCH** is the base version, `apps/mobile/app.json`
  `expo.version`. It is moved by hand at checkpoints and is strict SemVer:
  three numbers, no leading zeros, no suffix. Everything that requires SemVer
  keeps using exactly this:
  - the router compatibility screen (`vestaVersion`, `minVestaVersion`);
  - the MCP `serverInfo.version`;
  - the embedded Expo config's `version`.
- **BUILD** is the number this allocator issued, which is also the Android
  `versionCode`. It is the same integer, allocated once.

The Gradle block that `with-build-number.js` appends assigns `versionCode`, then
sets the manifest `versionName` to the base that prebuild wrote plus `.` plus
that number. A base that is not strict MAJOR.MINOR.PATCH stops the build. So
Android App Info and `output-metadata.json` carry the four-component version.
The app composes the same string from its embedded config (`version` and
`android.versionCode`) for Settings → About and Diagnostics → Build. The rules
live in `plugins/version-name.js`, and `lib/build/version-name.ts` is the app's
copy; `plugins/__tests__/version-name.test.ts` holds the two to one table.

Nothing types the suffix, and nothing allocates a second number for it.

`build-release.ps1` verifies the result. `verify-apk --output-metadata` checks
that the manifest's versionCode equals the APK's embedded build number, and that
its versionName is exactly the embedded base plus that number. The release script passes
`--version-rule four-component`, so a new build is always held to that rule.

Preserved APKs from before the scheme (build number 1212 and earlier, versionName `0.4.0`) are
verified under their original rule (BUGS #117). Run without `--version-rule`, or with
`--version-rule by-era`, `verify-apk` chooses the rule by the APK's own embedded build number:
at or below `LAST_PRE_SCHEME_BUILD` (1212, fixed history), the versionName must equal the base
exactly. The output states the rule applied (`Version rule: …`). An archive copy renamed after
the build is checked with `--output-file <name Gradle wrote>`, because `output-metadata.json`
records Gradle's own file name. Historical APKs and archives are never modified.

    node plugins/build-features.js verify-apk full <archived.apk> --version-code 1212       --commit <sha> --output-metadata <archived output-metadata.json> --output-file app-release.apk

## State

| File | Tracked | Meaning |
|---|---|---|
| `apps/mobile/version.properties.seed` | yes | The floor: no clone issues a number at or below it. Moved by hand. |
| `apps/mobile/version.properties` | no | The number **this checkout** was last given. The Expo config plugin reads it, so the manifest and the Diagnostics screen agree. |
| `.git/vesta-build-numbers/counter.properties` | no | The highest number any worktree of this clone has been given. |
| `.git/vesta-build-numbers/ledger.jsonl` | no | Append-only: one JSON record per allocated or imported number. |
| `.git/vesta-build-numbers/lock` | no | Present only while an allocation is in progress. |

`.git` here is the repository's **common** git directory. Every linked worktree
(`.worktrees/*`) resolves to the same one, so all worktrees share one sequence,
and the state stays inside the project root. The allocator finds it by reading
`.git` / `gitdir` / `commondir` files directly; it does not need a `git` binary.
A bare repository or `--separate-git-dir` layout puts the common directory
elsewhere and is refused rather than written outside the project.

## Allocation

```text
next = 1 + max(seed, this checkout's counter, shared counter,
               highest number in the ledger,
               every other registered worktree's version.properties)
```

From 2000 on, the number is also at least the one the clock gives; see
[The PC and GitHub](#the-pc-and-github).

Under the lock, the ledger record is appended **first**, then the shared
counter, then this checkout's counter; each write is read back. A crash after
the ledger line leaves the number recorded, so it is never reissued. Every
doubt (an unparseable counter or ledger line, a truncated append, a write that
does not read back) stops the build: there is no fallback value.

The lock is a file created with `O_EXCL`. A second allocation waits up to 60 s
and then fails, naming the holder (`pid`, host, time). The lock is never broken
automatically; if no build is running, delete the file.

A ledger record:

```json
{"v":1,"event":"allocate","n":1206,"at":"2026-12-02T12:00:00.000Z","mode":"git",
 "checkout":".worktrees/e58/apps/mobile","ref":"refs/heads/expo-sdk58-migration",
 "commit":"…","tasks":[":app:assembleRelease","-PlodnarbExpectedProfile=full"],
 "after":{"source":"local","value":1205}}
```

Other events: `import` (a number consumed elsewhere, recorded so it is never
issued) and `adopt` (the high-water mark observed when a clone moved to this
allocator).

## The PC and GitHub

Android installs an APK only over a lower number, and the PC and GitHub cannot
see each other's counters. So both take their numbers from the clock (rule of
2026-12-25):

```text
clock number = 2000 + 2 × minutes since 2026-12-25 00:00 UTC
next         = the larger of the clock number and (highest known number + 1),
               rounded up to even on the PC and to odd on GitHub
```

- The later build has the higher number, wherever it was made. This rests on
  both clocks being right, and on fewer than one build a minute.
- The two never issue the same number: even is the PC, odd is GitHub.
- "Later" means when the number was given out, at the start of the Gradle run.
- Numbers grow by about a million a year. Android's limit is 2.1 billion.

- A clock that is wrong cannot lead below the tracked seed. It stands at 14054, the last
  build made on the PC before the first one on GitHub, so GitHub's lowest possible number is 14055.
  By the clock it is much higher: 22161 on 1 January 2027, 0:00 UTC.

GitHub sets `LODNARB_BUILD_NUMBERS=github`, which is refused outside GitHub
Actions. It keeps its state in the runner's own checkout.

On the PC the rule starts when the highest known number reaches 2000, which the
tracked seed now does. **A branch without this change still counts by one**: after
the first build under the rule it continues from that number, and can be
lower than a newer GitHub build. Android then refuses to install it; no data is
lost. Merge the rule into a branch before building it for a phone that runs a
GitHub build.

## Which Gradle invocations consume a number

Decided from `gradle.startParameter` at configuration time:

- **Consume nothing:** no task (help, IDE sync), `--dry-run`, listings and
  reports (`tasks`, `dependencies`, `properties`, `signingReport`, …), `clean`,
  `lint*`, `updateLintBaseline`, JVM unit tests (`test`, `test<Variant>UnitTest`)
  and `check`. Command-line options are not task names: `tasks --all` and
  `testDebugUnitTest --tests Foo` consume nothing.
- **Consume one:** everything else, including `assemble*`, `bundle*` (AAB),
  `install*`, `build`, `connected*AndroidTest`, Gradle abbreviations (`aR`) and
  any unrecognised task. The build attempt keeps its number even if compilation
  then fails.

A release **signing** refusal is the exception that costs nothing: the release
signing script is applied before the allocation block, and it refuses a bad
`official`/`community` configuration (no mode, missing property, malformed
path, wrong password, wrong certificate) at configuration time, before a
number is allocated. `build-release.ps1` checks the configuration even
earlier, before prompting or prebuilding. See `docs/RELEASING.md`.

`expo prebuild`, `npx expo config` and Metro only **read** this checkout's
counter and never touch the shared state.

## Source distributions without git

With no `.git` above `apps/mobile`, allocation refuses unless
`LODNARB_BUILD_NUMBERS=standalone` is set. Standalone mode keeps the same counter,
ledger and lock in `apps/mobile/.build-numbers/` (gitignored); its numbers are
unique within that one source tree only, and each allocation says so.
Standalone mode is refused inside a git checkout, where it would split the
sequence. Prebuild needs no opt-in.

## Commands

Run from `apps/mobile`:

```bash
node plugins/build-number.js --status                 # read-only: next number and why
node plugins/build-number.js --adopt                  # record the current high-water mark (consumes none)
node plugins/build-number.js --import-history <file>  # record numbers consumed elsewhere (consumes none)
```

A history file is one number or inclusive range per line, optionally followed
by a note; `#` starts a comment:

```text
1104-1107  polish branch, pre-commit tree
1110       Gradle unit-test run, no APK
```

Import skips numbers the ledger already holds and raises the shared counter,
never lowers it.

## Moving to the shared allocator

Checkouts running the **old** allocator (`max(local, seed) + 1`, no shared
state) can still issue numbers. The shared allocator reads every registered
worktree's `version.properties` on each allocation, so it never reissues a
number an old-allocator checkout has used. The reverse is **not** protected:
the old allocator cannot see the shared counter. To move without a collision:

1. On a branch with the shared allocator, run `--status` and check `next` is
   above every number you know was consumed.
2. Run `--adopt` once. It records the high-water mark in the ledger, so it
   survives a worktree (and its counter) being removed later.
3. Import any history kept outside the repository with `--import-history`.
4. **Legacy-allocator branches must not produce additional APKs** until they
   have merged or cherry-picked the shared allocator. If one ever does, run
   `--adopt` afterwards from a shared-allocator checkout, before that
   checkout's next build, and record the number with `--import-history`.
5. Raise `version.properties.seed` at checkpoints. It is the only protection
   across machines and separate clones, which have their own `.git`.

## Recovery

- **Lock not released:** check no Gradle build is running, delete
  `.git/vesta-build-numbers/lock`.
- **Malformed ledger line:** the allocator names the file and line. Do not
  delete it blindly; the line may hold the highest issued number. Repair the
  line by hand from the build evidence, or remove it and `--import-history`
  that number.
- **Malformed counter:** same rule. Never reset a counter downward.

## Planned

- **Completion events (PLANNED).** The ledger records that a number was
  reserved, not what became of it. An append-only `complete` event
  (`n`, `outcome: success|failed`, artifact path and digest on success) would
  let the ledger answer "which numbers have an APK". It must never rewrite
  the `allocate` record.
- **End-to-end validation (PLANNED).** The allocator is tested through its
  module and CLI; it has not yet been exercised through real Gradle
  invocations (`assemble*`, `tasks --all`, `test*UnitTest`, a failing build)
  from a generated tree. `scripts/setup-android.js` has not been run against
  a fresh SDK with only the Command-line Tools installed.
