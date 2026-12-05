# Testing the router engines on a device (`com.postcog.lodnarb`)

What a `full` LODNARB build carries for the two router engines, which model files it does
**not** carry, and where those files go on a device so each engine can be tested. Engine
behaviour, the wire protocol and the parsers are in `docs/router-backends.md`. Manifests,
versions and the install layout are in `docs/router-model-contract.md`.

## 1. Engines are in the APK; weights are not

An **engine** is native inference code compiled into the APK. A **model** is a weights file
that the engine opens at run time. A `full` build (`router: true`) links both engines. It
contains no weights, and the app never downloads any. Nothing appears on the device unless a
person puts it there.

| Engine | Native runtime in the `full` APK | Where it comes from | Weights format |
|---|---|---|---|
| **Needle 3** (`needle3`, engine `needle`) | `libneedle.a`, statically linked into `liblodnarb_needle_jni.so`. arm64-v8a only. Runs in the `:router` process. | Cactus-Compute/needle3 (Apache-2.0). Fetched by `scripts/needle/fetch-needle-android.py` into the gitignored `apps/mobile/native/needle/`. CMake fails the build if it is missing. | `.cact` |
| **FunctionGemma** (`functiongemma`) | LiteRT-LM, `com.google.ai.edge.litertlm:litertlm-android:0.9.0-beta` (`liblitertlm_jni.so`, arm64-v8a and x86_64). Runs in `:router`. | Maven, pinned in `plugins/with-needle-router.js`. | `.litertlm` |

Engine inputs verified for the `rebrand-lodnarb` build (2026-12-05):

| File | Size | SHA-256 |
|---|---|---|
| `android-arm64/libneedle.a` | 1,663,992 | `5e0a5daaadca1fbe1c518110bee6bbb1cc97a5e53a16a1e964d0af0186eac60a` |
| `android-arm64/needle.h` | 1,187 | `3aa713942528d944598458cecb4a262f2cc49349bec63355f91df0b159964e55` |
| `LICENSE` | 11,358 | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |

These hashes match the Hugging Face snapshot `b274efcb`. Cactus publishes no digest, so
they are a local baseline, not a vendor attestation.

To check that a generated tree has both engines:
- `android/gradle.properties` has `lodnarb.features.router=true`.
- `app/build.gradle` has the `litertlm-android` dependency and the Needle block.
- The manifest declares `.LodnarbRouterService` with `android:process=":router"`.

`verify-tree full` checks the feature stamps.

## 2. Model weights: vendor base models vs our fine-tuned candidates

| Kind | Needle | FunctionGemma |
|---|---|---|
| **Vendor base model** (stock, unmodified) | `needle3.cact` from Cactus-Compute/needle3 (35,335,380 bytes, SHA-256 `c9d915ec…0c38`; local copy in the Hugging Face cache at snapshot `b274efcb`). Fetched by the same script into `apps/mobile/native/needle/models/` (gitignored). | Google's official FunctionGemma 270M conversion to `.litertlm` (`google/functiongemma-270m-it`; the `function_gemma` metadata, no embedded template; see `docs/router-backends.md` §5c). Google's `tiny_garden.litertlm` is a sample with its own tools, **not** a LODNARB router. |
| **Our fine-tuned candidates** | Built by the independent **vesta-router** project (WSL), not by this repository. | Same. |

The vendor base models show that each runtime loads and returns an envelope. They say
nothing about LODNARB routing quality. In particular, a stock Needle model has no LODNARB
prompt, and `needle3` can never become ready for chat routing (`docs/router-backends.md`).

The fine-tuned candidates come from the vesta-router project. This repository does not hold
them, and no agent working on LODNARB may read or modify that project. The owner supplies
each candidate as two files: an artifact named by `routerArtifactFilename()` (for example
`vesta-router-<version>.litertlm`) and its `manifest.json`
(`docs/router-model-contract.md`, `docs/router-evaluation.md` §7). The `vesta-router` names
are the router project's identifiers, kept unchanged by the rebrand. Arbitrary community
fine-tunes are not production artifacts. A community FunctionGemma fine-tune was used once,
as runtime evidence only (`docs/router-backends.md` §8b).

## 3. Device paths under `com.postcog.lodnarb`

The rename changed the application ID, so every app-private path changed with it. Files
pushed for the old Vesta app (`/sdcard/Android/data/com.cosmico.vesta/…`, as written in the
historical `docs/experiments/needle-router-service-spike.md`) are **not** visible to
LODNARB. Push them again under the new ID. Android creates the external files directory when
the app first runs, so create it with `mkdir -p` first. These directories are removed when
the app is uninstalled.

### Developer screen (Settings → *Open Router Developer Screen*)

The only way to load a model on the device today. Resolution is in
`LodnarbRouterModule.developmentArtifact()`:

| Engine | Device path | Rule |
|---|---|---|
| Needle | `/sdcard/Android/data/com.postcog.lodnarb/files/needle/needle3.cact` | A fixed filename. |
| FunctionGemma | `/sdcard/Android/data/com.postcog.lodnarb/files/functiongemma/<one>.litertlm` | Exactly one `.litertlm`. Two or more are refused rather than chosen by sort order. |

An absolute path typed on the screen always wins. That is how you choose between several
candidates, for example by keeping each one in its own directory under `files/`.

```powershell
adb shell mkdir -p /sdcard/Android/data/com.postcog.lodnarb/files/needle
adb push apps/mobile/native/needle/models/needle3.cact /sdcard/Android/data/com.postcog.lodnarb/files/needle/needle3.cact

adb shell mkdir -p /sdcard/Android/data/com.postcog.lodnarb/files/functiongemma
adb push <model>.litertlm /sdcard/Android/data/com.postcog.lodnarb/files/functiongemma/
```

`python scripts/needle/fetch-needle-android.py --print-adb` prints the Needle commands with
the new ID.

### Instrumented test (`RouterEngineDeviceTest`)

This test takes `-e modelPath /data/local/tmp/<file>` or falls back to the same
`files/functiongemma/` directory. See the test's header in
`native/android-router/androidTest/`.

### Production install layout (not yet reachable)

`lib/router-lifecycle/paths.ts` defines `<documentDirectory>/router/<engine>/models/<version>/`
holding the artifact (named by its manifest) and `manifest.json`. On a device that is
`/data/user/0/com.postcog.lodnarb/files/router/…`, internal storage that `adb push` cannot
reach. Today no install UI calls the lifecycle, and nothing in production calls `prepare`.
Chat turns in a router build are therefore refused as `not-prepared` and escalate to the
chat model. Testing a router as a **chat route** depends on that install path
(`docs/router-backends.md` §6 item 1). This document does not cover it.

## 4. Checklist for a physical test of both engines

1. Install a `full` APK. Engines are present only in `full`; the `default` and
   `npu-scheduling-only` profiles have no router. Open the app once so the external files
   directory exists.
2. Push `needle3.cact` to the Needle path. On the developer screen: bind the service, then
   load and Init (`liblodnarb_needle_jni.so` must load; the JNI symbols are
   `Java_com_postcog_lodnarb_NeedleNative_*`).
3. Push one FunctionGemma `.litertlm` (vendor base or an owner-supplied candidate) to the
   FunctionGemma directory. Load it and confirm a structured decision comes back.
4. Record which weights file was used, by its SHA-256, next to each result. A vendor base
   result and a candidate result are not comparable claims.
