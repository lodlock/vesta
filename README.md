<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/mobile/assets/brand/lodnarb-lockup-dark-surface.png" />
    <img src="apps/mobile/assets/brand/lodnarb-lockup-light-surface.png" alt="LODNARB" width="400" />
  </picture>
</p>

<h1 align="center">LODNARB</h1>

<p align="center">
  <strong>Intelligence that never leaves home.</strong>
</p>

<p align="center">
  A local-first Android assistant that runs language models on the device.<br />
  Chat, scheduling, documents and memory — no accounts, no telemetry, no data leaving the phone.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <a href="#"><img src="https://img.shields.io/badge/platform-Android-34A853.svg" alt="Android" /></a>
  <a href="#"><img src="https://img.shields.io/badge/language-TypeScript-3178C6.svg" alt="TypeScript" /></a>
  <a href="#"><img src="https://img.shields.io/badge/offline-first-C07A56.svg" alt="Offline First" /></a>
  <a href="#"><img src="https://img.shields.io/badge/LLM-on--device-8B5CF6.svg" alt="On-device LLM" /></a>
  <a href="#project-status"><img src="https://img.shields.io/badge/status-active%20development-orange.svg" alt="Active development" /></a>
</p>

---

## About this repository

LODNARB, published by PostCog (`com.postcog.lodnarb`), is **a fork of
[Vesta](https://github.com/RisorseArtificiali/vesta) that has diverged
substantially from upstream.** It was renamed from Vesta in version 0.4.0; it
installs as a separate app and does not replace or migrate an existing Vesta
installation. It is the active project here: build
from *this* repository, file issues here, and read this README rather than
upstream's for anything about building or running it.

The original project is the foundation — the orchestrator, the tool system, the
prompt architecture and the app itself started there, and the MIT licence and
copyright are preserved unchanged. See [Upstream and attribution](#upstream-and-attribution).

What this fork has built on top, at a high level:

- **NPU inference without Qualcomm code** — the published app runs GGUF models on
  the Hexagon NPU with [Bestagon](https://github.com/lodlock/Bestagon), an engine
  built from public sources, alongside the ordinary **llama.cpp** path that works
  everywhere.
- **Songs made on the phone** — an optional Music page with the
  [YuE2](https://github.com/lodlock/YuE2-Android) engine, hidden until it is switched on.
- **An optional Qualcomm GenieX / QAIRT adapter** for private builds only: AI Hub
  context bundles, and GGUF models the GenieX model manager owns. It is off by
  default, and the published app contains no Qualcomm code at all.
- **Deterministic spoken scheduling** — timers, alarms, reminders and calendar
  events parsed from what was actually said, without a model in the loop, so a
  scheduling command cannot be hallucinated or mis-rounded.
- **A system-assistant surface** — LODNARB can be set as the Android default
  assistant and answer a spoken scheduling command from the assistant gesture.
- **Offline-oriented model management** — a hub listing filtered to the device's
  own chipset, resumable downloads, manual bundle import, integrity
  verification, and an explicit load/unload lifecycle for the runtime.
- **On-device diagnostics** — which runtime actually produced the last answer,
  with that runtime's own measurements rather than inferred ones.
- **Local memory and document RAG**, carried forward and extended from upstream.
- **Extensible tools** — a declarative tool registry, plus a loopback-only local
  MCP server that exposes read-only tools to an agent on your laptop.

---

## What is LODNARB?

LODNARB is an AI assistant that lives on your phone, not in the cloud. It runs
open language models locally — on the CPU with
[llama.cpp](https://github.com/ggerganov/llama.cpp) (via
[llama.rn](https://github.com/mybigday/llama.rn)), or on a Qualcomm Hexagon NPU
if you build that in — and turns natural language into real device actions:
alarms, calendar events, reminders, timers.

It is a real chat assistant too: ask questions, brainstorm, draft text.
Automation is the bonus, not the whole point.

- **Offline-first.** Chat, actions, memory, and storage all work in airplane
  mode. No API keys, no subscriptions, no telemetry, no analytics, no crash
  reporting. (Voice input is the one optional extra, and it delegates to the
  system speech recognizer — so an offline engine like FUTO Voice Input works
  as-is.)
- **Private by design.** Conversations, memories, and documents stay on your
  device. The app makes exactly one kind of outbound request — downloading a
  model you picked — and a downloaded file is verified against its published
  hash before it is used. See [SECURITY.md](SECURITY.md).
- **Real actions, not just chat.** Natural language maps to native Android
  intents — `"svegliami alle 7"` actually sets a 07:00 alarm.
- **Bring your own model.** Any GGUF runs. Download a curated pick in-app, add
  any HuggingFace GGUF repo, or import your own `.gguf`.
- **Bilingual.** English and Italian.

---

## Screenshots

<p align="center">
  <img src="docs/screenshots/chat.png" width="24%" alt="Real on-device chat" />
  <img src="docs/screenshots/system-actions.png" width="24%" alt="Natural-language actions with a confirmation step" />
  <img src="docs/screenshots/models.png" width="24%" alt="In-app model manager" />
  <img src="docs/screenshots/history.png" width="24%" alt="Conversation history" />
</p>

<p align="center">
  <sub>Real chat · natural-language actions with a confirm step · in-app model manager · conversation history — captured on a Pixel 10 Pro, fully offline.</sub>
</p>

---

## Features

| | |
|---|---|
| 🧠 **On-device LLM** | Any GGUF model on llama.cpp, on the processor, on supported Adreno graphics chips, or on the Hexagon NPU with the Bestagon engine. No cloud, no API calls. |
| ⏱️ **Deterministic scheduling** | Timers, alarms, reminders and events parsed from what you actually said — fillers, stammers and mid-sentence corrections included ("set a uh set a five five minute timer", "alarm for eight… no, eight thirty tomorrow"). No model in the loop, and it asks rather than guessing when a command is ambiguous. |
| ⏰ **System actions** | Alarms, calendar events and read, reminders, timers, navigation, calls, SMS, and contacts search via native Android intents — with a confirmation step before any destructive action. |
| 📥 **Model management** | A curated RAM-aware catalog, resumable downloads, any HuggingFace GGUF repo, local `.gguf` import, integrity verification, and explicit load/unload of the runtime. |
| ⚡ **NPU** | GGUF models on Hexagon with the Bestagon engine, in the published app. See [docs/BIGMOE-BACKEND.md](docs/BIGMOE-BACKEND.md). Private builds can add Qualcomm's GenieX / QAIRT: [docs/NPU-BACKEND.md](docs/NPU-BACKEND.md). |
| 💬 **Real conversation** | A genuine chat assistant, not just a command parser. |
| 📄 **Document RAG** | Import a PDF, Word, text, or Markdown file and ask questions answered from its contents — on-device embeddings, fully offline. |
| 🪪 **Local memory** | Personal facts are extracted and stored locally, then injected into future prompts for continuity. |
| 📄 **Knowledge files** | Import `.md` / `.txt` files as portable, always-offline personal context. |
| 🕘 **Conversation history** | Full persistence with SQLite — browse, switch, and delete past chats. |
| 📱 **Widget and assistant** | A 2×2 quick-chat widget, and LODNARB can be set as the Android default assistant. |
| 🔌 **Local MCP server** | Expose read-only tools (calendar, contacts, document search) to a laptop agent over your LAN, loopback-bound and token-gated. Off by default. |
| 🩺 **Diagnostics** | Which backend produced the last answer, with that runtime's own numbers — recorded at the point of execution, never inferred. |

---

## Install LODNARB (no build needed)

Official APKs are published on this repository's **GitHub Releases** page,
signed with PostCog's permanent release key. You need no signing key and no
build tools: download `lodnarb-<version>.apk`, open it on the phone (allow
*install unknown apps* when asked) or run `adb install lodnarb-<version>.apk`.
Later official APKs install over it and keep your data.

To check that an APK really is official, compare its signing certificate with
the official SHA-256 fingerprint:

```text
CB:75:2B:5C:A0:5C:AF:FE:4C:CE:B7:0B:3D:C2:86:6D:6C:C6:B7:C1:C2:F3:B9:C7:D2:48:38:9A:CE:65:79:CB
```

using `apksigner verify --print-certs <apk>` from the Android SDK
build-tools. A build signed with any other key — your own, a community
developer's, or a debug key — **cannot update an official install** (or vice
versa) without uninstalling first, which deletes the app's data. Details:
[docs/RELEASING.md](docs/RELEASING.md#installing-an-official-apk).

---

## Quick start

> LODNARB is an Expo app with native Kotlin modules, so it runs as a
> **development build** (not Expo Go). You build it once with the native
> toolchain, then iterate over Metro.

### Prerequisites

- **Node.js** 22.13+ (React Native 0.88 requires `^22.13 || ^24.3 || >=26`)
- **Java (JDK) 17** — required by the Android Gradle build (Gradle 9.4, AGP 9.2)
- **Android SDK** — easiest via [Android Studio](https://developer.android.com/studio),
  with **Android SDK Command-line Tools** installed (SDK Manager → SDK Tools)
  and `ANDROID_HOME` pointing at the SDK. The build needs SDK platform 37,
  build-tools 37.0.0, NDK 27.1.12297006 and **CMake 3.31.6** (declared in
  `app.json` through `expo-build-properties`; its Ninja 1.12.1 is what makes
  deep `node_modules` paths build on Windows). `scripts/setup-android.js`
  installs exactly these.
- **Windows only:** long paths enabled (`LongPathsEnabled=1`; the setup command
  checks it and prints the administrator command if it is off).
- **Python 3** — only for the `full` and `public` profiles (the router's
  Needle engine is fetched, not committed).
- An **Android device** (with USB debugging) **or** an emulator

### Build and run

```bash
# 1. Clone this repository
git clone https://github.com/lodlock/vesta.git
cd vesta/apps/mobile

# 2. Use Java 17 and point at your Android SDK (macOS + Homebrew example)
export JAVA_HOME=/opt/homebrew/opt/openjdk@17
export ANDROID_HOME="$HOME/Library/Android/sdk"

# 3. One-time setup: npm dependencies (exactly the lockfile), the SDK packages
#    the build declares, licences, and — for --profile full or all — the Needle
#    engine. Repeatable; it skips anything already in place. --check only reports.
node ../../scripts/setup-android.js            # or: npm run setup:android

# 4. Generate the native Android project
npx expo prebuild --platform android

# 5. Build, install, and launch on a connected device or running emulator
npx expo run:android
```

`setup-android.js` reads the SDK versions from React Native's version catalog
and `app.json`, so it cannot drift from the build; it never writes into the
generated `android/` tree. CI runs the same command
(`--profile default --skip-npm --accept-licenses`).

The first build compiles the llama.cpp engine via the NDK and takes a while
(~10–25 min). Later runs are fast — Metro hot-reloads your JS instantly.

`apps/mobile/android/` is **generated** by `expo prebuild` and is not the source
of truth. Native changes belong in `apps/mobile/native/` and
`apps/mobile/plugins/`.

### Running on a physical phone

1. On the phone: **Settings → About phone → tap "Build number" 7×** to unlock
   Developer Options, then **Settings → System → Developer options → enable
   "USB debugging."**
2. Connect the phone with a **data** USB cable and accept the **"Allow USB
   debugging?"** prompt.
3. Confirm it is detected: `adb devices` should list it as `device` (not
   `unauthorized`).
4. Run `npx expo run:android`. If the app loads to an error screen because it
   cannot reach Metro over Wi-Fi, route Metro through the cable with
   `adb reverse tcp:8081 tcp:8081` and reload.

### Get a model

LODNARB ships with **no model bundled** — you choose what to download and keep.

1. Open the app → tap the **"no model"** banner (or **Settings → Manage
   Models**) to open the **Models** screen.
2. Pick one and tap **Download** (progress, resume, cancel). The first model you
   install activates automatically.
   - Or **Add from HuggingFace** — paste any public GGUF repo and pick a quant.
   - Or **Import** a local `.gguf` you already have.
3. Switch the active model or **Delete** any you don't want, anytime.

**Recommended (curated, RAM-aware):**

| Model | Best for | Size (Q4_K_M) |
|---|---|---|
| **Qwen3 4B Instruct (2507)** | Most modern phones — fast (non-thinking) + strong tool calls | ~2.5 GB |
| Qwen3 1.7B | Low-RAM phones / fastest | ~1.1 GB |
| Qwen3 8B | Flagships with 12 GB+ RAM | ~5 GB |
| Nomic Embed v1.5 | On-device document search (RAG) — pair with a chat model | ~90 MB |

All Apache-2.0. On Adreno (Snapdragon) devices, llama.cpp's GPU backend only
works with some quants (`Q4_0` is the best choice); on CPU-bound SoCs (e.g. Pixel's Tensor G5),
`Q4_K_M` is ideal.

---

## Android builds

The app that GitHub publishes is a third kind, the profile `public`: Bestagon for the
NPU, the router, music, and no Qualcomm code ([docs/RELEASING.md](docs/RELEASING.md)).
This section is about building it yourself without that profile.

There are two kinds of Android build, and **which one you get is decided at
`expo prebuild` time by environment variables** — not by a Gradle flag, and not
by anything you can change afterwards. Prebuild is what writes the native
project; if the variable was not set when it ran, the resulting `android/`
directory has no Qualcomm bridge in it and no later Gradle command can add one.

| Variable | Effect | Set it before |
|---|---|---|
| `LODNARB_ENABLE_NPU=1` | Adds the Qualcomm GenieX dependency and the native NPU bridge, and pins `minSdk` 27, `arm64-v8a` only, legacy native-library packaging. | `expo prebuild` |
| `LODNARB_SCHEDULING_ONLY=1` | Drops `READ_CONTACTS` from the manifest — a smaller permission set for scheduling-focused use. Contact-dependent tools then decline honestly instead of breaking. | `expo prebuild` |
| `LODNARB_ENABLE_ROUTER=1` | Adds the experimental tool-routing lane: the `:router` service, the Needle JNI and the LiteRT-LM FunctionGemma runtime. | `expo prebuild` |

> [!IMPORTANT]
> **Omitting `LODNARB_ENABLE_NPU` produces a build with no Qualcomm native bridge
> at all.** That is the default and it is a working build — it reports the NPU
> unavailable and runs every model on llama.cpp. But it will never run a Qualcomm
> bundle, and the Diagnostics screen will say the runtime is not in this build.
> If you wanted Qualcomm's runtime, you must re-run `expo prebuild --clean` with the
> variable set.

Both variables accept `1` or `true`. Full Qualcomm setup, licensing, the model
bundle format and the runtime error-code table:
**[docs/NPU-BACKEND.md](docs/NPU-BACKEND.md)**.

### The supported release build: a profile (Windows PowerShell)

Because the variables are prebuild inputs, setting them in a shell before
`gradlew assembleRelease` over an already-generated `android/` changes nothing —
Gradle packages whatever that tree contains. Several APKs from one commit once
shipped without the Qualcomm bridge exactly that way. The supported entry point
takes the shell out of the question:

```powershell
.\scripts\build-release.ps1 -Profile full -Signing development   # NPU on, Router on, Scheduling-only off
```

(`-Signing` is required; see [Release signing](#release-signing) for the
community and official modes.)

It sets (or clears) every variable from one profile table
(`apps/mobile/plugins/build-features.js`), runs a clean prebuild, checks the
feature stamps the plugins wrote into the generated tree, assembles with
`-PlodnarbExpectedProfile=full`, then checks the APK's own embedded provenance —
and stops at the first mismatch with the exact field (`Expected NPU=on;
generated stamp says off.`). Other profiles: `default` (everything off) and
`npu-scheduling-only` (the older sequence: NPU + reduced permissions, no
router). `-DryRun` prints the plan and runs nothing.

The script also proves the prebuild really regenerated the tree (Expo exits 0
when you decline its dirty-tree prompt, so the exit code alone is not proof),
checks that the APK carries this run's build number and the commit at HEAD,
and restores your shell's `LODNARB_*` variables exactly when it finishes,
whatever the outcome.

A raw `gradlew assembleRelease` over an existing tree still works; it prints
which features that tree was generated with, and warns when the tree predates
feature stamping. Passing `-PlodnarbExpectedProfile=full` makes it fail on a
mismatch — but only in a tree generated after this check existed. An older
tree has no check in it and ignores the property. The Diagnostics **Build** card shows the same facts as *Built
with NPU / Router / Scheduling-only* — `on`, `off`, or `not recorded` for an APK
built before stamping existed. That is the build's content, not the device's
runtime capability, which the runtime sections report separately.

### Release signing

Every release build names one of three signing modes, and there is no default
and no fallback between them:

```powershell
.\scripts\build-release.ps1 -Profile full -Signing community -PromptForCredentials  # your own key
.\scripts\build-release.ps1 -Profile full -Signing development                      # debug key, non-production
.\scripts\build-release.ps1 -Profile full -Signing official -PromptForCredentials   # PostCog only
```

- **community** — your own key, generated with `keytool`, with your own
  certificate fingerprint in `LODNARB_COMMUNITY_CERT_SHA256`. You need no
  PostCog credential and never touch the official pin.
- **development** — the template's debug key, announced as non-production.
- **official** — PostCog's permanent key; its certificate must equal the public
  pin in `apps/mobile/signing/release-cert.sha256`.

Before packaging, Gradle opens the selected keystore (PKCS12 or JKS) and
checks its certificate; afterwards the script checks the APK's actual signer.
A missing, wrong or incomplete key stops the build, and the configuration is
checked before any password prompt and before a build number is allocated.

Official and community builds need one explicit credential source:
`-PromptForCredentials` (safer) passes the passwords to that one Gradle run
without writing them anywhere; `-StoredCredentials` reads
`LODNARB_<OFFICIAL|COMMUNITY>_STORE_PASSWORD` and `…_KEY_PASSWORD` from your
user-level `gradle.properties`, so the build can run unattended at the cost of
a plaintext password at rest.

Write Windows paths in `gradle.properties` **with forward slashes and without
quotation marks**, for example
`LODNARB_OFFICIAL_STORE_FILE=C:/Users/<you>/keys/lodnarb.p12`. It is a Java
properties file: a backslash starts an escape sequence, and quotation marks
become part of the value.

The APK records its mode, shown in **Diagnostics → Build → Signing**.
Key generation, per-OS configuration (Windows, Linux, macOS), backups and
verification: **[docs/RELEASING.md](docs/RELEASING.md)**.

### Build numbers

Android `versionCode` is allocated automatically, once per Gradle invocation that
builds an APK or AAB, from a counter and append-only ledger shared by every
worktree of your clone (kept in `.git/vesta-build-numbers/`). Listings, `clean`,
lint and JVM unit tests consume none; a failed build keeps its number. A source
tree without git must opt in with `LODNARB_BUILD_NUMBERS=standalone`. Details,
migration and recovery: **[docs/build-numbers.md](docs/build-numbers.md)**.

Installing the result on a phone is **optional and device-specific** — the APK
lands in `apps/mobile/android/app/build/outputs/apk/release/`, and how you get
it onto a device (`adb install -r <apk>`, a file transfer, or the vendor's own
tooling) depends on your device, its unlock state and your signing setup. An
APK will not install over one signed with a different certificate (official,
community and development builds all differ); see
[docs/RELEASING.md](docs/RELEASING.md#android-update-compatibility).

---

## Project status

**Active development, and pre-1.0.** Expect rough edges and breaking changes.

**Working and device-verified:**

- Chat, system actions with a confirmation step, conversation history, local
  memory, knowledge files, and document RAG — all offline, verified on a Pixel
  10 Pro.
- Deterministic scheduling for timers, alarms, reminders and calendar events.
- llama.cpp CPU inference for any GGUF, with a KV-cache-friendly prompt layout
  and a persistent prefix cache for cold starts.
- **NPU inference with Bestagon** — GGUF models in the published app, tested on a phone
  with Hexagon v81. The engine is built for that version only.
- **Qualcomm GenieX / QAIRT NPU inference**, in private builds — tested on device. The
  validated target is **SM8850 / Snapdragon 8 Elite Gen 5** (a OnePlus 15).
- Model management: hub listing, resumable downloads, manual bundle import,
  integrity verification, explicit unload.
- Local MCP server, loopback-bound and token-gated.

**Experimental or incomplete:**

- **Music is new.** On a phone, 20 seconds of music took 45 seconds with score planning
  off, and 2 minutes 23 seconds when the model wrote a score first. In 0.4.1.19055 and
  older, writing the score took 13 minutes.
- **The coverage of Qualcomm bundles is narrow.** A QAIRT bundle is compiled for one chipset
  and does not run anywhere else, so that support depends on Qualcomm publishing
  an asset for your exact SoC. Devices other than the validated target are
  refused rather than degraded.
- **GPU modes are experimental.** Each model can be set to run on the CPU, GPU, NPU
  or a split of two, where the phone, engine and file allow it. With llama.cpp the GPU
  works only on Adreno in newer Snapdragon 8 chips, and it has not been tested on any
  phone yet; LODNARB compares its results with the CPU before the first use. Mali and
  other GPUs need an app built with the Vulkan engine, which has run on a PC and on no
  phone yet. See [docs/COMPUTE-MODES.md](docs/COMPUTE-MODES.md).
- **Model families beyond the validated ones are not guaranteed.** Some hub
  models load and generate; others fail at the runtime boundary with the
  runtime's own error. Diagnostics reports which.
- **No image input. Vision/VLM is not implemented.** Some hub models are typed
  VLM by Qualcomm and can be installed, but LODNARB sends and receives text only —
  there is no way to attach an image, and none is planned in the current scope.
- **The GenieX llama.cpp lane is a spike**, reachable from the Diagnostics
  screen, not a supported path.
- **iOS and the optional LAN "Mac Hub"** are parked. This is Android-first.

Upstream's phase plan and exit gates, which this fork still broadly follows:
[docs/GAMEPLAN.md](docs/GAMEPLAN.md).

---

## How it works

```
React Native App (TypeScript)
  └─ Orchestrator
      ├─ Tool Registry (JSON schema injected into the system prompt)
      ├─ Deterministic scheduling parser (no model in the loop)
      ├─ Router (message → LLM → tool_call JSON or plain text)
      ├─ Memory Manager (extract + inject personal facts)
      └─ Knowledge Manager (portable .md/.txt context)
          │
          ▼
Inference backends (first match wins, llama.cpp last)
  ├─ BigMoeBackend        GGUF on Hexagon with Bestagon (published app)
  ├─ QualcommNpuBackend   AI Hub context bundle on Hexagon (private builds)
  ├─ GenieXLlamaCppBackend GGUF owned by the GenieX model manager (private builds, spike)
  └─ LlamaCppBackend      GGUF via llama.rn, every device
          │
          ▼
Native Bridge (Kotlin)
  ├─ SystemActionsModule — Android Intents (alarm, calendar, …)
  ├─ LodnarbService — foreground service keeps the model in RAM
  └─ Widget, voice and assistant activities
          │
          ▼
Local Storage
  ├─ SQLite (messages, conversations, memories, models, documents, config)
  └─ .gguf files and NPU bundles in app-private storage
```

The model never sees a tool API. Tool schemas are injected into the system
prompt, and the orchestrator parses the model's reply as either a tool-call JSON
object or plain conversational text. Scheduling commands bypass the model
entirely and are parsed deterministically.

Upstream's design notes, still largely accurate:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Tech stack

| Component | Technology |
|-----------|-----------|
| App | React Native 0.88 + Expo SDK 58 (Hermes, New Architecture) |
| CPU inference | llama.cpp via [llama.rn](https://github.com/mybigday/llama.rn) |
| NPU inference | [Bestagon](https://github.com/lodlock/Bestagon), built from public sources |
| NPU inference (private builds) | Qualcomm GenieX / QAIRT, `com.qualcomm.qti:geniex-android` from Maven Central |
| Native bridge | Kotlin |
| Orchestrator | TypeScript |
| Database | SQLite (`expo-sqlite`) |
| State | Zustand 5 |

---

## Project structure

```
vesta/
├── apps/mobile/               # React Native + Expo app
│   ├── app/                   # Screens (Expo Router): chat, history, models, settings, diagnostics
│   ├── components/            # Chat UI components
│   ├── lib/
│   │   ├── orchestrator/      # Router, prompt builder, tools, memory, knowledge
│   │   ├── scheduling/        # Deterministic spoken-command parsing
│   │   ├── llm/               # Engine wrapper and the three backends
│   │   ├── models/            # Catalog, downloads, registry, NPU bundles
│   │   ├── diagnostics/       # On-device report
│   │   ├── mcp/               # Local MCP server
│   │   ├── native/            # TS bridges to the Kotlin modules
│   │   ├── storage/           # SQLite layer
│   │   └── store/             # Zustand state
│   ├── native/android/        # Kotlin: system actions, foreground service, widget, voice
│   ├── native/android-npu/    # Kotlin: Qualcomm bridge (copied in only by LODNARB_ENABLE_NPU)
│   └── plugins/               # Expo config plugins (copy + register native code)
├── scripts/benchmark/         # Model validation harness
└── docs/                      # NPU backend, architecture, spec, PRD, gameplan, releasing
```

---

## Documentation

| Document | Description |
|----------|-------------|
| [Qualcomm NPU backend](docs/NPU-BACKEND.md) | **Build requirements, licensing, model bundles, error codes** |
| [Processor per model](docs/COMPUTE-MODES.md) | CPU, GPU, NPU and split modes, their limits, what was tested |
| [Releasing](docs/RELEASING.md) | Installing official APKs, signing modes, key setup, verification |
| [Architecture](docs/ARCHITECTURE.md) | System design, principles, data flows |
| [Specification](docs/SPEC.md) | Database schemas, tool schemas, API contracts |
| [Product Requirements](docs/PRD.md) | Vision, user stories, success metrics |
| [Gameplan](docs/GAMEPLAN.md) | Phase-by-phase plan with exit gates |
| [Benchmark Results](docs/FASE0-RESULTS.md) | Model validation data from upstream's Fase 0 |
| [Changelog](CHANGELOG.md) | Notable changes by release |

---

## Upstream and attribution

Vesta was created by **Rinaldo Festa** and is published at
**[RisorseArtificiali/vesta](https://github.com/RisorseArtificiali/vesta)**.

This repository is a fork of that project. It has **diverged substantially** —
most of the work here is the Qualcomm NPU backend, the deterministic scheduling
parser, model management and diagnostics — but the orchestrator, the tool
system, the prompt architecture, the app shell and much of the documentation
originate upstream and remain under the original authorship.

- Git history is kept intact, so every upstream commit remains attributable to
  its author.
- The [MIT licence](LICENSE) and its copyright notice are preserved unchanged.
- The upstream project is **not affiliated with this fork and does not endorse
  it.** Problems you hit here are this fork's to answer for; please do not file
  them upstream.
- Upstream documentation kept in `docs/` is upstream's work, carried forward and
  amended in place where this fork's behaviour has changed.
- **LODNARB** is this fork's name from version 0.4.0 (publisher PostCog). The
  name *Vesta* belongs to the upstream project. The app icon, splash, widget,
  notification and in-app artwork are LODNARB's own (`apps/mobile/assets/brand/lodnarb-*`,
  see its `ARTWORK.md`). Upstream's Vesta artwork (`assets/brand/vesta-*`,
  `flame-192.png`) is kept in the tree as upstream's work but is no longer used
  by the app.

---

## Contributing

Contributions are welcome — bug fixes, new tools, translations, docs. Start with
[CONTRIBUTING.md](CONTRIBUTING.md) for setup, conventions, and the development
workflow, and please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

Found a security issue? Please follow [SECURITY.md](SECURITY.md) — don't open a
public issue.

---

## License

[MIT](LICENSE) © 2026 Rinaldo Festa. That covers **the contents of this
repository** and nothing else. Work added in this fork is contributed under the
same licence, and the notice above is preserved as required by it.

LODNARB integrates with third-party components that keep their own licences, and
integration does not relicense them:

| Component | Licence | Obtained |
|---|---|---|
| LODNARB (this repo) | [MIT](LICENSE) | here |
| llama.cpp / llama.rn | MIT | npm, at build time |
| `com.qualcomm.qti:geniex-android` (optional NPU build) | BSD-3-Clause **and** [Qualcomm Terms of Use](https://www.qualcomm.com/site/terms-of-use), both declared in the artifact's POM | Maven Central, at build time — **never committed here** |
| Qwen3-4B-Instruct-2507 weights (GGUF or NPU bundle) | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) | downloaded by you, at runtime — **never committed here** |

No proprietary Qualcomm binary and no model artifact is present in this
repository, and none becomes an MIT work by virtue of LODNARB calling into it.
Details, including which clause permits what and which questions remain open:
[docs/NPU-BACKEND.md](docs/NPU-BACKEND.md). None of it is legal advice.

---

## Acknowledgments

- [Vesta](https://github.com/RisorseArtificiali/vesta) by Rinaldo Festa — the project this fork is built on
- [llama.cpp](https://github.com/ggerganov/llama.cpp) — the engine that makes on-device LLM possible
- [llama.rn](https://github.com/mybigday/llama.rn) — React Native bindings for llama.cpp
- [BigMoeOnEdge](https://github.com/Helldez/BigMoeOnEdge) — what the Bestagon engine is based on
- [Qualcomm GenieX](https://github.com/qualcomm/geniex) — the SDK behind the optional NPU adapter of private builds
- [Expo](https://expo.dev) — making React Native development sane
- [Qwen](https://huggingface.co/Qwen), [Meta Llama](https://huggingface.co/meta-llama), [Nomic](https://huggingface.co/nomic-ai) — open models LODNARB builds on
- [Zustand](https://github.com/pmndrs/zustand) — state management that gets out of the way

---

<p align="center">
  <sub>Named after LODNARB, the Roman goddess of the hearth — the sacred fire that never goes out.</sub>
</p>
