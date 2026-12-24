# G22-M2 physical acceptance checklist — Q4_0 from the catalog, runtime choice at download

**Applies to:** the first APK built from G22-M2 (`geniex-gguf-lane`, after `8bc9c74`). **No APK
has been built yet;** building one needs owner authorization. **Device:** the owner's OnePlus 15
(SM8850). **Implementation:** `docs/reports/2026-12-10-g22-m2-implementation.md`.

**Scope.** M2 acceptance only. The outstanding G22-M1 rows (deletion safety G1–G5, D3, and the
unreported A/H rows) stay in `docs/reports/2026-12-08-g22-m1-physical-checklist.md` and are not
M2 acceptance. Thread navigation (#133) is not part of M2 either; if an empty conversation shows
up during these rows, record it there.

**One download in total.** Every row below runs on the owner's existing rows and **one** Q4_0
download (~2.38 GB). Nothing is deleted to be downloaded again. Which runtime a download
chooses is covered by automated tests (`lib/store/__tests__/catalog-download-lane.test.ts`,
`app/__tests__/models-catalog-q4_0.test.tsx`), so the llama.cpp lane is exercised physically by
running the same file's llama.cpp row (D1).

**Before starting:** the owner's installed rows as on 1219: Qwen3 1.7B Q4_K_M, Qwen3 4B
Instruct (2507) Q4_K_M, and its GenieX registration "Qwen3 4B Instruct (2507) (GenieX)". About
2.5 GB free storage for the Q4_0 file. Note the free storage.

**Times** are observed latencies, not benchmarks. Record total turn, model processing, TTFT,
prefill and decode from message details, as on 1219.

## A. Existing rows are unchanged (no re-download)

| # | Do | Expect |
|---|---|---|
| A1 | Open **Models**. | Recommended lists five cards. The **Qwen3 4B Instruct (2507)** Q4_K_M card still shows its installed row (Active/Unload/Verify/Delete as before) and *GenieX: already registered as "Qwen3 4B Instruct (2507) (GenieX)" (listed under Installed).* The **1.7B** card shows its row and **Run with GenieX (experimental)**. The new **Qwen3 4B Instruct (2507) Q4_0** card shows **Download**. The GenieX registration is under Installed; nothing else is. |
| A2 | Activate the existing **Q4_K_M (GenieX)** row (GPU) and ask one question in a new thread. | Answers as on 1219: backend GenieX llama.cpp, compute **gpu**. Nothing was re-downloaded. |

## B. The choice at download

| # | Do | Expect |
|---|---|---|
| B1 | On the **Qwen3 8B** card (not installed), tap **Download**. | A chooser titled *Download Qwen3 8B*: **llama.cpp (llama.rn) · CPU** and four GenieX rows, each "· experimental". **HTP / NPU only** and **HTP + CPU hybrid** are disabled with *Not offered: Q4_K_M has no Hexagon (HTP) kernels…*. Nothing is selected; **Download** is disabled. |
| B2 | **Cancel.** | Nothing downloads; no row appears. (Do not download the 8B.) |
| B3 | On the **Q4_0** card, tap **Download**. | The same chooser for *Qwen3 4B Instruct (2507) Q4_0*. All five rows are enabled, and the text says only the exact file with HuggingFace's SHA-256 is downloaded and that its metadata must declare Q4_0. Nothing is selected. |
| B4 | Tap **GenieX llama.cpp · HTP / NPU only**, then **Download**. | A progress bar on the Q4_0 card. **Only one** download runs. |
| B5 | When it completes. | The Q4_0 card shows its row, verified upstream, and *GenieX: already registered as "Qwen3 4B Instruct (2507) Q4_0 (GenieX)" (listed under Installed).* Under Installed, the new GenieX row reads *Backend: GenieX llama.cpp · EXPERIMENTAL*, *Quantization (GGUF metadata): Q4_0 (file_type 2)*, *Shares its file with: Qwen3 4B Instruct (2507) Q4_0*. Its compute selector shows **Selected: HTP / NPU only**, with all four modes enabled. Free storage dropped by ~2.38 GB once, not twice. The active model did **not** change. |

## C. NPU, hybrid, GPU and CPU on the Q4_0 GenieX row

| # | Do | Expect |
|---|---|---|
| C1 | Activate the **Q4_0 (GenieX)** row. Start a new thread; ask a plain question. | An answer. Details: backend GenieX llama.cpp, compute **npu**. Record the times. |
| C2 | Diagnostics → backends → GenieX llama.cpp. | `loadSource: registry-path`, `requestedComputeUnit: npu`, a **scoped HTP0 binding** device line, `computeAttested: false`. A failed HTP load is a refusal with the native reason, never a CPU or GPU run. Record it in BUGS if it happens; there is no workaround. |
| C3 | Ask a second question in the same thread. | Record the warm turn. Note whether the session was reused. |
| C4 | Select **HTP + CPU hybrid**, then **Reload selected model**; ask. | Compute **hybrid**, never labelled npu. Record the times. |
| C5 | Select **Adreno GPU (OpenCL)**, reload; ask. | Compute **gpu**. Record the times. |
| C6 | Select **CPU (GenieX llama.cpp)**, reload; ask. | Compute **cpu**, backend GenieX llama.cpp. Record the times. |
| C7 | Return to **HTP / NPU only**, reload; ask. | Compute **npu** again. |

## D. llama.cpp on the same file, and the Q4_K_M rows

| # | Do | Expect |
|---|---|---|
| D1 | Activate the **Q4_0** card's own row (llama.cpp). New thread; ask. | Backend llama.cpp (llama.rn), CPU. The GenieX session was released, not relabelled. Same file, no download. |
| D2 | Activate the **Q4_K_M** card's row (llama.cpp) and then its **GenieX** row; one question each. | Both answer as on 1219; nothing about them changed. |

## E. UI responsiveness during inference (G29 observation, not a pass/fail threshold)

On 1219, GPU inference visibly degraded Android animation: the keyboard dismissed in about
three slow steps. Compare, on the same screen, while a long answer is generating:

| # | Condition | Note for each: typing in the input, scrolling the thread, keyboard dismissal, other animations |
|---|---|---|
| E1 | Idle (no generation) | baseline |
| E2 | GenieX **GPU** (Q4_0 or Q4_K_M row) | |
| E3 | GenieX **NPU** (Q4_0 row) | |
| E4 | GenieX **hybrid** (Q4_0 row) | |
| E5 | llama.rn CPU (any llama.cpp row) | optional |

Describe what you see; a screen recording helps. This is evidence for G29, not M2 acceptance:
GPU contention with Android rendering is plausible but not established.

## F. Existing-model registration with the new chooser (D-M2-5)

| # | Do | Expect |
|---|---|---|
| F1 | On the **1.7B** card, tap **Run with GenieX (experimental)**. | The same chooser (not a three-button dialog): *Quantization (from the file's GGUF metadata): Q4_K_M*; CPU and GPU enabled; HTP and hybrid disabled with the Q4_K_M reason; nothing selected. |
| F2 | **Cancel.** | No row is added. |

## G. Deleting a Q4_0 row (M1 rules)

| # | Do | Expect |
|---|---|---|
| G1 | Unload if needed; delete the **Q4_0 (GenieX)** row. | Only that row goes; the Q4_0 card's llama.cpp row stays and still answers. Free storage unchanged. The card offers **Run with GenieX** again. |
| G2 | **Run with GenieX** on the Q4_0 card; choose **HTP + CPU hybrid**; **Register**. | A new GenieX row with **hybrid** selected. No download. (This is D-M2-5 with all four units.) |

Deleting the Q4_0 card's **own** row is not required for M2. If done, it follows M1 G1–G3: the
GenieX row keeps the file until it is the last row naming it.

## H. Optional: refusal paths

| # | Do | Expect |
|---|---|---|
| H1 | With the device offline, delete both Q4_0 rows (only if you accept a re-download later), then tap Download on the Q4_0 card and choose any option. | *Could not list unsloth/Qwen3-4B-Instruct-2507-GGUF to confirm … and its SHA-256 (…). Nothing was downloaded.* No row. |

## Record

For every row: passed / failed / not tested, with the observed text where it differs. For the
measured rows: the numbers from message details and the Diagnostics lines. Build, commit, profile,
signing and APK SHA-256 as verified in place (no archive, `docs/RELEASING.md` → "Build artifact
retention").
