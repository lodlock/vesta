# G22-M1 physical acceptance checklist — GenieX execution for an installed GGUF

**Branch:** `geniex-gguf-lane`. **Needs:** an official APK built from this branch at or after the
#132 fix (1218, at `c0bbcd9`, predates it and fails A1). **Device:** the owner's OnePlus 15 (SM8850).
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
