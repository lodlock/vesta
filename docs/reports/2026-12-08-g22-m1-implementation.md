# G22-M1 — GenieX execution for existing installed GGUFs: implementation and validation

**Date:** 2026-12-08. **Branch:** `geniex-gguf-lane` (`.worktrees/ln`), from
`scheduling-intent-admission` at `125f8ce`. **Plan:** §4.4 of
`docs/investigations/2026-12-08-accelerated-inference-and-performance.md`. **APK:** none built
(not authorized). **Physical checklist:** `docs/reports/2026-12-08-g22-m1-physical-checklist.md`.

## 1. What a user can do now (in source)

On Models, an installed GGUF on the ordinary llama.cpp lane (catalog download, Add from Hugging
Face, or a local import) shows **Run with GenieX (experimental)**. It reads the file's GGUF
header, states the quantization it found and the compute modes it allows, and on the user's
choice of CPU or GPU (OpenCL) adds a second entry, "<name> (GenieX)", that **names the same
file**: nothing is copied, moved or downloaded. The original llama.cpp entry is unchanged. The
new entry has the per-model compute selector; HTP and hybrid are offered only for quants with
Hexagon kernels.

## 2. Implementation

| Requirement | Where | Notes |
|---|---|---|
| 1. Metadata-based quantization and compatibility | `lib/models/gguf-header.ts` (`readGgufMetadata`, `readGgufFileMetadata`); `lib/models/geniex-gguf-lane.ts` | Windowed GGUF v2/v3 KV reader (v1 refused; walk bounded to 64 MB; arrays skipped by length). Reads `general.architecture`, `general.name`, `general.file_type`, `general.quantization_version`. `file_type` map: 2 Q4_0, 3 Q4_1, 7 Q8_0, 15 Q4_K_M, 25 IQ4_NL, 38 MXFP4_MOE (removed values 4–6, 33–35 are unknown). A filename quant hint that disagrees with the metadata is a refusal; an absent or unknown `file_type` is a warning that limits the offer to CPU and GPU. |
| 2. Native path load, confined and validated | `native/android/src/main/java/com/postcog/lodnarb/GgufModelPathGuard.kt` (pure JVM); `native/android-npu/LodnarbNpuModule.kt` (`loadLlamaCpp` → `loadLlamaCppByPath`) | Exactly one of `modelName` / `modelPath`. Guard: non-empty, no NUL, no scheme, absolute, directly in `filesDir/models`, a single non-dot `*.gguf` segment, no symlink (directory or file), regular file ≥ 1024 bytes, canonical path equal to the expected one, GGUF magic. `LlmCreateInput(modelPath, null, ModelConfig{nCtx}, LLAMA_CPP, unit)`; the manager is not consulted. Runtime info reports `loadSource: "registry-path"`, `manifestRuntimeId: null`; manager loads report `loadSource: "manager"`. |
| 3. Explicit alternate registration, no copy | `lib/store/model-store.ts` (`previewGenieXAlternate`, `registerGenieXAlternate`); `lib/models/geniex-gguf-lane.ts` (`alternateEligibility`, `alternateRow`); migration **v21** (`shared_artifact_of`, `gguf_file_type`) | The alternate is `backend: geniex_llama_cpp`, `artifact: gguf`, no `runtime_model_name`, `shared_artifact_of` = original id; path, size, digest, trust and HF fields copied. Refused: no GenieX in the build, row not ready, not a llama.cpp GGUF, already an alternate, not a chat (`primary`) model (embeddings stay on llama.cpp; router models have their own lifecycle), file outside / nested in the models directory, an alternate already exists, unreadable metadata, no architecture, filename/metadata disagreement. The chosen unit is saved before the call returns; if saving it fails the row is removed. |
| 4. Original llama.rn registration and manager import preserved | `lib/llm/backends/geniex-llamacpp-backend.ts`, `lib/models/execution-planner.ts`, `lib/llm/fallback-ports.ts` | Manager rows still load by name and keep all four units; a GenieX row with neither a manager name nor the `shared_artifact_of` marker is still refused (`manager-name-missing`). |
| 5. Shared-file lifetime | `lib/models/model-registry.ts` (`otherRowsNamingFile`); `model-store.ts` `remove` and `runDownload` | A file is unlinked only when no other row names it, in either deletion order. Delete's "still loaded" check uses the loaded session's row id when another row shares the path. A download onto a path another row names is refused (found during M1). |
| 6. Existing compute selection, explicit choice | `components/GenieXComputeSelector.tsx`; backend `load` | Shown for path rows too. A path row has no inherited default: a load with no saved unit is refused (`compatibility-refused`) before any native call. |
| 7. Units per quantization | `genieXComputeOffers` / `genieXUnitRefusal`; planner `quant-unsupported` | CPU and GPU always; HTP and hybrid only for Q4_0, Q4_1, Q8_0, IQ4_NL, MXFP4_MOE. Q4_K_M: CPU and GPU. |
| 8. Experimental until evidence; truthful attestation | `geniex-compute-evidence.ts`; `execution-plan-snapshot.ts`; UI facts | A `registry-path` load counts as evidence only for a path row; manager rows still need the `llama_cpp` manifest. A path load not echoed as `registry-path` is unloaded and refused. `computeAttested` stays false. No automatic fallback from the alternate to llama.rn. |

**Session identity.** The engine's reuse short-circuit and `sessionMatches` compare the row id
as well as the path, so the llama.rn row and its alternate (same file) can never be mistaken
for each other's loaded session.

**UI.** `components/GenieXAlternateAction.tsx` (the action, its dialog and the row facts:
backend + EXPERIMENTAL, metadata quant and `file_type`, the row it shares a file with).
`app/models.tsx`: a catalog card shows the non-alternate row; alternates are listed under
Installed (found during M1: a repo-only lookup would have shown or deleted the alternate as the
catalog download). The action is not offered on embedding or router rows.

## 3. Validation

Environment: `.worktrees/ln`, `source .build-env/env.sh` (project-contained TEMP, Gradle and
Jest caches). Logs: `.build-env/logs/g22m1/`.

### TypeScript and Jest

- `npx tsc --noEmit -p .`: clean.
- Full Jest (`--maxWorkers=4`) on the final source: **370 / 370 suites, 7,087 / 7,087 tests
  passed** (`jest-full-3.log`). The first full run had 8 failing suites from mocks and an allowlist that
  did not know the new functions/module, a migration test rollback that did not drop the new
  columns, and two literal backspace bytes introduced by an edit script (caught by
  `source-integrity`); all fixed. A `credentials.test.ts` timeout in that first run did not
  recur (known load-sensitive single-flight test).

New suites: `gguf-metadata` (header reader), `geniex-gguf-lane` (eligibility, offers, row
shape, filename/metadata disagreement, marker requirement), `geniex-alternate-storage` (real
SQLite: v21 columns, insert/read, `otherRowsNamingFile`, an old row reads as non-shared),
`geniex-llamacpp-path` (claim only with the registration marker, native arguments by path vs
name, no saved unit → refusal instead of the global default, wrong load source → release and
refusal, evidence accepted/declined by load source), `geniex-alternate-lifecycle` (registration
with the chosen unit, Q4_K_M HTP refused, filename/metadata disagreement refused, second
registration refused, unit-save failure rolls back, deletion in both directions keeps the shared
file, a live session is left alone or unloaded first, download collision), `geniex-alternate-engine` (session switching between the two rows, no
reuse across them), `GenieXAlternate` (component). Updated: migrations (v21), execution planner
(path rows, `quant-unsupported`), planner isolation (the lane module is pure), Models screen
(catalog card vs alternate).

### Native (non-APK)

The new and changed Kotlin (`GgufModelPathGuard.kt`, its test, `LodnarbNpuModule.kt`) was
copied into the existing generated tree (`apps/mobile/android`, `full` profile, NPU enabled; no
prebuild). Task graph inspected first with `--dry-run` (52 `:app:` tasks; no assemble, package,
sign or bundle task for an APK). Then, with the project-contained `gradle_iso` (offline, no
daemon, no configuration cache):

- `:app:compileReleaseKotlin :app:testDebugUnitTest`, run 1: **failed to compile**, two errors
  in the new `loadLlamaCppByPath` (suspend calls from a non-suspend function). Fixed by making
  it `suspend`; it is called only inside `loadLlamaCpp`'s `scope.launch { try { … } }`.
- Run 2: **BUILD SUCCESSFUL**; `compileReleaseKotlin` and `compileDebugKotlin` both compile.
  JVM unit tests **140 / 140** (0 skipped, 0 failed), including `GgufModelPathGuardTest`
  **12 / 12** (the symlink cases ran on this host).

### Build outputs and allocator

- Release outputs in `apps/mobile/android/app/build/outputs` (the 1215 APK and its
  companions) hashed before and after: **byte-identical**. One new file:
  `logs/manifest-merger-debug-report.txt`.
- **Build numbers 1216 and 1217 were consumed** by the two Gradle runs, because
  `compileReleaseKotlin` is not on the allocator's non-artifact list (BUGS "Build numbers 1216
  and 1217"). No APK, no reuse; gaps are allowed. The dry-run check of the ledger could not show
  this, since a dry run never allocates. The next official APK will be 1218 or later.
- Nothing outside the project was written; caches and temp files are under `.build-env/`.

## 4. Limitations

- **Not on a device.** The native path load needs an APK; none was built.
- **GPU on Q4_K_M is unattested.** The GPU selection is what was requested. Whether ggml-opencl
  ran the K-quant matmuls on the Adreno is not visible; the physical numbers will show whether it
  helps.
- The registration dialog offers CPU and GPU only (Android's three-button limit); HTP and hybrid
  are chosen afterwards in the selector, where the quant allows. *(Superseded by G22-M2: the
  registration now uses the four-unit chooser, `docs/reports/2026-12-10-g22-m2-implementation.md`.)*
- The selector's "experimental" suffix is static on a path row; confirmed state per mode is in
  the fallback profile and Diagnostics.
- The earlier GenieX load failure is still unverified; M1 neither reproduces nor explains it.
- Performance instrumentation (`prefillMs`, `cachedPromptTokens` absent on 1215 llama.rn turns)
  is unchanged; that is G29.

## 5. Not done (out of scope)

G22-M2 (catalog Q4_0 variant, lane choice at download), G03, G15, G12, G29. The round-3 content
opt-in, expiry, purge and logging-off rows on 1215 remain outstanding.

## 6. Next step

The owner authorizes an official APK from `geniex-gguf-lane`, then runs the physical checklist
(sections A–D and G at least; E needs a Q4_0 GGUF).
