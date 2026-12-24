# APK 1215 findings, accelerated inference (G22, G03) and performance instrumentation

**Date:** 2026-12-08. **Type:** investigation and plan. **Nothing was implemented.** No APK,
installation, merge or push. Sources: owner reports on official 0.4.1.1215 (`705a3ac` (pre-rewrite `85a9309`)), the
code at `705a3ac`, git history and the existing records named below. Where a fact comes from
history rather than from this session, its record is cited.

## 1. Physical evidence on 1215 (owner-reported)

**Confirmed:**
- truthful pending wording on alarm cards (§E‴1);
- cancelled cards state that no alarm was set (§E‴3);
- essential action metadata wraps over several lines (§E‴10);
- persistent chat events survive a restart. All 46 existing events were retained unchanged,
  plus one new `lifecycle.process_start` (F5, F′4 intent);
- no persistent event-write failures and no dropped events;
- the sentinel words (Copenhagen, Schmurgisborg) are absent from all three full exports, which
  had logging on and content recording off (F′1 intent);
- legacy turn traces withhold the user text, raw output and rendered content (#126).

**Diagnostic controls: resolved.**
- **This was a discoverability problem, not a missing control.** The owner first searched
  Settings, Diagnostics and Models without finding the content switch, and toggled Confirm
  actions (Privacy & Safety) by mistake.
- **The control is present in 1215,** where the owner then found it: Diagnostics → **Event log**
  → **Include what I say (24 h)**. The section also holds "Record diagnostic events", "Mark
  reproduction start" and "Clear log" (`components/DiagnosticEventLogControls.tsx`, mounted by
  `app/diagnostics.tsx`).
- **Recorded for future UI work, not as a defect:** clearer naming, and shared access to the
  same two switches from Settings → Privacy & Safety. There must be one setting, not a copy.
- **Not yet physically passed,** because every export had the opt-in off:
  - the positive content opt-in (F7, F′2);
  - expiry;
  - disable and purge (F8, F′3);
  - logging off (F9, F′5, F′8).

## 2. Performance

### What was reported
- **Cold start:** about 17 s.
- **Model:** both turns ran Qwen3 4B Instruct 2507 on llama.rn, CPU.

| Turn | Total | Model | Prompt tok | Gen tok | Decode rate | Decode share (gen ÷ rate) | Unexplained |
|---|---|---|---|---|---|---|---|
| 1 | 62,984 ms | 62,871 ms | 1588 | 39 | 8.334 tok/s | ≈ 4.7 s | ≈ 58 s |
| 2 | 54,847 ms | 54,791 ms | 1592 | 22 | 7.780 tok/s | ≈ 2.8 s | ≈ 52 s |

### What the code says those numbers are

**Timings** (`lib/llm/llm-engine.ts`, llama.rn branch):
- **Model time** is the run record's `totalMs`. It is measured from inside `generate()`, after
  the "no model loaded" guard, until llama.rn's completion returns. So it covers tokenizing and
  templating, prefill and decode, and nothing outside the engine.
- **Total minus Model** (≈ 110 ms and ≈ 56 ms) is the orchestration around the call. Engine wait
  or background extraction is therefore **not** hidden inside "Model".
- **Caveat:** whether wait on the engine *lock* falls before or after `generateStartedAt` must be
  confirmed. See §2.2, item 1.

**Prompt tokens** come from `result.tokens_evaluated`. In llama.cpp's completion that is the
whole prompt, cached tokens included. The new work is `timings.prompt_n`, and the reuse is
`timings.cache_n`.

**Recorded, but absent from the owner's summary:**
- `prefillMs` (`timings.prompt_ms`);
- `prefillTokensPerSecond` (`timings.prompt_per_second`);
- `cachedPromptTokens` (`timings.cache_n`).

The full export's run record and the expanded message details show "Prefill time" when present.
**Those three fields answer the prefill and reuse questions for these two turns without new
code.** They should be read from the existing exports before anything is built.

**`prompt_n` is not recorded at all.**

**TTFT is not reported by llama.rn**, so it stays absent. It is not approximated.

**The prefix cache figures:**
- "229 MB, 1577 tokens, primed" is `getSessionCacheInfo()`. `primed` means only that a file on
  disk matches the current prefix hash. It does **not** show that:
  - the file was restored into this process's context;
  - the restore was validated;
  - the turn reused it.
- Restore happens once, between model load and the first completion (`restorePrefixSession`).
  Its outcome and duration are not part of any per-turn record.

**Arithmetic, not evidence.**
- **Unexplained time, both turns:** ≈ 52–58 s for ≈ 1590 prompt tokens is consistent with a
  **full re-prefill at ≈ 27–30 tok/s**. On a 4B Q4_K_M CPU, the historical GenieX-CPU figure on
  this device was 72 tok/s for the HiFi Q4_0.
- **Turn 1:** a working prefix restore would have left only the ≈ 11 tokens past the 1577-token
  prefix to prefill.
- **Turn 2:** in-memory KV reuse should have made the prefill tiny. Its prompt grew by only 4
  tokens, which itself needs explaining: history window, or the first answer not being in
  history.
- **Hypotheses, none established:**
  - the restore was not applied, or not reused;
  - background memory extraction ran on the same llama.rn context between the turns and
    evicted the prefix;
  - the prefix bytes changed (memory/knowledge hash), invalidating reuse;
  - a stride/window edge.
- **To check first:** `cachedPromptTokens` and `prefillMs` in the existing exports.

### 2.2 Measurements required

**Principle:** every field is measured where it happens, absent when the lane cannot say, never
derived from another lane's shape (CLAUDE.md §13). **Privacy:** none of these fields carries
content. They are numbers, codes and hashes, so they are kept even with content recording off,
and they go through the same capture policy as other operational fields (`privacy-policy.ts`).

| Phase | Measurement (new unless noted) | Where |
|---|---|---|
| **Engine waiting** | `ownerWaitMs` (claim requested → granted), `lockWaitMs` (native lock queued → acquired), and which owner held it (`foreground` / `background-extraction`, purpose only) | `engine-owner.ts`, the engine lock |
| **Background extraction** | per extraction: start, end, the context it ran on, whether it preempted or was preempted, and **whether it touched the foreground KV** (`kvStateDirty` set by a non-foreground purpose) | extraction run record (exists as `extractionRun`; add timing and KV flags) |
| **Prompt construction** | `promptBuildMs`; token composition by segment (system, memories, knowledge, history window, current turn), as counts; the stable-prefix hash and whether it changed since the last turn | `prompt-builder.ts` caller in the orchestrator |
| **Prefix-cache restore** | `restoreAttempted`, `restoreResult` (`restored` / `stale-deleted` / `missing` / `refused-live-state` / `error`), `restoreMs`, `restoredTokens`; per turn, `firstTurnAfterRestore` | `session-cache.ts restorePrefixSession` |
| **Actual reuse** | `cachedPromptTokens` (exists), **`newPromptTokens` = `timings.prompt_n` (new)**; derived only in display: reuse = cache_n ÷ (cache_n + prompt_n) | llama.rn branch of `llm-engine.ts` |
| **Prefill** | `prefillMs`, `prefillTokensPerSecond` (exist for llama.rn) | as now |
| **TTFT** | wall time from `completion()` call to the first token callback, labelled **"first token (observed)"**. It is a JS-observed value, not a runtime-reported TTFT, and is never shown as one | token observer in `llm-engine.ts` |
| **Decode** | `decodeMs` = `timings.predicted_ms` (new), `generatedTokens`, `decodeTokensPerSecond` (exist) | as now |
| **Postprocessing** | `classifyMs` (output channels), `guardMs` (validation, grounding, admission), `persistMs` | orchestrator stage stamps, as one `turnTimings` object on the turn trace |

**Turn timing record.** `turnTimings` is one sibling object on the turn trace, holding stage
stamps from the user's send to the rendered reply:

```
received → deterministic → router → promptBuilt → ownerGranted → lockAcquired
→ completionStart → firstToken → completionEnd → classified → guarded → persisted → rendered
```

The existing per-run fields stay in the run record. The two are joined by run id. Nothing here
enters the prompt or the KV prefix.

### 2.3 Startup timing plan (cold and warm)

**What exists.** `lib/dev/startup-trace.ts` records:
- `nativeToJs` (process age at first JS);
- `database`, `restore`, `service`;
- `model` (load plus KV warm), awaited inside `chat-store` init;
- `total` (mount → spinner gone).

**What is missing:**
- **Cold versus warm launch.** This needs:
  - the Android process start time;
  - `ActivityManager` / `ApplicationStartInfo` start type on API 35+;
  - else "unknown".

  Today it is inferred by the reader comparing `nativeToJs` with `total`.
- **First usable UI**, separated from **model readiness**:
  - `firstFrameMs`: first frame of the root layout (`onLayout` of the root view);
  - `interactiveMs`: the composer accepts input;
  - `modelReadyMs`: the engine reports loaded;
  - `prefixRestoredMs` (with the restore result from §2.2).

  Today the startup `model` phase sits inside the awaited init. Whether the composer is usable
  before it ends must be measured, not assumed.
- **Breakdown of the model phase:**
  - `loadMs`: the native load, split into file open/mmap and context creation where llama.rn
    reports it;
  - `restoreMs`;
  - embedding-context load, if it happens at boot.
- **Persistence.** The trace is in memory only. Write one `lifecycle.startup` event per process
  (numbers only) to the G24 event log, so cold and warm launches can be compared across
  restarts. This follows `process_start`'s existing pattern.

**Acceptance.** On the owner's device:
- three cold launches (force-stop) and three warm ones (back, then reopen);
- the export shows each phase, and `firstFrame ≤ interactive ≤ modelReady` or explicitly the
  opposite;
- no content in any field.

### 2.4 Scope

This is a **new goal: G29, Turn and startup performance instrumentation.**

- **Order:** measure first, then decide on any fix. The likely fix candidates (restore not
  applied, extraction evicting the KV, prefix churn) each need their own approval.
- **Non-goals:** any tuning, prompt change or cache-policy change before the measurements exist.
- **Dependencies:** G24 (event log, for persistence); G02 overlaps on truthful display only.

## 3. Routing and accelerated inference on 1215

- **Needle `ERR_SESSION_NOT_READY` on both turns:** designed behaviour since router Phase 1
  (`39f187e`).
  - Production `prepareSession` and `hostControl` are G12 Phase 2B onward, and every routed chat
    turn fails closed until then. It was recorded on 1202 too (`docs/expo-sdk58-migration.md`).
  - **Not a regression, and not new.**
  - It costs the turn nothing measurable here: Total − Model is ≈ 0.1 s.
- **GenieX / QNN available but unloaded; both execution candidates CPU-only:** the #103/#104
  state, unchanged.
  - No `geniex_llama_cpp` row exists, so there is no compute selector.
  - No `qualcomm_npu` row exists, because the Hub lists no compatible model (#91).
- **Hub "0 compatible of 21 on SM8850":** the established #91, not a new finding (§5).
- **New defect, recorded as BUGS #129: "Final model: none" after a primary success.**
  - The fallback section reports `primary-succeeded` and, in the same block, "Final model: none
    — this run produced no answer", although the model answered.
  - **Cause (code):** `record.finalModel` is assigned only on the fallback-attempt success path
    (`lib/llm/fallback-executor.ts`, around line 3377). The primary-success return
    (`finish({ result }, "primary-succeeded")`, around line 1563) never sets it. So every
    primary success renders the "no answer" sentence (`lib/diagnostics/fallback-report.ts`,
    around line 768).
  - **Class:** diagnostics truthfulness (G02).
  - **Fix shape:** set `finalModel` from the primary selection on that path. Test: a primary
    success renders the primary's name, backend and compute unit.

**Priority (owner, 2026-12-08):** accelerated inference (G22, then G03) and G12 go ahead of
further scheduling-parser refinement. G14 work continues only for open correctness defects.

## 4. G22: shortest path to GenieX GPU for a GGUF

### 4.1 Four separate facts

| Fact | State on 1215 | Evidence |
|---|---|---|
| **Runtime availability** | **Yes.** The APK carries the GenieX runtime, `libgeniex_plugin_llama_cpp.so`, `libggml-opencl.so`, `libggml-hexagon.so` and the HTP v81 library. The owner's report says GenieX is available at probe time | `unzip -l` of the archived 1215 APK; owner report |
| **Artifact compatibility** | **Q4_0: compatible with GPU, HTP and hybrid** (Hexagon has kernels for Q4_0, Q4_1, Q8_0, IQ4_NL and MXFP4). **Q4_K_M** (the catalog's files): Qualcomm's own table lists it as "GPU / CPU, not optimized for Hexagon", so GPU is **structurally plausible but has never run on this device**, and HTP/hybrid would not put the matmuls on the DSP | `lib/models/geniex-gguf-import.ts` header; BUGS #104 |
| **Successful initialization** | Not observed on 1215: no GenieX row exists | owner report |
| **Attested accelerated execution** | Not on 1215. **Historical, Vesta line (2026-10-05):** `Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0`, GenieX llama.cpp, OnePlus 15 / SM8850, runtime 2.45 | commit `b80e600` record, repeated in `docs/model-execution-planner.md` |

**Historical results (2026-10-05), first turn unless noted:**

| Compute | Prompt tok | TTFT | Prefill | Decode |
|---|---|---|---|---|
| Adreno GPU (OpenCL) | 1753 | 7.18 s | 244 tok/s | 18.2 tok/s |
| Adreno GPU (OpenCL), reused turn | 26 | 356 ms | — | 17.6 tok/s |
| HTP pinned HTP0 | 1758 | 1.37 s | 1283 tok/s | 13.4 tok/s |
| HTP + CPU hybrid | 1754 | 5.49 s | 320 tok/s | 9.79 tok/s |
| GenieX CPU | 1745 | 24.2 s | 72 tok/s | 13.1 tok/s |

GPU success was recorded under `GPUOpenCL` with durable compute evidence.

**The "more recent reported GenieX model-load failure" is not in the repository.**
- I searched these records, and the matching git history, for `NPU_LLAMA_CPP_LOAD_FAILED`,
  GenieX load errors, and "load failed / failed to load":
  - BUGS;
  - AGENT_HANDOFF;
  - DEVELOPMENT_INDEX;
  - NPU-BACKEND;
  - model-execution-planner;
  - the SDK 58 documents;
  - the reports.
- **The only GenieX failures on record are resolved ones:**
  - R8 renaming JNI-addressed GenieX classes on 1201, fixed by keep rules (1202 onward; QAIRT
    then generated on 1206);
  - the LOCALFS staging path (`a9bd153`);
  - the local-import routing (`95dc428`);
  - the `-100010` Hub name/chipset strings.
- **Its cause therefore cannot be called resolved or unresolved.** Needed from the owner: the
  build number, the model row (name, backend, compute unit), and the error text or a Diagnostics
  export from that attempt.
- **Risk to note:** `loadLlamaCpp` reports `NPU_LLAMA_CPP_LOAD_FAILED` with the SDK's message,
  and its log captures the devices llama.cpp bound. An export of such a failure would be
  self-describing.

### 4.2 Can the installed GGUF bytes be reused?

**Not with the current code.**
- **The only `geniex_llama_cpp` registration** is the developer import (Diagnostics → GenieX
  llama.cpp lane (SPIKE) → Import GGUF). It:
  - reads exactly one GGUF from the app's external `files/geniex-spike/` directory;
  - **refuses any file not named Q4_0** (`pickSpikeGguf`, a filename heuristic);
  - always sends `precision: "Q4_0"`;
  - passes the directory to the GenieX model manager's `HubSource.LOCALFS` import, which
    **copies** the GGUF into its own store.

  So an installed Q4_K_M cannot be imported at all, and even a Q4_0 import would duplicate a
  ≈ 2.5 GB file.
- **The ordinary catalog download** registers a `llama_cpp` (llama.rn) row only (#104). Every
  llama.rn load passes `gpuLayers: 0`.
- **The native load** (`LodnarbNpuModule.loadLlamaCpp`) accepts only a *model-manager name*
  and resolves the path through `ModelManagerWrapper.getPaths`. The SDK's
  `LlmCreateInput(modelPath, tokenizerPath, config, "llama_cpp", computeUnit)` takes a plain
  file path, though, and the QAIRT `load` already accepts a `modelPath` fallback. **Loading
  the registry-owned GGUF in place is therefore a small native change** (same process, same
  app-private storage). That change needs a new APK.

### 4.3 Testing GPU on the installed 1215 today (developer facility)

**Possible, but only with a Q4_0 GGUF, a computer and ADB.**
- **Not possible for the installed Q4_K_M:** it is refused by name, and nothing can register it
  for GenieX.
- **Prerequisites:**
  - USB debugging;
  - `adb`;
  - ≈ 2.5 GB free;
  - a Q4_0 GGUF of the same model.

    Qualcomm's own model card names `unsloth/Qwen3-4B-Instruct-2507-GGUF` →
    `Qwen3-4B-Instruct-2507-Q4_0.gguf` as the GenieX llama.cpp asset. That is the same
    repository the LODNARB catalog downloads its Q4_K_M from. The historical HiFi Q4_0 file also
    works, and is the one with GPU evidence.

**Steps:**
1. Open **Diagnostics** once. LODNARB creates
   `/sdcard/Android/data/com.postcog.lodnarb/files/geniex-spike/` itself, and the GenieX
   llama.cpp lane (SPIKE) section shows the path. Continue only if it shows **no "Do not push"
   note**. Never `adb shell mkdir` it (#99/#105).
2. `adb push Qwen3-4B-Instruct-2507-Q4_0.gguf /sdcard/Android/data/com.postcog.lodnarb/files/geniex-spike/`
   - Exactly one `.gguf` in the directory.
   - The name must contain `Q4_0`.
3. Diagnostics → GenieX llama.cpp lane (SPIKE) → **Import GGUF**.
   - The manager copies the file, and the header and SHA-256 baseline are computed.
   - A `geniex_llama_cpp` row appears.
4. **Models** → activate the imported row.
   - Its compute selector appears in Models, and in Settings for the primary.
   - Choose **GPU (OpenCL)**.
5. Start a new thread and ask a plain question. Open the message details:
   - the backend should read GenieX llama.cpp and the compute GPU;
   - TTFT, prefill and decode should be reported.

   In Diagnostics, the compute evidence row for `GPUOpenCL` should move from experimental to
   confirmed only after this success.
6. Optional:
   - **HTP** (pinned) and **hybrid** on the same row, one at a time;
   - export Diagnostics after each.

   If a load fails, export immediately. The `NPU_LLAMA_CPP_LOAD_FAILED` text and the
   bound-device lines answer the open "load failure" question in §4.1.

Afterwards, the pushed copy in `geniex-spike/` can be removed by the owner. It is the owner's
file, and nothing here deletes it.

### 4.4 Shortest scoped implementation plan (G22-M1: GPU for an installed GGUF)

**Target UX.** On an installed GGUF row, **"Run with GenieX (experimental)"** registers the same
bytes on the GenieX llama.cpp lane. The row then offers the existing compute selector (CPU,
GPU/OpenCL; HTP and hybrid only when the quantization supports them). There is:
- no ADB;
- no file movement;
- no second download;
- no copy.

**Steps:**
1. **GGUF metadata reader** (`lib/models/gguf-header.ts`). Parse the KV section for
   `general.file_type` (and `general.architecture`), and use it to decide lane compatibility.
   - The filename becomes a hint that may disagree. A disagreement is shown, never resolved
     silently.
   - Pure TypeScript, unit-tested on real header fixtures.
2. **Native: path load for the llama.cpp lane.** `loadLlamaCpp` accepts a registry-supplied
   `modelPath`, restricted to the app's own models directory, as an alternative to a manager
   name.
   - The existing checks remain: the file exists, the plugin `.so` is present, the compute unit
     is known, and the wrapper is released before the load.
   - The manifest-runtime check is replaced by the GGUF header check from step 1.
   - Kotlin, in the authoritative `native/android-npu/`, with JVM tests where possible.
   - **Needs an APK.**
3. **Registration as an alternate row**, not a move. A `geniex_llama_cpp` row that references
   the existing file:
   - `artifact: gguf`;
   - its own id;
   - `runtimeModelName` absent;
   - `sharedArtifactOf: <llama_cpp row id>`.
   - **The original `llama_cpp` row stays untouched** (CLAUDE.md §1).
   - **Deleting either row must not delete bytes the other uses.** That needs a reference check
     in the delete path.
   - A migration adds the column.
4. **Selector and honesty:**
   - **Compute selector.** The existing `GenieXComputeSelector` renders for the new row. HTP and
     hybrid are offered only when `file_type` is a Hexagon-supported quantization; otherwise
     they are shown as unavailable, with the reason.
   - **Lane labels.** Every lane is labelled EXPERIMENTAL until a success on this device
     (`compute-unknown` → evidence).
   - **Attestation and fallback.** Labels come from what actually ran, existing compute-evidence
     rules apply unchanged, and nothing falls back to CPU silently.
5. **Tests:**
   - header parsing;
   - compatibility decisions per quantization;
   - alternate-row creation and deletion safety;
   - the selector visibility matrix;
   - load arguments.

   **Physical:** on Q4_K_M, GPU (the new fact to establish) and CPU; on Q4_0, GPU, HTP and
   hybrid; each labelled by what ran.

**Non-goals:** Hub/G03, the HF browser, the router (G12), automatic lane choice, llama.rn GPU
layers (a separate decision, still unmade), and any change to evidence rules.

**Why not the manager import?** It copies the bytes, keys the quantization off the file name,
and needs a staging directory. The path load is smaller and reuses the bytes.

### 4.5 Remaining accelerated acquisition work, in order

1. **G22-M2:**
   - a catalog Q4_0 variant, the same unsloth repository Qualcomm names, so HTP and hybrid are
     reachable without import;
   - a runtime and lane choice at download time;
   - integrity as for every catalog GGUF (published SHA-256, fail closed).
2. **G03 (§5):** Hub candidate matching for the Galaxy targets, keeping wrong-SoC refusal.
3. **G15/G22 on-device Hugging Face browser:**
   - shared download, resume and integrity (`download-retry.ts`, HF SHA-256 verification);
   - compatibility from GGUF metadata (step 1 above);
   - registration through the same alternate-row mechanism.

   **Two artifact classes, never merged:**
   - **GGUF:** a single file with an embedded tokenizer, for the llama.rn and GenieX llama.cpp
     lanes.
   - **QAIRT bundle** (`.zip` with `metadata.json`, `*.bin` context binaries and
     `tokenizer.json`): SoC-specific, `qualcomm_npu` only, through the manager's LOCALFS or Hub
     path with the chipset guard.

## 5. G03: established history and the exact identifiers

### Recovered history (not re-investigated)

**Hub target change.** Qualcomm Hub originally offered these models for
`qualcomm-snapdragon-8-elite-gen5`, which covered generic SM8850 devices. About a month after
LODNARB's Hub browser shipped, Qualcomm replaced those targets with
**`qualcomm-snapdragon-8-elite-gen5-for-galaxy`**. The existing compatibility filter then
excluded every model: 21 of 21 excluded, 0 compatible (#91).

**Physical evidence, 2026-10-03** (commit `bcffd07`; BUGS #91; `docs/model-execution-planner.md`
on the Galaxy/generic identities).

On the owner's **OnePlus 15, standard SM8850**:
- the Galaxy-targeted bundle `qwen3_4b_instruct_2507-genie-w4a16-qualcomm_snapdragon_8_elite_gen5_for_galaxy.zip`
  (target **SM8850-AD**) was imported locally;
- it used the explicit, local-import-only **"Try anyway"** chipset override;
- it activated, loaded on GenieX/QAIRT and generated on Hexagon HTP.

| First turn | Value |
|---|---|
| Prompt tokens | 1802 |
| TTFT | 1.87 s |
| Prefill | 965 tok/s |
| Decode | 10.7 tok/s |
| Total | 7.21 s |

The owner observed no quality or performance difference from the earlier generic build, despite
the byte-different files.

**Decision then, still standing:**
- no permanent SM8850 ↔ SM8850-AD alias;
- Hub and curated admission stay strict;
- the override stays default-off and local-import-only;
- the Galaxy and generic identities stay distinct.

### Current acquisition options (checked 2026-12-08)

**`huggingface.co/qualcomm/Qwen3-4B-Instruct-2507`** is now a **README and metadata-only
repository**: `.gitattributes`, `LICENSE`, `README.md`, `release_assets.json`, 27 kB in total,
no weights; last commit v0.68.0.
- **Pre-exported assets:** the card links to `qaihub-public-assets` S3 for its pre-exported
  assets (QAIRT 2.51), named per target:
  - `…-genie-w4a16-qualcomm_snapdragon_8_elite_gen5_for_galaxy.zip`;
  - `geniex_qairt-…` equivalents;
  - X Elite, IQ and SA targets.
- **No generic SM8850 asset is listed.**
- **GenieX llama.cpp row:** points to `unsloth/Qwen3-4B-Instruct-2507-GGUF` →
  `Qwen3-4B-Instruct-2507-Q4_0.gguf`.
- **The card also says** "Genie support will be deprecated soon".

**The owner's recollection is confirmed in substance:** the Qualcomm HF repository no longer
holds the binaries. Whether it ever held them under an earlier commit was not checked. The
repository has 27 commits.

**`aihub.qualcomm.com/models/qwen3_4b_instruct_2507`** shows "not supported on any All Models
chipset". Its supported chipsets include **"Snapdragon 8 Elite Gen 5 For Galaxy Mobile"**, and
no generic Gen 5 entry.

**Consequence.** On SM8850, the QAIRT path today is a Galaxy-targeted bundle plus an explicit
override. The bundle comes from the Hub as a candidate (G03), or as a downloaded zip through the
existing local import. Whether the S3 asset URLs are reachable from the device is **unverified**.
`docs/NPU-BACKEND.md` records an earlier S3 `403` for a `pre_release_assets/` key.

### G03 plan (unchanged objective, identifiers made exact)

- **Hub candidate.** A Hub model whose `HubModel.chipsets` contains
  `qualcomm-snapdragon-8-elite-gen5-for-galaxy` becomes a **compatibility candidate** on a
  device whose canonical SoC is SM8850.
  - It is labelled with its real target (SM8850-AD / "for Galaxy").
  - It installs only through an explicit "Try anyway"-class choice.
  - It is never shown as verified. The runtime load decides.
- **Regression tests,** with the exact identifiers:
  - `qualcomm-snapdragon-8-elite-gen5` (generic): compatible on SM8850, as before;
  - `qualcomm-snapdragon-8-elite-gen5-for-galaxy`: a candidate on SM8850, not compatible, never
    silently aliased;
  - `qualcomm-snapdragon-8-elite` (SM8750) on SM8850: **refused** (a genuine wrong SoC);
  - `qualcomm-snapdragon-8-elite-for-galaxy` on SM8850: **refused**;
  - a catalog of 21 all-Galaxy entries on SM8850: N candidates, 0 silently compatible.
- **Kept:** wrong-SoC refusal, distinct generic and Galaxy cache identities, Hub admission
  strictness for non-candidates, and the existing local-import override.

## 6. Order recommended to the owner

1. **Read `cachedPromptTokens` and `prefillMs`** from the three existing 1215 exports (no code).
2. **Optional, today:** the §4.3 GPU test on 1215 with a Q4_0 GGUF. It establishes the GPU fact
   on the current build and may reproduce the unrecorded load failure.
3. **G22-M1** (§4.4), then **G03** (§5). They are independent, and both need an APK.
4. **G29** instrumentation (§2.2–2.3), alongside or after G22-M1; it shares no files with it.
5. **#129** with G02, or as a one-line fix inside G29's branch if the owner prefers.
