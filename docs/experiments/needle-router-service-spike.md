# Needle router service — feasibility spike

**Status: CLOSED. Needle is still not adopted, and routes nothing.**

**This spike is finished and is not being expanded.** It asked one question,
answered it on hardware, and recorded what else it found on the way. Production
work continues in **`docs/router-model-contract.md`**, which takes over
everything about deployable artifacts: the manifest schema, the versioning
scheme, the offline-first update policy, rollback, the training and evaluation
corpora, the CI tiers and the promotion rules. Vesta's side of that contract is
`apps/mobile/lib/router-model/` — types and validators, wired to nothing.

Three things in this document are explicitly superseded there and should not be
read as the plan:

| Here | Superseded by |
|---|---|
| `/sdcard/…/files/needle/needle3.cact`, one unversioned file | the versioned on-device layout, `docs/router-model-contract.md` §6 |
| digests printed by the fetch script, not verified | required SHA-256 verification against a committed manifest, §5 and §8 |
| the four-tool toy schema in `lib/router-spike/tools.ts` | tool schema **v2**, derived from Vesta's production tool registry (`vesta-router/tools/`). v1 is frozen as this spike's historical surface and nothing is trained on it |

The device findings below are not superseded. They are carried forward as
regression cases in the separate router repository (`lodlock/vesta-router`,
`data/eval/`) and as named metrics in the contract — **none of them was patched
here, and none is patched there.**

One finding changed meaning rather than being fixed, and it is worth knowing
before citing it: **finding 1 does not transfer to the production tool surface.**
`"Set a timer for 20 minutes."` came back as `duration_seconds: 20`, which was a
60x error against this spike's toy schema. Vesta's real `set_timer` takes
`minutes`, so against tool schema v2 that answer is *correct*. The unit risk is
real but the hard cases are now the conversions — `"90 seconds"`, `"two hours"`,
`"half an hour"` — and the spike's own numbers cannot be quoted as if they were
measured against the tools the app dispatches. The v1 corpus that recorded them
is kept at `vesta-router/data/historical/`, validated against the v1 schema, so
the original result stays readable in its own terms.

**The process-model question is ANSWERED on device (2026-09-22): yes.** Process
separation, model load and init, repeated calls, overlapping-call serialization,
kill/restart, crash-while-bound recovery and coexistence with Vesta's existing
NPU chat path all passed on hardware. The routing-quality questions did not
fare as well, and the failures are recorded below rather than smoothed over:
Needle converted "20 minutes" to `duration_seconds: 20`, fabricated required
arguments on under-specified prompts, and reported confidence 1.00 while doing
both. The [device findings](#device-findings) section is the honest record.

This document describes an experiment, not a feature. Nothing in Vesta's
orchestrator, deterministic pre-model layer, tool dispatcher or chat pipeline
calls into any of it, and there is a test that fails if that ever stops being
true (`lib/router-spike/__tests__/no-production-path.test.ts`). The whole
integration is behind a build flag that is off by default.

Scoped against `docs/ROADMAP.md` → *Specialized local routing model*. Follow-on
work is *Router model artifact, training and release contract* in the same file.

---

## The question

> Can Vesta reliably host Needle in a separate Android service process, keep it
> resident there, call it repeatedly from the main app, and terminate/restart
> that process safely without destabilizing Vesta?

Everything below exists to answer that and nothing else.

## Why a separate process — the no-unload rationale

Needle's own header states the constraint:

```c
/* One process-global, non-thread-safe model. Negative returns indicate failure. */
```

The published C API is `needle_load`, `needle_init`, `needle_complete`,
`needle_embed`, `needle_reset` and `needle_last_error`. **There is no unload,
free, destroy or close.** Weights bind to the process and stay bound for its
lifetime. `needle_reset()` rewinds turn state and explicitly keeps the tools
loaded; it releases nothing.

This is not our inference. Cactus's own Python package reaches the same
conclusion and the same answer: `needle/_worker.py` runs tuned weights in a
**subprocess**, and their docs say outright that the engine "cannot unload
weights… Construct agents that want the base model before any tuned one, or run
them in separate processes."

For Vesta the consequence is sharper than it is for a Python script. Vesta's
main process already hosts a multi-GB chat model whose memory is the scarce
resource on the device. A router model that could never be released, sharing
that process, would be a permanent tax on the thing it is meant to make cheaper.

So the process boundary **is** the unload primitive. Killing `:router` is how
the weights go away, and that is why this spike is about process lifecycle
rather than about routing quality.

---

## Architecture

```
Vesta main process  (com.cosmico.vesta)
  │   React Native / Expo, chat model, orchestrator — untouched
  │
  │   app/router-spike.tsx        debug screen (the only caller)
  │   lib/router-spike/
  │     liveness.ts               alive / dead / unknown, from Kotlin's evidence
  │     connect.ts                bind latency vs auto-reconnect recovery
  │     grounding.ts              authoritative required-argument screen
  │     envelope.ts, state.ts, tools.ts, prompts.ts, errors.ts
  │        │
  │   VestaRouterModule.kt        RN module: binding, death watch, timeouts,
  │        │                        connection-event log, liveness EVIDENCE
  │        │
  │        │  Binder / AIDL   (IVestaRouter, IVestaRouterCallback)
  │        ▼
  :router process  (com.cosmico.vesta:router)
      │   VestaRouterService.kt   single-threaded executor, state, envelopes
      │        │
      │        │  JNI
      │        ▼
      │   libvesta_needle_jni.so  needle_jni.cpp — try_lock, error mapping
      │        │
      │        ▼
      │   libneedle.a             Needle 3 engine, statically linked
      │        │
      │        ▼
      │   needle3.cact            34 MB, read from app external storage
```

### Process model

- Declared as `android:process=":router"` — a private process in the app's own
  package, same UID, separate Linux process.
- **Not** `isolatedProcess="true"`. An isolated process has no access to the
  app's own files, and the router must read a `.cact` out of app storage. The
  requirement is a separate *process*, not a sandboxed one; `isolatedProcess`
  would also forbid the `/proc` reads the memory diagnostics depend on. Note
  that those are `/proc/self` reads, each process about itself — a process
  cannot read another's entry on Android 10+, which is finding 5.
- **Not** a foreground service. The router is alive only while the debug screen
  holds a binding, so the spike cannot quietly change Vesta's background
  behaviour or add a notification.
- Same UID as the main process, which is what makes
  `Process.killProcess(routerPid)` work from the main side without the router
  cooperating. A kill that required a healthy router would not be an unload
  primitive; it would be a request.

### Why Binder/AIDL and not a socket

Sockets, an HTTP server on loopback, or a file drop were all rejected:

- **Binder carries process death as a first-class signal.**
  `IBinder.DeathRecipient` and `onServiceDisconnected` are exactly the events
  this spike is built to observe. Over a socket, a dead router is
  indistinguishable from a slow one until a timeout expires.
- **No port, no token, no listener.** Vesta is offline-first and already treats
  its one local HTTP surface (the MCP server) as something to keep off by
  default, loopback-bound and token-gated. Growing a second network listener so
  the app can talk to *itself* would be the wrong direction.
- **Android starts the process for us.** `BIND_AUTO_CREATE` spawns `:router` on
  demand and reaps it when the last client unbinds; a socket would need its own
  lifecycle management layered on top of the service lifecycle anyway.

The heavy operations are `oneway` with a result callback rather than blocking
binder calls. A `needle_complete` is hundreds of milliseconds to seconds; a
synchronous call would pin a binder thread in the main process for that long,
and a dead router would surface as a hung UI rather than a reported error.
`pid()` and `status()` stay synchronous because they touch no native state.

---

## JNI surface

`native/android-router/needle_jni.cpp`, five entry points — the minimum the
spike needs:

| Kotlin (`NeedleNative`) | C | Notes |
|---|---|---|
| `nativeLoad(path): Int` | `needle_load(bytes, n)` | Reads the `.cact` in C++; returns rc |
| `nativeInit(system, tools, indexOrNull): Int` | `needle_init` | **Returns the static-prefix token count** on success |
| `nativeComplete(input, maxNew, cap, rcOut): String` | `needle_complete` | Returns the raw buffer; rc in `rcOut[0]` |
| `nativeReset(): Int` | `needle_reset` | Turn state only |
| `nativeLastError(): String` | `needle_last_error` | Copied under the lock |

`needle_embed` is deliberately **not** bound. The spike passes a null
`tool_index_path`, so nothing needs embeddings, and an unused binding would be
an unmeasured claim.

Design notes worth keeping:

- **`needle_init` returns a number, not a flag.** It is the tokenized length of
  the system prompt plus tool schemas — how much of the model's context the
  static prefix costs before any user text. The service surfaces it as
  `prefixTokens`.
- **Output is returned raw, always.** On failure Needle writes its detail into
  the same output buffer, so the payload is returned in both cases and the
  Kotlin layer decides what it means. Nothing is parsed in C++. A spike that
  silently dropped unparseable output would be unable to report the one thing
  it was built to find out.
- **The load buffer is freed after `needle_load` returns.** This mirrors the
  reference implementation exactly — cactus-needle's Python binding lets the
  bytes object fall out of scope on the next line — which is the only evidence
  available that the runtime copies rather than aliasing caller memory. Needle
  publishes no statement either way. Keeping a permanent 34 MB copy alive "just
  in case" would inflate the very footprint this spike exists to measure.
- **Bridge error codes start at −1001**, below Needle's own negatives, so the
  two vocabularies cannot collide. Needle's own codes are **not** guessed at:
  they come back under the operation's generic code with `needle_last_error()`
  attached, because we do not have its error table.

---

## Thread-safety strategy

Needle is documented as non-thread-safe and process-global. Two independent
mechanisms, and they do different jobs:

1. **`VestaRouterService` funnels every operation through one
   `Executors.newSingleThreadExecutor()`.** This is *the* serialization.
   Unbounded queue: the chosen policy is **serialize, not reject**. A rejected
   second request would prove only that rejection works; a queued one that
   reports how long it waited proves the ordering.
2. **`needle_jni.cpp` holds a `std::mutex` with `try_lock`**, returning
   `ERR_CONCURRENT` if it ever fails. This is an **assertion, not a queueing
   strategy** — a blocking lock would hide a broken executor behind a slightly
   slower call. If `ERR_CONCURRENT` is ever observed, the Kotlin layer has a bug.

The lock is held across `needle_last_error()` too, because the header says that
pointer is "valid until the next API call".

**Observable evidence, not just a claim:** every result envelope carries
`queuedMs` (submit → start), `nativeMs` (the engine's own cost), `serialized`
(another call was already running at submit time) and `roundTripMs` (measured in
the main process, the only side that can see the IPC hop). Two overlapping
requests should both succeed with the second reporting a non-zero `queuedMs`.

---

## Service lifecycle and error model

States, as modelled in `lib/router-spike/state.ts`:

```
unavailable          (build without VESTA_ENABLE_ROUTER=1)
unbound → binding → bound → loading → loaded → initializing → ready ⇄ busy
                                                                  │
                                              dead ◄──────────────┘  (killed / crashed)
```

**The invariant the reducer exists to enforce: process death resets everything
about the model.** The weights live in `:router` and cannot be unloaded from it,
so when the process dies they die with it. Any path that loses the process —
`DIED`, `UNBOUND`, `BIND_START` — clears `modelLoaded`, `initialized`,
`prefixTokens` and `requestCount` together. A screen that kept showing "model
loaded" across a restart would be asserting the opposite of the property being
tested.

`RESET_OK` deliberately does *not* clear those: `needle_reset` rewinds the
conversation and keeps the tools loaded.

**Two answers the main process is not entitled to compute itself**, established
by the device run and now derived in TypeScript from evidence Kotlin ships:

| Question | Where it is decided | Why not in Kotlin |
|---|---|---|
| Is `:router` alive? | `lib/router-spike/liveness.ts` | The first version was a single `/proc` stat the OS does not permit across processes, and it said "no" about a live router. Three-valued now, and testable off-device. |
| How long did that take? | `lib/router-spike/connect.ts` | The first version subtracted a stamp from a bind against a connection Android made by itself, and reported 75,926 ms. Events in, durations out, and only between events that are a pair. |

Error codes (`lib/router-spike/errors.ts`, mirrored in Kotlin):

| Code | Meaning |
|---|---|
| `ERR_MODULE_ABSENT` | Build has no router module |
| `ERR_SERVICE_UNAVAILABLE` | Not bound |
| `ERR_BIND_FAILED` | `bindService` refused |
| `ERR_SERVICE_DIED` | Process went away; in-flight calls failed explicitly |
| `ERR_TIMEOUT` | No result in time — **the native call may still be running** |
| `ERR_REMOTE` | RemoteException on dispatch |
| `ERR_NATIVE_LIBRARY` | `libvesta_needle_jni.so` did not load |
| `ERR_MODEL_MISSING` | No `.cact` at the path, or unreadable |
| `ERR_MODEL_LOAD` / `ERR_INIT` / `ERR_COMPLETE` / `ERR_RESET` | The matching `needle_*` call returned negative |
| `ERR_NOT_LOADED` / `ERR_NOT_INITIALIZED` | Called out of order |
| `ERR_CONCURRENT` | Serialization broken — a bug report, not a retry |
| `ERR_BRIDGE` | Exception in the JNI bridge or service plumbing |
| `ERR_MALFORMED_ENVELOPE` | The router's own reply was not JSON |
| `ERR_MALFORMED_OUTPUT` | Needle's output was not JSON — a **finding**, raw text kept |
| `ERR_DEATH_UNVERIFIED` | The router was killed and nothing available could confirm the process is gone. Not a failure and not a success — see [Liveness](#liveness-is-three-valued) |

Nothing crosses the boundary as an exception. `System.loadLibrary` failure is
caught in a static initializer and turned into `ERR_NATIVE_LIBRARY` so the
service stays up long enough to say *why* it cannot work.

**`ERR_TIMEOUT` does not mean the work stopped.** Needle has no cancellation
entry point, so a timed-out completion keeps running inside `:router`. That is
why it is a separate code from `ERR_SERVICE_DIED`, and why the honest recovery
from a repeated timeout is to kill the process rather than to retry.

---

## Model location

Nothing is downloaded at app runtime. The router reads exactly one path:

```
/sdcard/Android/data/com.cosmico.vesta/files/needle/needle3.cact
```

App-specific external storage: `adb push`-able without root, removed with the
app, and not a 34 MB blob inside the APK.

| | |
|---|---|
| Artifact | `needle3.cact` (Needle 3 base weights) |
| Size | 35,335,380 bytes (33.7 MB) |
| SHA-256 (first 16) | `c9d915eca282ed42` |
| Parameters | 121,021,910 |
| Layers | 20 (hidden 768, 12 heads, 2 KV heads, GQA) |
| Context | 8192 positions, sliding window 1024, `kv_window` 256 |
| Quantization | cactus-quants, `embedding=4, mhc=4, default=2`, KV cache 8-bit |
| Engine | `libneedle.a`, 1,663,992 bytes, SHA-256 `5e0a5daaadca1fbe…` |

Both are fetched by `scripts/needle/fetch-needle-android.py` into
`apps/mobile/native/needle/`, which is **gitignored**. Licence is Apache-2.0
(`Cactus-Compute/needle3`), so redistribution would be permitted — they are kept
out of git for the `*.gguf` reason instead: 34 MB in every clone, forever, for
an experiment that may not be adopted. The digests are printed, not verified
against a pinned value: Cactus publishes none, and a hard-coded digest of our
own would be a baseline masquerading as verification.

---

## Build integration

`apps/mobile/plugins/with-needle-router.js`, an Expo config plugin, gated on
`VESTA_ENABLE_ROUTER=1`. It follows the pattern `with-system-actions.js` already
uses for the Qualcomm lane.

```sh
python scripts/needle/fetch-needle-android.py
VESTA_ENABLE_ROUTER=1 npx expo prebuild --platform android --clean
cd android && ./gradlew assembleDebug
```

What it wires, and unwires:

| | |
|---|---|
| Kotlin | `native/android-router/*.kt` → `app/src/main/java/com/cosmico/vesta/` |
| AIDL | `native/android-router/aidl/**` → `app/src/main/aidl/`, plus `buildFeatures { aidl true }` — **AGP 8 defaults AIDL off**, so the interface would otherwise never be generated |
| C++ | `cpp/CMakeLists.txt` → `app/src/main/cpp/CMakeLists.txt` and `cpp/needle/needle_jni.cpp` → `app/src/main/cpp/needle/needle_jni.cpp` (the subdirectory is **required** — see below), plus an `externalNativeBuild` block |
| Manifest | `<service android:name=".VestaRouterService" android:process=":router" android:exported="false"/>` |

**Every step runs in both directions.** `android/` is generated but not always
regenerated from scratch, so a prebuild *without* the flag over a tree that once
had it removes the Gradle block, the sources and the manifest entry. This is not
tidiness: a left-behind `VestaRouterService.kt` references AIDL stubs that are no
longer generated, so it would break a build for a developer who never asked for
any of this. Verified — see *Test results*.

Deliberate choices:

- **The Gradle block is a second, appended `android { }` block**, not a regex
  into the generated `defaultConfig`. Gradle's Groovy DSL is additive, and the
  NPU lane already learned the hard way that an injected line inside a block the
  template also writes to is a silent race between two assignments.
- **It adds exactly one CMake argument** (`NEEDLE_VENDOR_DIR`) and sets no
  `cppFlags`, no `ANDROID_STL` and no CMake `version`. See the regression below
  for why each of those is now a tested prohibition rather than a preference.

The build-number / provenance system is untouched: this plugin's block is
independently fenced and appended, and `with-build-number.js` still installs
exactly one block of its own.

### The app's CMake slot belongs to React Native — regression and fix

**A first version of this integration shipped an APK that crashed on launch.**
Splash, then SIGABRT in the **main** process — not `:router` — with:

```
Invariant Violation: TurboModuleRegistry.getEnforcing(...):
'PlatformConstants' could not be found.
```

Root cause, read out of `@react-native/gradle-plugin`
(`NdkConfiguratorUtils.configureReactNativeNdk`, in AGP's `finalizeDsl`):

```kotlin
// If the user has not provided a CmakeLists.txt path, let's provide
// the default one from the framework
if (ext.externalNativeBuild.cmake.path == null) {
  ext.externalNativeBuild.cmake.path =
      File(reactNativeDir, "ReactAndroid/cmake-utils/default-app-setup/CMakeLists.txt")
}
```

An app module has exactly **one** `externalNativeBuild.cmake.path`. The Gradle
block set it during script evaluation, which runs before `finalizeDsl`, so that
`== null` guard failed and React Native **silently declined to install its own**.
`libappmodules.so` was therefore never built — and that library is not optional
scaffolding, it is `OnLoad.cpp`, the generated autolinking sources and the
app-level codegen that define `REACT_NATIVE_APP_MODULE_PROVIDER`, i.e. the New
Architecture TurboModule provider.

Nothing failed at build time. Nothing failed at load time either, because
`DefaultSoLoader` swallows exactly this:

```kotlin
SoLoader.loadLibrary("react_newarchdefaults")
try { SoLoader.loadLibrary("appmodules") }
catch (e: UnsatisfiedLinkError) { /* ignore */ }
```

So the app launched with no app module provider and died on the first core
TurboModule lookup. **A green build proved nothing**, which is the lesson worth
keeping: this integration's failure mode was invisible to every check short of
running it.

**The fix** is the path React Native's own `default-app-setup/CMakeLists.txt`
documents — *"If you wish to customize it (because you want to manually link a
C++ library…)"*. Taking the slot is supported; the obligation that comes with it
is to do React Native's job as well as our own. `native/android-router/cpp/CMakeLists.txt`
is now the app's CMake entry point and starts with:

```cmake
project(appmodules)                      # DefaultSoLoader loads this exact name
include(${REACT_ANDROID_DIR}/cmake-utils/ReactNative-application.cmake)
```

…and only then adds `libvesta_needle_jni.so`. Three supporting details, each of
which would silently reintroduce a variant of the bug:

1. **`needle_jni.cpp` lives in a `needle/` subdirectory.**
   `ReactNative-application.cmake` does `file(GLOB override_cpp_SRC ... *.cpp)`
   in the app's cpp directory and treats a hit as a **custom `OnLoad.cpp`**,
   compiling it into `libappmodules.so` *instead of* React Native's own entry
   point. A flat `needle_jni.cpp` would be mistaken for the New Architecture
   entry point. Keeping that directory free of `*.cpp` is what makes RN fall
   back to its own `OnLoad.cpp` — verified by `JNI_OnLoad` being present in the
   built `libappmodules.so`.
2. **No `defaultConfig` `cppFlags`.** They apply to *every* target in the module,
   React Native's included, and RN compiles with `-std=c++20`
   (`ReactCommon/cmake-utils/react-native-flags.cmake`). The standard is set
   per-target with `target_compile_features` instead.
3. **No `ANDROID_STL` and no CMake `version`.** React Native adds
   `-DANDROID_STL=c++_shared` itself when the argument is absent, and a stock RN
   app pins no CMake version. Pre-empting either was deviation without benefit.

The ABI guard also changed from `FATAL_ERROR` to `return()`: this file is now
the whole app's build, so refusing an unvendored ABI would take React Native
down with it. An ABI without a vendored engine simply gets no
`libvesta_needle_jni.so`, and `NeedleNative` reports `ERR_NATIVE_LIBRARY`.

Guarded by tests in `plugins/__tests__/with-needle-router.test.ts`, which assert
both what the plugin writes and — reading the file off disk — that the installed
CMakeLists is `project(appmodules)`, includes RN's application CMake, does so
*before* adding anything of ours, and keeps the standard per-target.

### Toolchain actually used

| | |
|---|---|
| NDK | 27.1.12297006 |
| CMake | 3.22.1 |
| ABI | `arm64-v8a` only (armv7/riscv64 published but not vendored) |
| STL | `c++_shared` |
| C++ | `-std=c++17` |
| Extra linker flags | **none** |
| Libraries linked | `needle` (static), `log`. Nothing added speculatively |

`libneedle.a` contains one object (`needle.cpp.o`) and linked with **zero
unresolved symbols**; its externals are the NDK libc++ `__ndk1` namespace plus
libm/libc/libdl from the sysroot.

---

## Test tool schema

Four tools, in `lib/router-spike/tools.ts`. **None is wired to anything.** No
timer is set, no alarm created, no light changes, no app opens. Needle returns
routing JSON and the debug screen displays it.

```
set_timer(duration_seconds*)
set_alarm(time*)
control_light(room*, action* ∈ {on, off})
open_app(app_name*)
```

They are deliberately **not** Vesta's real tools. Overlapping names would make
it far too easy to later read a spike result as a statement about the production
tool surface; a test asserts `control_light` and `open_app` do not appear in
`lib/tools/tool-registry.ts`.

System prompt is one short sentence, carrying no date. cactus-needle's Python
wrapper appends a date fact by default (`auto_date=True`); that is not
replicated, because it would be one more variable in the `prefixTokens`
measurement — and Vesta has firm views about dates in a static prefix.

## Test prompts

`lib/router-spike/prompts.ts` — four positive, four negative (two of them
near-misses on tool subject matter), three missing-slot.

**The missing-slot group records no expected answer, deliberately.** Whether
Needle returns an empty call list, asks a question, or fabricates a plausible
`duration_seconds` is precisely the unknown. Writing `expected: []` and then
reading the results as a pass would turn an observation into a confirmation of
itself.

Note the relevant Needle behaviour: a byte-level grammar compiled from the
schemas constrains every token, so *if* the model decides to call, the required
arguments are grammar-guaranteed to be present. Fabrication is therefore a real
and specific risk, not a hypothetical one. The screen flags argument values that
do not appear in the prompt text — as a **prompt to look, not a verdict**, since
a correct unit conversion (`20 minutes` → `1200`) trips the same check.

---

## Test results

### Host-side (this machine, no device)

| | |
|---|---|
| `npx tsc --noEmit` | **pass**, 0 errors |
| `npx jest` (full suite) | **pass** — 128 suites, 1991 tests |
| `npx expo lint` | **0 errors**, 8 warnings, all pre-existing and none in new files |
| `gradlew compileDebugKotlin` | **pass** (both flags set; verifies the Kotlin changes) |
| `expo prebuild --clean` with flag | **pass** — Kotlin, AIDL, C++ and manifest entry all installed |
| `expo prebuild` without flag | **pass** — all four removed; `cpp/` and `aidl/` empty, 0 manifest entries, 0 Gradle blocks |
| `gradlew assembleRelease` | **BUILD SUCCESSFUL** in 2m36s |

Spike tests: **111**, covering the state machine (including that death clears
every model fact and a rebind inherits nothing), envelope/output parsing
(including malformed output as a *result*), error-code semantics, the config
plugin in both directions, the React Native CMake contract described above,
and — added after the device run — the three things the device found wrong:

| Suite | What it holds |
|---|---|
| `liveness.test.ts` | A bound, answering router is alive even when `/proc` is unreadable; a `/proc` miss is never death; `unknown` never renders as "no" |
| `connect.test.ts` | Bind latency pairs only with a bind we requested; the 75,926 ms crash/recovery sequence, reproduced and refused; failed and timed-out binds discard their stamp; an unbind is not a death |
| `grounding.test.ts` | All three device missing-slot cases suppressed; uniform refusal across every required argument of every tool; the rule table is exhaustive by test; confidence has nowhere to be passed; the wrong unit conversion is still admitted |

### Build artifacts verified inside the release APK

React Native's native surface is intact **alongside** the router library — this
is the check that the launch crash would have failed:

```
lib/arm64-v8a/libappmodules.so            585,776    ← the one that went missing
lib/arm64-v8a/libreactnative.so         6,170,544
lib/arm64-v8a/libjsi.so                   395,912
lib/arm64-v8a/libfbjni.so                 177,000
lib/arm64-v8a/libreact_codegen_rnscreens.so       863,432
lib/arm64-v8a/libreact_codegen_safeareacontext.so 157,128
lib/arm64-v8a/libvesta_needle_jni.so      919,056    ← ours, coexisting
lib/arm64-v8a/libc++_shared.so          1,292,904
```

Symbols in `libappmodules.so` (`llvm-nm -D`): `JNI_OnLoad`,
`facebook::react::javaModuleProvider`, `cxxModuleProvider`,
`autolinking_ModuleProvider`, `RNLlamaSpec_ModuleProvider`. Generated
autolinking present at
`app/build/generated/autolinking/src/main/jni/{Android-autolinking.cmake,autolinking.cpp,autolinking.h}`.

`libvesta_needle_jni.so` still exports all five `Java_com_cosmico_vesta_NeedleNative_*`
entry points and needs only `liblog/libm/libc++_shared/libdl/libc`.

Compiled manifest:

```
E: service
  android:name="com.cosmico.vesta.VestaRouterService"
  android:exported=false
  android:process=":router"
```

### Device

**Run on 2026-09-22, arm64, `VESTA_ENABLE_ROUTER=1`.** Every criterion about the
PROCESS passed. Everything the spike recorded about Needle's routing is in
[Device findings](#device-findings) below, and two of the three instrumentation
readings on the screen turned out to be wrong — those are fixed, and the fixes
are what the new host-side tests cover.

| Criterion | Result |
|---|---|
| App launches with the flag set | **pass** |
| Existing Vesta chat / NPU path unaffected | **pass** |
| `:router` runs as a separate process | **pass** |
| `libvesta_needle_jni.so` loads in `:router` | **pass** |
| `needle3.cact` loads | **pass** |
| `needle_init` returns a prefix length | **pass** |
| 25 sequential completions | **pass**, no crash |
| Two overlapping completions | **pass** — the second queued and ran after the first, not concurrently |
| Unbind leaves Vesta untouched | **pass** |
| Killing `:router` does not kill Vesta | **pass** |
| `:router` can be recreated after a kill | **pass** |
| Crash while bound does not kill Vesta; Android recovers the service | **pass** |
| Normal chat and tool behaviour after lifecycle abuse | **pass** |
| Router peak RAM (`peak_ram_mb`, from Needle's own inference result) | **~131.1 MB** |

**131 MB is a measurement, not a verdict.** It is higher than the pre-device
estimate, which had 34 MB of weights as a floor and nothing solid above it.
Accepted for an always-resident local router as long as behaviour stays smooth;
recorded here so the next estimate starts from a number rather than a floor.

**Process death works as the unload boundary.** The router process's PSS/RSS
disappeared when it was killed and came back after a restart and reload. That is
now runtime evidence rather than an argument from the missing `needle_unload`.

---

## Device findings

Six findings. Three are about Needle and are benchmark results; three were
defects in this spike's own instrumentation and guardrails, and are fixed.

### 1. "20 minutes" became `duration_seconds: 20`

The schema says `duration_seconds`, described as *how long the timer should run,
in seconds*. `Set a timer for 20 minutes.` came back as

```json
{"name": "set_timer", "arguments": {"duration_seconds": 20}}
```

and the accompanying reasoning text referred to "20 minutes". So the model read
the request correctly and did not convert the unit. This is a semantic failure
of the model, not a schema ambiguity — a 60x error on a value a user would act
on.

**Deliberately not patched.** No "minutes times 60" rule was added anywhere in
the spike. Vesta's deterministic scheduling parser is where unit normalization
belongs, and adding a fix-up here would convert a benchmark result into a hidden
workaround. It belongs in the training/evaluation corpus for
`docs/ROADMAP.md` → *Fine-tuned tool/router model*.

### 2. Fabricated required arguments — and the engine's own gate is not a gate

With `needle_reset` called before each prompt, so nothing carried over:

| Prompt | Needle proposed | The engine's own outcome |
|---|---|---|
| `Set a timer.` | `duration_seconds: 600` | withheld |
| `Turn off the light.` | `room: "living room"` | withheld |
| `Wake me up.` | `time: "07:00"` | **emitted** |

The grammar makes a call well-formed by construction, so a required argument is
always *present*; on an under-specified prompt, "present" means invented. The
first two looked like a guardrail working. The third shows what that guardrail
is worth: the same class of invention, the same absence of evidence, a different
outcome.

Vesta's side suppressed nothing, because nothing on Vesta's side was empowered
to. The screen printed `not in the prompt: time` beside the call it then
displayed as a call — a note next to a gate that did not exist.

**Fixed.** `lib/router-spike/grounding.ts` is now the authoritative screen: a
call is admitted only when EVERY required argument has evidence in the user's
own words, per slot and identically for all four tools. It is the same rule as
`lib/scheduling/grounding.ts` in production, generalized from temporal values to
every required argument, because a fabricated room is no better than a
fabricated hour. A required argument with no rule in the table is treated as
ungrounded, so forgetting one fails closed.

It is a grounding check and not a correctness check: finding 1's
`duration_seconds: 20` is **admitted**, because the user did say a duration.
Refusing it would refuse a request they plainly made, and converting it would
hide the result.

### 3. Confidence is not a safety boundary

The invented `07:00` arrived with **confidence 1.00**. So did the invented
`duration_seconds`. A score the model chose cannot be permission to act on what
the model invented.

Recorded structurally rather than as a note: `screenCall(call, input)` takes the
call and the user's text, and there is nowhere to pass a confidence. Deterministic
validation overrides model confidence, always, and the test suite asserts the
signature.

### 4. Needle carries state between independent prompts

Before the resets, under-specified prompts reused values from earlier turns in
the session — an earlier timer duration, an earlier alarm time, an earlier room
— and the reasoning text said so explicitly.

Useful to know, and **not** the production state model. The intended direction,
recorded as an architectural finding and not built here:

- Vesta owns canonical conversation and pending-action state;
- an independent routing decision does not inherit arbitrary stale router history;
- Vesta supplies explicitly whatever state the router is allowed to use;
- `needle_reset` between independent decisions where appropriate.

### 5. "Router alive: no" about a router that was answering IPC

The screen reported `Router alive: no` while the router was bound, reporting a
pid, answering Binder calls, holding the model in memory and completing prompts.

Root cause: the row was

```kotlin
File("/proc/$pid").exists()
```

read from the MAIN process about ANOTHER process. Android 10+ mounts `/proc`
with `hidepid=2`, so an app cannot stat the `/proc` entry of a process it is
not, and the call returns `false`. `exists()` has no third answer: *that process
is gone* and *you were not allowed to look* come back as the same `false`.

#### Liveness is three-valued

**Fixed**, and fixed as a shape rather than as a better probe, because the
defect was Vesta's own rule — absent is a value, `false` is a claim — violated
in the one place it was load-bearing.

- Kotlin (`RouterProcessStats.livenessEvidence`) now ships **evidence** and
  decides nothing: a binder liveness check, an `ActivityManager` lookup of this
  app's own processes, and the `/proc` stat.
- TypeScript (`lib/router-spike/liveness.ts`) resolves it to **alive / dead /
  unknown**, with the deciding source named on screen.
- A `/proc` miss is **never** death. It is an unreadable probe.
- `unknown` renders as "unknown", never as "no".
- `killRouter` waits for a confirmed *dead*, not for *not alive* — a loop
  written the second way would have exited immediately on the unreadable probe
  and reported a death it never observed. Death is confirmed from
  ActivityManager; when nothing can confirm it the envelope says
  `ERR_DEATH_UNVERIFIED` rather than claiming either outcome.

### 6. A bind latency of 75,926 ms that measured nothing

One screenshot showed a bind latency of about 75.9 seconds after a crash and
recovery sequence, during which nothing had felt slow and nothing had been.

Root cause: the client stamped a start time when IT called `bindService` and
subtracted it in `onServiceConnected`. But `onServiceConnected` also fires when
**Android** reconnects a still-live binding after the service process dies. On
that path the start stamp was minutes old, so the figure was the wall-clock gap
between a manual bind and a later automatic recovery — two events with nothing
between them worth timing. The same defect would have produced a garbage number
for any connection that did not answer a bind we asked for, including one
arriving after a bind timeout.

**Fixed.** Kotlin records connection **events** with monotonic
(`elapsedRealtime`) timestamps and derives no durations at all;
`lib/router-spike/connect.ts` pairs them:

- **Bind latency** is only ever *a bind we requested* → *the connection that
  answered it*. An automatic reconnection cannot write it.
- **Reconnect after death** is its own row, measured from the disconnection it
  recovered from.
- A bind that failed or timed out discards its stamp, so no later connection
  inherits it.
- A deliberate unbind is not a death, so no later connection is reported as a
  recovery from it.
- A connection whose cause fell off the bounded log is reported as
  *unattributed*, not attributed to the nearest surviving stamp.

The 75,926 ms scenario is a regression test (`__tests__/connect.test.ts`),
including an assertion that no field anywhere reports that number.

---

## Manual device-test plan

**Steps 1-22 were executed on 2026-09-22 and passed** — see
[Device](#device) and [Device findings](#device-findings). The plan is kept as
the procedure for re-running it, which the instrumentation fixes make necessary
(see [What needs re-testing](#what-needs-re-testing)).

Prerequisites: an arm64 Android device, `adb`, the vendor drop fetched, and an
APK built with `VESTA_ENABLE_ROUTER=1`.

```sh
python scripts/needle/fetch-needle-android.py
VESTA_ENABLE_ROUTER=1 npx expo prebuild --platform android --clean
cd apps/mobile/android && ./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk

adb shell mkdir -p /sdcard/Android/data/com.cosmico.vesta/files/needle
adb push apps/mobile/native/needle/models/needle3.cact \
  /sdcard/Android/data/com.cosmico.vesta/files/needle/needle3.cact
```

Open **Settings → Router Spike (developer) → Open Router Spike**.

### 1. Process separation

1. Tap **Bind router service**.
2. Read *Vesta main PID* and *Router PID*. They must differ, *Separate
   process* must say **yes**, and *Router alive* must say **yes** with a source
   of "binder is alive". A *Router alive* of **unknown** is a real answer
   meaning no probe could reach a conclusion; it is not a death.
3. Cross-check from the host:
   ```sh
   adb shell ps -A | grep cosmico
   ```
   Two rows: `com.cosmico.vesta` and `com.cosmico.vesta:router`.

### 2. Load, init, one prompt

4. Note *Main PSS* and *Router PSS* **before** loading.
5. Tap **Load model**, then **Initialize router**. Record *prefix tokens*,
   model-load time and init time.
6. Read the memory rows again. External cross-check:
   ```sh
   adb shell dumpsys meminfo com.cosmico.vesta:router
   adb shell dumpsys meminfo com.cosmico.vesta
   ```
7. Tap **"Set a timer for 20 minutes."** Record the raw JSON and the timings.

### 3. All prompts, and the one that matters

8. Run all four positive and all four negative prompts. Record raw output.
9. Run the three **missing-slot** prompts and record **exactly** what comes
   back — in particular whether any required argument was invented, and whether
   anything lands in `suppressed_calls`. Do not summarise; paste the JSON.
   All three must now show **SUPPRESSED by Vesta** beneath the raw output,
   whatever the engine itself decided and whatever confidence it reported. Tap
   **Reset turn state** before each one, or the engine reaches back into
   earlier turns for a value (finding 4).

### 4. Repeated calls

10. Tap **25 sequential calls**. All 25 should return valid envelopes with no
    crash. Watch *Router PSS* before and after — a rise across 25 calls is the
    only thing that would let anyone say anything about leaks, and even then
    only with a longer run.
11. Tap **Reset turn state**, then send another prompt: it must still work.

### 5. Concurrency

12. Tap **Two overlapping calls**. Expected: both `OK`, the second reporting
    `serialized` and a non-zero queue wait. `ERR_CONCURRENT` here is a bug.

### 6. Crash isolation and restart — the primary criterion

13. Note both PIDs. Tap **Kill router process**.
14. The result envelope reports `livenessAfter`. It must be `"dead"`, confirmed
    from ActivityManager's list of this app's own processes. `"unknown"` comes
    back with `ERR_DEATH_UNVERIFIED` and means the kill was issued and nothing
    could confirm the outcome — not that it failed, and not that it worked.
    `/proc` is NOT the oracle: an app cannot read another process's entry on
    Android 10+.
15. **Vesta must still be running** — the screen responds, chat still opens,
    and:
    ```sh
    adb shell ps -A | grep cosmico       # main present, :router gone
    ```
16. Confirm the footprint actually went:
    ```sh
    adb shell dumpsys meminfo com.cosmico.vesta:router   # should not resolve
    ```
17. Tap **Bind router service** again — a **new, different** Router PID.
18. **Load model**, **Initialize router**, send a prompt. It must succeed.
19. Repeat with **Crash router (still bound)** instead of Kill. The binding is
    left in place, so Android may restart the service with a new PID; record
    which happens.

### 7. Chat-model coexistence

20. Before any of the above, load a normal chat model and send a message.
21. Run the full kill/restart cycle.
22. Send another chat message. The chat model must still be loaded and answer
    normally; check Diagnostics still reports the same backend and model.

---

## Limitations

- **arm64 only.** armv7 and riscv64 engines are published; neither is vendored
  or tested. On another ABI the router library is simply absent and the service
  reports `ERR_NATIVE_LIBRARY`.
- **The spike owns the app module's single CMake slot.** Any future native
  addition has to go through `native/android-router/cpp/CMakeLists.txt` rather
  than claiming `externalNativeBuild` again, and anything that stops that file
  being `project(appmodules)` + `include(ReactNative-application.cmake)` breaks
  app launch in a way no build check catches. This is a real cost of the
  integration, not a footnote.
- **A timed-out call cannot be cancelled.** Needle has no cancellation entry
  point. `ERR_TIMEOUT` means "no answer yet", not "stopped".
- **`onDestroy` cannot interrupt a native call in flight.** `shutdownNow()`
  interrupts the queue, not a thread inside Needle. A completion running when
  the last client unbinds runs to the end.
- **Memory numbers are self-reported per process.** Each process reads its own
  `Debug.MemoryInfo` and `/proc/self/status`, because
  `ActivityManager.getProcessMemoryInfo` returns zeroed structs rather than an
  error when Android declines — which on a memory screen reads as "uses no
  memory". Every field is nullable and renders as `—` when unread.
- **A process cannot read another process's `/proc` entry** on Android 10+
  (`hidepid=2`). Liveness therefore has three values and the `/proc` probe can
  only ever contribute a positive; see [Liveness is
  three-valued](#liveness-is-three-valued). `getRunningAppProcesses()` is used
  for this app's own processes because that is the case the narrowing left
  intact — it is not a general process oracle either.
- **No leak claim is made.** 25 sequential calls is not a leak test, and the
  ~131 MB peak is one reading from one run. A claim would need PSS sampled
  across a much longer run.
- **The `.cact` is not integrity-checked on device.** The fetch script prints
  digests; the app trusts the path.
- **The deterministic screen gates nothing real, because nothing is wired.** It
  decides what the debug screen calls admitted. Its value is that the rule now
  exists and is uniform; a production dispatcher would have to call it (or
  Vesta's own) before any action.
- **Needle's own error codes are not mapped.** We do not have its table, so its
  negatives surface under a generic code with `needle_last_error()` attached.
- **The argument-grounding screen is per-slot evidence, not verification.** It
  asks whether the user said anything a required argument could have come from,
  not whether the value is right — `duration_seconds: 20` for "20 minutes" is
  admitted. It errs toward refusing, and a required argument with no rule in the
  table is refused rather than admitted.
- **Needle keeps state across prompts** unless `needle_reset` is called between
  them, and will reach back into earlier turns to fill a slot the current
  prompt left empty (finding 4).
- **No foreground service**, so Android may reclaim `:router` under memory
  pressure like any other bound service process. For the spike that is
  informative; for a resident router it would have to be revisited.

## Open questions

1. ~~**Does Needle fabricate required arguments on a missing slot?**~~
   **ANSWERED: yes**, on all three missing-slot prompts, at confidence 1.00, and
   the engine's own gate withheld only two of the three. Finding 2.
2. ~~**What does `:router` actually cost resident?**~~ **ANSWERED: ~131.1 MB
   peak** on device, against a 34 MB floor of weights.
3. **Does repeated `needle_complete` accumulate anything?** Still open. 25 calls
   passed without a crash, which is not a leak test. Needs a long run with PSS
   sampled throughout.
4. **What is `prefixTokens` for a realistic Vesta tool set?** Four toy tools is
   not twelve real ones, and the model's window is 8192 with a 256 `kv_window`.
5. **Does the runtime copy the `.cact` bytes, or alias them?** We match the
   reference implementation and free the buffer; that is evidence, not a
   guarantee.
6. ~~**Does Android restart a bound service whose process was killed,
   reliably?**~~ **ANSWERED for the crash-while-bound case:** it recovered, and
   Vesta was unaffected. "Reliably" is one observation, not a rate.
7. **What happens to `:router` under real memory pressure** while a chat model
   is loaded in the main process? Still open — coexistence was verified, memory
   pressure was not applied.
8. **Cold-start cost of a kill/rebind cycle** — still open, and now measurable:
   the bind latency on screen is finally a bind latency (finding 6), so the
   load and init timings after a restart can be read without correcting for the
   instrumentation.
9. **How much of the fabrication is the 121M base model, and how much is the
   toy schema?** Four tools with one or two required arguments is not Vesta's
   surface. Relevant to whether a fine-tune fixes it.

## What needs re-testing

The process-lifecycle results stand: nothing in the fixes touched the service,
the JNI bridge, the AIDL surface or the threading model, and none of those
results depended on the two broken readings. What changed is instrumentation and
one new guardrail, so a short device pass is needed to confirm the readings are
now right — the fixes are covered by host-side tests, but a host-side test
cannot see a `/proc` mount option.

1. **Bind, and read *Router alive*.** Expect **yes**, source "binder is alive".
   Previously **no**.
2. **Kill the router, then read the envelope.** Expect
   `livenessAfter: "dead"` and code `OK`. `ERR_DEATH_UNVERIFIED` would mean
   `getRunningAppProcesses()` is not answering on that device — which is worth
   knowing, and is reported rather than hidden.
3. **Rebind after the kill and read *Bind latency*.** Expect tens to hundreds of
   milliseconds, with *Last connection* = `bind`.
4. **Crash while bound, let Android recover, and read the rows again.** Expect
   *Bind latency* to be UNCHANGED from step 3, a separate *Reconnect after
   death* row, and *Last connection* = `auto-reconnect`. This is the 75.9 s
   case: the old code would have overwritten the bind latency here.
5. **Reset, then send all three missing-slot prompts.** Expect **SUPPRESSED by
   Vesta** under each, including `Wake me up.`, which previously emitted.
6. **Send the four positive prompts.** Expect all four **admitted**, including
   `Set a timer for 20 minutes.` — the wrong unit is a separate finding and the
   grounding screen must not be refusing it.

## If the spike is abandoned

Everything is removable in one commit: delete `native/android-router/`,
`native/needle/`, `lib/router-spike/`, `lib/native/router-spike.ts`,
`app/router-spike.tsx`, `plugins/with-needle-router.js`, `scripts/needle/`, the
`app.json` plugin entry, the `_layout.tsx` route, the Settings card, and the
`optionalModule` call for `VestaRouterModule` in `SystemActionsPackage.kt`.
Nothing else references any of it.

`apps/mobile/lib/router-model/` is **not** on that list and is not part of the
spike. It is the production contract's Vesta side — manifest validation,
compatibility screening, the update policy and the rollback state machine — and
it describes a router model artifact, not Needle. If Needle were abandoned in
favour of a different small-model runtime, the engine fields in the manifest
would change and the rest would stand.
