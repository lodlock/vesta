# Brief 010: a public app built by GitHub (PC part), 25 December 2026

> State of 25 December. Since then the engine's commit is in the repository instead of `BESTAGON_TAG`, and GPU
> modes run through llama.rn. Current: `docs/STATUS.md` and `docs/RELEASING.md`.

Goal: GitHub builds a LODNARB app without any Qualcomm binary, which installs over
the app on the phone (0.4.1.1223, official certificate).

## What exists

| Part | Where |
|---|---|
| Profile `public` | `plugins/public-build.js`, `plugins/build-features.js`, `scripts/build-release.ps1` |
| Gate on the finished APK | `plugins/public-apk-gate.js` |
| Workflow | `.github/workflows/public-apk.yml`; `release.yml` now publishes public builds too |
| Build numbers from the clock, even on the PC, odd on GitHub | `plugins/build-number.js`, `docs/build-numbers.md` |
| Signing steps for the owner | `docs/RELEASING.md`, "GitHub secrets" |
| Bestagon engine, compiled by GitHub, off until `BESTAGON_TAG` is set | job `engine` in `public-apk.yml`, `scripts/prepare-engine.js`, `docs/RELEASING.md` "Bestagon engine" |
| Work without a development PC | `docs/REMOTE-DEVELOPMENT.md` |

## Results

- **The gate refuses the present app** (1223): 114 findings in 1,360 files.
- **The two real Bestagon files pass the gate as a pair** and are refused without a
  manifest, alone, or with other bytes. All 13 SDK-built DSP libraries of the QNN
  and ggml kind taken from 1223 are refused even when renamed and listed as the
  engine; so is `libCalculator_skel.so`.
- **The unpublished patches are complete for the source.** Applied in the listed order
  to the pinned ggml they give exactly the Hexagon source the newest server was
  built from.
- **A public app was built on the PC and passed every check** (0.4.1.4181, debug
  key, never installed): profile, version, signer, gate. 52 MB instead of
  137 MB. It contains the CPU libraries, the OpenCL (GPU) library and the router;
  llama.rn was compiled from source without the Hexagon SDK. SHA-256
  `835eaa7dbc9534716c3d6673b28d58af19bebe5c79416129d1f404beb6c1e323`.
- It was numbered like a GitHub build; the numbering shared by the PC's worktrees was
  compared before and after and did not change.
- The same APK with the two real engine files added passes with their manifest and is
  refused without it.
- Tests: 7,296 in 383 files. In the full run 12 tests in 4 files failed on
  a busy disk with the 5-second limit; the same 4 files passed when repeated with
  a longer limit, which the workflow uses too. Type check passes. The
  plugin tests also ran on Linux, except the one for `build-release.ps1`.

## Where the brief was incomplete

1. **"GPU stays" is true for the library, not yet for the user.** The OpenCL
   backend is in the public APK, but the app loads every llama.rn model with
   `gpuLayers: 0`. The GPU is used today only through GenieX, which a public build
   must not contain. Until `lib/llm` changes, or the Bestagon engine lands, chat in
   the public app runs on the CPU. That code belongs to another thread.
2. **Leaving GenieX out is not enough.** llama.rn's own package carries DSP
   libraries built with the Hexagon SDK, in every profile, also `default`. The
   public profile compiles llama.rn from source instead. The release workflow
   as it was would have published those files.
3. **The workflow button needs the default branch.** GitHub shows "Run workflow"
   only for a workflow on the default branch. A push starts it without that.
4. **The Needle engine is gone from its publisher's current revision.** The
   workflow takes it from the older revision, with recorded hashes.
5. **Lint is shown, not required.** The app code has 25 lint errors already, so a
   required lint would stop every build.

## Needs the owner

1. Approve the commit and the push of this work, on a branch from
   `trip-fixes-clean`.
2. Turn GitHub Actions on for the repository.
3. Create the environment `official-signing` with yourself as reviewer, and add
   the four secrets.
4. Make the branch with the workflow the default branch.
5. Run the workflow once and install the result before depending on it.
6. Put at least one ordinary GGUF model on the phone.
7. For NPU chat: one push of Bestagon with the content listed in `docs/RELEASING.md`, at a
   new tag, and the variable `BESTAGON_TAG`.

## Bestagon: open points

- That GitHub reproduces the pinned bytes is not shown. If it does not, the app is
  built without the engine until the pins are changed to GitHub's hashes.
- The DSP library's small helper functions (compiler-rt) are now compiled from LLVM's sources, no longer
  taken from a download that Qualcomm publishes.
- The gate has not seen the newest pair yet.
- Neither file has ever run on a phone.

## Not proven

- The workflow has never run on GitHub, and no app from it was installed.
- `build-release.ps1` has not run on Linux; GitHub will be the first.
- Two judgements for the owner: LiteRT-LM's mention of `libcdsprpc` is accepted
  as harmless, and whether compiled Bestagon libraries may be redistributed.
- `release.yml` still uses three actions that are not GitHub's own, in the job
  that holds the signing key. `public-apk.yml` uses none.
