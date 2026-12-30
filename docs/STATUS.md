# State of the work

For whoever continues LODNARB from this repository alone. Read after
[REMOTE-DEVELOPMENT.md](REMOTE-DEVELOPMENT.md), which has the rules and the way to an app.
State: 30 December 2026. Replace what is outdated here instead of adding to it, in the commit that
changes it. Details belong in the document of the subsystem, faults in [BUGS.md](BUGS.md).

## Where things stand

- **Branch:** `trip-build` has everything. `main` is still the state of the original project.
- **Last app:** 0.4.1.18273, the first one signed on GitHub (prerelease `apk-18273`, 30 December), from commit
  `3db1ed6`, profile `public`, official key, with music. SHA-256
  `db39df5f61aa04d3e688af2f9006bd94668d4676c30c06ab970e721305d187a4`. On a phone: installed over 14054, the chats were
  kept, a small and a large model answered; **music could not be used** (buttons without effect, masked fields), and
  a 4B model on the NPU went through loading several times.
  The app before it is 0.4.1.14054, commit `120f7f5`; then 0.4.1.13094, commit `8233287`.
- **Stored data:** version 26 (adds the `music_songs` table, metadata and byte counts only),
  25 in 14054, 24 in 13094 (`lib/storage/database.ts`). Going back is covered in
  RELEASING.md, "Going back to an older version".
- **Official Music add-on:** in the app since 0.4.1.18273, usable only from the next one on. Hidden until enabled in Settings or Discover. Drawn with
  vendored PTE (`d4c894016d9a`, verified in `lib/music/__tests__/pte-vendor.test.ts`) and LODNARB colours.
  The engine is YuE2 (RELEASING.md, "Music engine"); GitHub makes exactly the pinned file. No song has been made inside
  LODNARB on a phone.
- **NPU engine:** Bestagon v0.2.0-rc.1 (`apps/mobile/plugins/bestagon-source.json`), with suspending. The pair was
  tried on a phone outside LODNARB. The expert cache is a fixed 2500 MB (BIGMOE-BACKEND.md): "auto" left 0.6 GB free.
- **GitHub:** the tests and the Bestagon engine (1 h 44 min, now stored) have passed there, and the signing key opens.
  A test build without the key and with music passed on 30 December (`3db1ed6`, 27 minutes for the app), and the first signed app the same day (29 minutes).
- **Off on purpose:** the Vulkan engine (variable `VULKAN_ENGINE`), GenieX and QNN (not in a public app).

## What the next app adds to 0.4.1.18273

- A Music page that works: buttons, readable fields, downloads one at a time, and a message for every refusal.
  Tested with the real PTE dispatcher on a PC; no song has been made on a phone yet.
- Shake the phone to start a bug report. It asks first, and can be switched off.
- The live figures can be put away as a tab at the screen edge.
- The check of the NPU against the CPU runs once per model and engine, no longer once per app version.
- The label of an answer says what really ran, and why when that differs from the chosen mode.
- Errors are shown on the banner in the chat and when a model is imported.

**Exists, but not in it:**

- Vulkan engine for other graphics chips: merged, switched off, never run on GitHub.
- GenieX and QNN: only in private builds, because of their files. The specialised router (Needle, LiteRT-LM) is in
  the public build.
- The song editor: on its own branch, not merged, still being corrected.
- Trial workers from 12 December, outside the app, each on a branch that is only on the PC: ACE-Step music, Klein
  images, LiteRT-LM chat, a workspace for small sites. They have no screens and are not connected to LODNARB.

## Next steps, in this order

1. The next signed app from *Public APK*, then its Music page on a phone: every button, both downloads, one song,
   and the chat model's return.
2. Faults that the owner reports from the phone. They come before everything else.
3. The phone checks below, by the owner. Write each result into BUGS.md or the subsystem's document.
4. Then new work: `DEVELOPMENT_INDEX.md`, and the "Open" table in [LIMITS.md](LIMITS.md).

Set aside, not started: the CPU and GPU part of the device test, expert models in "Test this model", estimated
speeds, the suspended state (LOW-MEMORY.md, step 3), experts on the CPU with the rest on the NPU.

## Not proven on a phone

Tests and a PC cannot show these. Small models first; nothing above 9 GB on the NPU until the rest works.

| What | Expected |
|---|---|
| A 2 to 3 GB model with "NPU only" | it answers, and the native guard does not end it |
| Settings → Limits → "Test the NPU's memory" | a size, "at least" a size, or "not measured", within a minute |
| "Test this model", small, then 6 to 7 GB | one run, then up to three; "Stop the test" works |
| A large model with other apps open | "Android is making room", then it loads or gives a clear reason |
| A changed mode | counts from the next message |
| A fallback inside one answer | the next model answers in the same chat and is named |
| The levels of 700 and 300 MB | not reached in ordinary use |
| The end of the app during an answer | the text so far is there at the next start |
| A reminder due while the restarted phone is still locked | shown once, as late (BUGS #146) |
| GPU modes on an Adreno chip | they pass the comparison with the CPU and answer |

## Known faults and traps

- **Never load a model onto the NPU that is larger than the phone's memory allows, not even as a test.** It froze
  a whole phone once (BUGS #167).
- The NPU's window: 3,072 MiB were mapped on a phone and 3,328 refused, so LODNARB and the engine
  use 3,200. The memory test may show 2,816: that is one step lower on purpose. No model uses the measured value.
- The measured window must not reach the database together with the engine's record: that names the phone, and
  the database can be in Android's backup.
- Commits `c83603c` and `2887b31` have failing tests, repaired in `a045f0f`. Skip them in a bisect.
- `npm run lint` fails with old errors, so `ci.yml`, which requires lint, will be red on `main`.
  `public-apk.yml` only shows lint.
- Some tests time out on a busy machine: `--testTimeout=60000`. One test of the build number's lock can
  fail on Windows (BUGS #93).
- A `v*` tag builds an app **without** the NPU engine (BUGS #171). For an app to use, take *Public APK*.
- BUGS.md says "not tried on a phone" for many entries that are in 13094 and later. That means
  nobody has recorded a result, not that they fail. #137, #138 and #139 passed on build 1223.

## Building and testing

- Everything in TypeScript is tested here: `npm test`, `npm run typecheck`. Kotlin is compiled only by a
  build with Gradle, so a change in `native/` needs an app from GitHub before it counts as working.
- The engine: change Bestagon first and push it, then change the pin and the hashes here
  (RELEASING.md, "Bestagon engine").
- Changes of `native/`, `plugins/` or `app.json` need no step by hand on GitHub: every build
  generates the Android project from the start.
