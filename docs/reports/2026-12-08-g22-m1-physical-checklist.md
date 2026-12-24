# G22-M1 physical acceptance checklist — GenieX execution for an installed GGUF

**Branch:** `geniex-gguf-lane`. **Needs:** an official APK built from this branch at or after the
#132 fix (1218, at `ecb6b2c`, predates it and fails A1). **Device:** the owner's OnePlus 15 (SM8850).
**Model:** the catalog Qwen3 4B Instruct 2507 GGUF Q4_K_M, already installed on the llama.cpp
lane. A Q4_0 GGUF is optional (section E).

Record every result with the build number, the row name and compute mode, and, for any failure,
an immediate Diagnostics export. Nothing below needs a computer or ADB.

**Pass rule.** Each lane is labelled by what actually ran. A refusal is a pass when it is the
expected refusal, says why, and loads nothing else. A silent CPU run under a GenieX label, an
automatic backend switch, or a deleted file still named by another entry is a failure.

## A. Registration (no copy, no download)

| # | Step | Expected |
|---|---|---|
| A1 | Note free storage (Android Settings → Storage). Open **Models**. | The Q4_K_M **catalog card** under Recommended (active or not; downloaded before this build is fine) shows **Run with GenieX (experimental)**, as does any other installed llama.cpp chat GGUF (catalog card or Installed). QAIRT rows and the embedding model (Nomic Embed) do not. Nothing has to be unloaded, deleted, re-imported or re-downloaded first. *(Failed on 1218: the action was drawn only for Installed-section rows, never on catalog cards; fixed after 1218, see BUGS #132.)* |
| A2 | Tap it. | "Reading GGUF metadata..." briefly, then a dialog: *Quantization (from the file's GGUF metadata): Q4_K_M*; *HTP and hybrid are not offered: this quantization has no Hexagon kernels*; *Nothing falls back to llama.cpp CPU automatically*; buttons **Cancel / CPU / GPU (OpenCL)**. |
| A3 | Cancel. | Nothing changes; no new row. |
| A4 | Repeat; choose **GPU (OpenCL)**. | A second row, *Qwen3 4B Instruct 2507 (GenieX)*: "Backend: GenieX llama.cpp · EXPERIMENTAL", "Quantization (GGUF metadata): Q4_K_M (file_type 15)", "Shares its file with: Qwen3 4B Instruct 2507". The original row is unchanged; in place of the action it reads *GenieX: already registered as "Qwen3 4B Instruct (2507) (GenieX)" (listed under Installed).* Free storage is unchanged (no ~2.5 GB copy). |
| A5 | On the new row, read the compute selector. | Selected: Adreno GPU (OpenCL). Every mode reads "· experimental". HTP / NPU only and HTP + CPU hybrid are disabled with "Not offered: Q4_K_M has no Hexagon (HTP) kernels…". |
| A6 | Verify on the new row (if offered). | Hashes the same file; matches the recorded digest. |

## B. GPU on Q4_K_M (the new fact to establish)

| # | Step | Expected |
|---|---|---|
| B1 | Activate the GenieX row. Start a **new** thread; ask a plain question. | An answer. Message details: backend GenieX llama.cpp, compute **gpu**; TTFT, prefill and decode reported (no invented zeros). |
| B2 | Diagnostics → backends → GenieX llama.cpp. | `loadSource: registry-path`, `manifestRuntime: n/a`, `runtimeModelName` empty, `requestedComputeUnit: gpu`, `nativeModelPath` = the models-directory file, device lines captured, `computeAttested: false`. |
| B3 | Diagnostics → compute evidence / fallback profile. | After the success, GPU for *this row* moves from EXPERIMENTAL to confirmed for this device and runtime version. No evidence appears for the original llama.cpp row. |
| B4 | Ask a second question in the same thread. | Reuse behaves as on the GenieX lane before (no reset per turn); record turn 2's TTFT and decode. |
| B5 | Record the numbers against CPU (section C) and the 1215 llama.rn turns (~55–63 s). | Information, not a pass threshold. A K-quant GPU run that is no faster than CPU is a finding about ggml-opencl and Q4_K_M, not a failure of M1. |

Export Diagnostics after B1 and after B4.

## C. CPU on Q4_K_M and switching modes

| # | Step | Expected |
|---|---|---|
| C1 | On the GenieX row select **CPU (GenieX llama.cpp)**, then **Reload selected model**. | Reload rebuilds the session. Details of the next answer say compute **cpu**, backend GenieX llama.cpp (not llama.cpp/llama.rn). |
| C2 | Switch back to GPU and reload. | Next answer says **gpu**. |
| C3 | Activate the **original** row. Ask in a new thread. | Backend llama.cpp (llama.rn), CPU. The GenieX session was released, not reused. |
| C4 | Activate the GenieX row again. | A GenieX session is built (not the llama.rn one relabelled). |

## D. Per-thread routing and stale state

| # | Step | Expected |
|---|---|---|
| D1 | Thread 1: route to the GenieX row (GPU). Thread 2: route to the original row. Alternate between them. | Each answer's details name its own row and backend. No answer is labelled GenieX while llama.rn ran, or the reverse. |
| D2 | Kill the app with the GenieX row active; reopen. | The GenieX row restores on GenieX with its saved mode (GPU); it does not land on llama.rn. |
| D3 | With the GenieX row loaded, open Settings → primary model compute section. | Shows the row's own selection; "Loaded:" matches the running mode. |

## E. Optional: Q4_0 (HTP and hybrid)

Needs a Q4_0 GGUF of the same model installed on the llama.cpp lane through the normal app
paths (Add from Hugging Face `unsloth/Qwen3-4B-Instruct-2507-GGUF`, file
`Qwen3-4B-Instruct-2507-Q4_0.gguf`, or Import a local `.gguf`).

| # | Step | Expected |
|---|---|---|
| E1 | Run with GenieX on the Q4_0 row. | Dialog says Q4_0 and that HTP and hybrid can be chosen afterwards. |
| E2 | Select **HTP / NPU only**; reload; ask. | Compute **npu**; diagnostics show a scoped HTP0 binding line. |
| E3 | Select **HTP + CPU hybrid**; reload; ask. | Compute **hybrid**; no claim of NPU execution. |
| E4 | GPU and CPU on the same row. | As B and C. |

## F. Refusals

| # | Step | Expected |
|---|---|---|
| F1 | Rename-mismatch is not reachable from the UI; skip unless a mislabelled file is at hand. | "The file name says X but its metadata declares Y. Not registered." No row. |
| F2 | Try Run with GenieX a second time on the same original. | Not offered: no button; the card states it is already registered and where the entry is. |

## G. Deletion safety (both directions)

Run in this order. Each step starts from the state the previous one left. (Corrected after
1218: the earlier G2 asked for a re-download while the GenieX row from G1 still named the
catalog file, which the app refuses by design — a download onto a path another entry names would
overwrite or, on failure, unlink that entry's live bytes.)

| # | Step | Expected |
|---|---|---|
| G1 | With the GenieX row **not** loaded, delete the **original** row. | Only that row disappears. The GenieX row stays, reads "Shares its file with: a deleted entry (this entry now holds the file)", and still loads and answers. Free storage unchanged. The catalog card now offers **Download** (it has no llama.cpp row). |
| G2 | While the GenieX row from G1 still exists, tap **Download** on the Q4_K_M catalog card. | Refused, nothing downloaded: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf is already on this device as "… (GenieX)". Delete that entry first to download it again." The GenieX row and its file are untouched. |
| G3 | Delete the GenieX row (now the last row naming the file; unload it first if it is loaded). | The file is removed (free storage rises by ~2.5 GB). |
| G4 | Download the catalog Q4_K_M again; when ready, Run with GenieX on it (any mode); then delete the **GenieX** row first. | Only the GenieX row disappears; the llama.cpp row still loads and answers. Free storage unchanged by the delete. |
| G5 | Run with GenieX on it again; activate the GenieX row and get an answer; then, with it loaded and active, delete the **original** row. | The GenieX session is not unloaded; answering continues. The GenieX row now holds the file. |

## H. Regressions to spot-check

- The Diagnostics developer import (GenieX llama.cpp lane (SPIKE) → Import GGUF) still works
  for a Q4_0 push and still loads by manager name (diagnostics `loadSource: manager`).
- QAIRT rows unchanged; no "Run with GenieX" on them.
- An ordinary llama.cpp chat (original row) is unchanged.

## Record

Build, commit, each row and mode tried, TTFT/prefill/decode per turn, the evidence state before
and after, and every export. Failures go to `docs/BUGS.md` under the G22 heading.

## Results on 0.4.1.1219 (owner, 2026-12-10)

**Build:** 0.4.1.1219 at `01a386a` (pre-rewrite `bcf30a1`), profile `full`, official PostCog signing. Provenance and signer
verified in place on 2026-12-10 (`verify-apk full … --version-code 1219 --commit bcf30a1…
--version-rule four-component`, exit 0; `release-signing verify-apk --mode official`, exit 0).
APK SHA-256 `8c34672cd9d40e3f7ae05fb5e1aea0e0bdecad793d295608805b177e6ff07b28`. Not archived:
routine physical-acceptance builds are no longer archived (`docs/RELEASING.md` → "Build artifact
retention").
**Device:** OnePlus 15. **Model:** the catalog Qwen3 4B Instruct (2507) Q4_K_M already installed;
no further download.

| Row | Result |
|---|---|
| A1 | **Passed.** Both catalog models expose Run with GenieX (#132 physically corrected). |
| A2, A3, A5, A6 | Not reported. |
| A4 | **Passed (registration):** registered for GPU (OpenCL) with no further download; both registrations reference the same existing GGUF path; the original CPU registration remains available. Free-storage reading not reported. |
| B1 | **Passed.** GenieX GPU answers; details carry TTFT, prefill and decode. |
| B2 | **Passed (reported fields):** `loadSource: registry-path`, `requestedComputeUnit: gpu`, `successfulGeneration: true`, "Found device: GPUOpenCL", "Using 1 device(s): GPUOpenCL", `n_gpu_layers=-1`, `computeAttested: false`. |
| B3 | **Passed.** Durable GPU success evidence matching the installation, device and runtime. |
| B4 | **Passed.** Incremental session reuse on the second turn. |
| B5 | Recorded below (information, not a threshold). |
| C1, C2, C4 | Not tested. |
| C3 | Not tested as specified. The original llama.rn CPU row was measured (below); session release was not reported. |
| D1–D3 | Not tested. |
| E1–E4 | Not tested (no Q4_0 installed; G22-M2). |
| F1, F2 | Not reported. |
| G1–G5 | Not tested. |
| H | Not reported. |

**Measured (one run each; observed latency, not a controlled benchmark):**

| Measurement | llama.rn CPU | GenieX GPU first turn | GenieX GPU warm turn |
|---|---:|---:|---:|
| Total turn | 51022 ms | 8304 ms | 2441 ms |
| Model processing | 50954 ms | 8227 ms | 2391 ms |
| Prompt tokens | 1599 | 1612 | 18 |
| Generated tokens | 49 | 15 | 31 |
| Prefill tok/s | 35.5 | 221 | 49.1 |
| Decode tok/s | 8.62 | 17.4 | 15.9 |
| TTFT | unavailable | 7.31 s | 370.794 ms |

About 6.1× (first turn) and 20.9× (warm turn) lower total turn time than the CPU turn. These
are observed response latencies on different turns, not a hardware benchmark. `computeAttested`
stays false: this does not establish exclusive GPU execution or per-operation placement.

**Also observed (G29, not investigated here):**
- Native model initialization takes ~24 s, separate from inference.
- The earlier 8.978 s CPU result (1218) remains unexplained.
- KV reuse reporting still exceeds the actual prompt size.

**Verdict:** G22-M1 registration and GenieX GPU inference on Q4_K_M are physically established.
G22-M1 is **not yet accepted**. Still outstanding: C (mode switching), D (per-thread routing,
restart), G (deletion safety), and the unreported A/F/H rows.

## Further results on 0.4.1.1219 (owner, 2026-12-10, second report)

Same APK. These rows update the table above; rows not listed keep their earlier result.

| Row | Result |
|---|---|
| C1 | **Passed.** GenieX CPU inference. |
| C2 | **Passed.** Switching GenieX CPU → GPU. |
| C3 | **Passed (switching).** Back to the original llama.rn CPU registration. Session release not separately reported. |
| C4 | **Passed.** Returning to GenieX GPU. |
| D1 | **Passed for per-thread compute routing only:** alternating a GPU conversation with a conversation carrying a GenieX CPU override worked. **Thread navigation not passed:** returning to the GPU thread once showed an empty conversation that reappeared after switching away and back (BUGS #133). |
| D2 | **Passed.** Restarting the app with GPU selected. |
| D3 | Not reported. |
| F2 | **Passed.** The original catalog card explains the existing registration. |
| G1–G5 | **Still physically untested** (shared-file deletion safety). |

**Observed model-processing times** (screenshots and diagnostics; observations, not controlled
benchmarks):

| Run | Model processing |
|---|---:|
| GenieX CPU | 28.453 s |
| GenieX GPU | 9.601 s |
| llama.rn CPU | 66.014 s |
| Return to GenieX GPU | 10.985 s |
| Subsequent warm GPU turn | 4.126 s |
| GPU after app restart | 10.718 s |

**Also observed (G29, recorded only):**
- Android animation is visibly degraded while GPU inference runs: keyboard dismissal takes about
  three slow steps.
- Background extraction cleared reusable conversation state (`sessionScopeReset: true`,
  `sessionIncrementalReuse: false`, `sessionHolds: nothing`).

**Verdict:** G22-M1 is still **not accepted**. Outstanding: G1–G5 (deletion safety), D3, the
unreported A2/A3/A5/A6, F1 and H rows, and thread navigation (#133, tracked separately). A2's
dialog has been replaced by the G22-M2 chooser in source; on 1219 it is still the three-button
dialog.
