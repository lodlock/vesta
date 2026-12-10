# G22-M2 implementation and validation — Q4_0 from the catalog, runtime choice at download

**Date:** 2026-12-10. **Branch:** `geniex-gguf-lane` (`.worktrees/ln`), continuing after `829f74e`.
**Plan:** `docs/investigations/2026-12-10-g22-m2-plan.md`, approved by the owner with D-M2-1…5 as
recommended and the refinements below. **Physical checklist:**
`docs/reports/2026-12-10-g22-m2-physical-checklist.md`. **No APK was built;** no native code
changed, so no Gradle run was needed and no build number was consumed.

## 1. What an ordinary user can now do

- Download **Qwen3 4B Instruct (2507) Q4_0** from Recommended. It is a separate card from the
  Q4_K_M entry (D-M2-1, D-M2-4).
- Choose, before anything is fetched, **llama.cpp (llama.rn) · CPU** or **GenieX llama.cpp** with
  **CPU**, **Adreno GPU (OpenCL)**, **HTP / NPU only** or **HTP + CPU hybrid**. Nothing is
  preselected, and Download stays disabled until a row is picked (D-M2-2).
- Use the same four-unit chooser for **Run with GenieX** on an already-installed GGUF, so HTP and
  hybrid can be chosen directly where the quantization allows (D-M2-5).

## 2. Design

### 2.1 Catalog identity (`lib/models/catalog-identity.ts`)

A card no longer owns "the row with my repository". Five facts are kept apart:
- repository (`hfRepo`);
- downloaded file (`hfFile`);
- the quantization the file's **own** metadata declares (`ggufFileType`);
- runtime registration (a GenieX path registration is never a card's row);
- ownership (which card shows, verifies and deletes the row).

Rules, per row:
1. **Exact file.** A row whose `(hfRepo, hfFile)` is an entry's exact file belongs to that entry.
   For a **strict** entry, a *ready* row must also have had its metadata read, and that metadata
   must declare the entry's quantization. Otherwise the row is not that entry's artifact and is
   listed under Installed as what it really is. A strict row that is still downloading, paused or
   failed stays on its card, where progress, Cancel and Delete live.
2. **Legacy provenance.** Otherwise a non-strict entry claims a row of its repository only if the
   row carries that entry's catalog-download provenance: the display name and quantization label
   that `downloadFromCatalog` writes. This keeps a pre-M2 download that took a fallback file on
   its card. A file added by hand from the same repository is labelled with the repository name
   and has no quantization, so it is not absorbed.
3. **Ambiguity stays visible.** A row two entries could claim, or a second row competing for a
   card that already shows one, is listed under Installed. Exact-file rows are preferred over
   provenance claims.

**Already-installed Q4_0.** A ready copy of the exact Q4_0 file whose metadata has not been read
yet (for example from Add from HuggingFace) has its metadata read once
(`checkCatalogQuant`, `needsQuantCheck`). The label is recorded on the row
(`setModelGgufMetadata`; the existing v21 column, no migration), after which the Q4_0 card claims
it. Tapping Download on the Q4_0 card while any row holds that file never downloads it again:
- with the llama.cpp choice, the user is told it is already there;
- with a GenieX choice, the M1 registration is made on the row that holds it, but only if its
  metadata declares Q4_0.

**Q4_K_M unchanged.** The owner's stored Q4_K_M rows match their entry's exact file, so their
cards, actions and GenieX reason lines are unchanged.

### 2.2 Strict file (`CatalogModel.strictFile`, `pickStrictCatalogFile`)

- **Exact file only.** The entry takes only `Qwen3-4B-Instruct-2507-Q4_0.gguf`, with the SHA-256
  that the live listing publishes for it. There is no quant-substring match and no `files[0]`
  fallback.
- **No listing, no download.** If the listing is unavailable, nothing is downloaded (D-M2-3).
- **Live tree on 2026-12-10:** 2,375,773,280 bytes, SHA-256 `e0ba675d…613be2`. The download
  always uses the tree's values at that moment, never a pinned copy.
- **Metadata check after download.** The row is inserted with no quantization label. The label
  is written only from `general.file_type`. On a mismatch or unreadable metadata:
  - the row stays an ordinary llama.cpp row, labelled with its real metadata, under Installed;
  - no GenieX registration is made, and the user is told why;
  - the row is not auto-activated.
- **Legacy entries keep their lenient pick** and the fallback without a listing.

### 2.3 The runtime choice at download (`downloadFromCatalog(model, lane)`)

- **When the choice is required.** In a GenieX build, a chat entry needs an explicit
  `DownloadLane`, and the store refuses one without it (the UI never sends one without it). An
  embedding entry, or any entry in a build without GenieX, asks nothing.
- **Offers are checked before fetching.** A GenieX unit is checked against
  `genieXOffersForQuant(entry.quant)` before anything is downloaded. That function asks
  `genieXComputeOffers`, the existing single source, about the row the registration would create.
- **GenieX downloads exactly as llama.cpp does.** Once the row is `ready` and verified, the store
  calls the **M1 `registerGenieXAlternate`** with the chosen unit. It is the same eligibility,
  the same refusals and the same shared-file rules; there is no new row type.
- **Refused registration.** The verified llama.cpp row is kept, and the message says to use "Run
  with GenieX" on its card.
- **Nothing persists the choice.** A failed, cancelled or paused download registers nothing. So
  does an app that dies: the choice lives only in that call. After a restart the row is an
  ordinary llama.cpp row with "Run with GenieX" available, and no compute mode is ever
  registered automatically.
- **Auto-activation.** A GenieX choice does not auto-activate the llama.rn row as the first
  installed model; the user did not ask for llama.rn.

### 2.4 The chooser (`components/ComputeChooser.tsx`)

- **Layout.** A modal list with Cancel and a confirm button.
  - Download: llama.cpp first, then the four GenieX units.
  - Run with GenieX: the four units.
- **Labels.** Each option names the runtime and the unit, and every GenieX unit reads
  "experimental".
- **Disabled options.** An option the quantization is not offered is disabled with the lane's
  reason ("Q4_K_M has no Hexagon (HTP) kernels…"). When the GenieX runtime was probed and did not
  start, every GenieX option is disabled with the runtime's reason. An unprobed runtime is not
  treated as unavailable; the load refuses later as before.
- **No preselection.** Nothing is selected on opening, and the pick is cleared on every exit.
- **Theme.** Colors come from `lib/theme.ts`.
- **Shared labels.** The unit labels are shared with the row's compute selector
  (`GENIEX_UNIT_LABELS`).

### 2.5 Unchanged

- **Native code.** No Kotlin or Gradle file changed.
- **No migration.**
- **Evidence and attestation.** `computeAttested` stays false. An NPU run still needs the scoped
  HTP0 binding line, hybrid is never labelled NPU, and a failed HTP load is a refusal.
- **Rules.** Fallback, session reuse, deletion, path containment (`GgufModelPathGuard`) and the
  compute selector's rules.

## 3. Files

- **New:**
  - `lib/models/catalog-identity.ts`;
  - `components/ComputeChooser.tsx`;
  - tests: `lib/models/__tests__/catalog-identity.test.ts`,
    `lib/store/__tests__/catalog-download-lane.test.ts` and
    `app/__tests__/models-catalog-q4_0.test.tsx`.
- **Changed:**
  - `lib/models/catalog.ts`: the Q4_0 entry;
  - `lib/models/types.ts`: `strictFile`;
  - `lib/models/geniex-gguf-lane.ts`: `genieXOffersForQuant`, `GENIEX_UNIT_LABELS`,
    `DownloadLane`;
  - `lib/models/model-registry.ts`: `setModelGgufMetadata`;
  - `lib/store/model-store.ts`: `downloadFromCatalog(model, lane)`, `checkCatalogQuant`, and
    `runDownload`'s metadata check, return value and auto-activation flag;
  - `app/models.tsx`: card rows, Installed list, quant check, download chooser;
  - `components/GenieXAlternateAction.tsx`: the chooser instead of the Alert;
  - `components/GenieXComputeSelector.tsx`: shared labels.
- **Existing tests updated:**
  - `components/__tests__/GenieXAlternate.test.tsx`: the dialog became the chooser;
  - `app/__tests__/models-geniex-alternate.test.tsx` (#132): only its dialog interaction
    changed;
  - `app/__tests__/models-activation.test.tsx` and `app/__tests__/models-installed-npu.test.tsx`:
    fixtures with only a repository became real catalog downloads with their file;
  - `lib/store/__tests__/geniex-alternate-lifecycle.test.ts`: passes an explicit llama.cpp lane.

## 4. Validation

**Full Jest:** 374 suites, **7144 tests, all passing**. M1's baseline was 7,097; M2 adds 47.

**`tsc --noEmit`:** clean. **ESLint** on the changed files: no new findings. Two pre-existing
findings in `GenieXComputeSelector.tsx` (an unescaped `'` and an exhaustive-deps warning) and one
in `app/models.tsx` (`Thinking`, line ~927) are present at `829f74e` and are unchanged.

Tests by plan item (§5 of the plan):

**Catalog identity**
- *Real Models screen and store:*
  - the owner's pre-M2 Q4_K_M rows stay on their card with Run with GenieX (#132), and a Q4_0
    row goes only to the Q4_0 card;
  - a hand-added same-repository GGUF is listed under Installed;
  - an unread copy of the Q4_0 file is read once and then claimed;
  - a copy whose metadata declares Q4_K_M stays under Installed.
- *Pure:* fallback provenance, the ambiguity rule, in-flight strict downloads, and the
  registration, manager and NPU exclusions.
- *Negative control:* with the pre-M2 repository-only rule temporarily restored, **8 tests
  fail** across the new screen, identity and #132 suites. The file was restored and verified
  afterwards.

**Strict pick**
- With the exact file absent, the download is refused and nothing is substituted.
- With no published SHA-256, it is refused.
- With no listing, it is refused, while the legacy Q4_K_M entry still falls back
  (`expectedSha256: null`, size unverified).

**Metadata mismatch**
- A "Q4_0" download that declares Q4_K_M keeps `quant: "Q4_K_M"` and `ggufFileType: 15`, gets
  no GenieX row, and the user is told why.
- Unreadable metadata is not taken as Q4_0.

**Lane choice** (store, over an in-memory registry)
- With no lane in a GenieX build, nothing is listed or downloaded.
- llama.cpp produces exactly one row, labelled Q4_0 from the metadata and auto-activated as
  before.
- GenieX + HTP produces the llama.cpp row plus one registration with `npu`. The registration is
  inserted after `finalizeModel`; there is one download and no auto-activation.
- A unit the quantization is not offered is refused before downloading.
- A build without GenieX asks nothing.
- A failed, cancelled or paused download registers nothing.
- A refused registration keeps the verified row and says how to retry.
- An already-installed Q4_0 file is not downloaded again: a GenieX choice registers it, a
  llama.cpp choice says it is there, and a mismatched holder is neither downloaded nor
  registered.

**Chooser**
- *Screen:* nothing is preselected, and Download stays disabled until a pick. Cancel downloads
  nothing. The chosen lane and unit reach the store. The Q4_K_M entry shows HTP and hybrid
  disabled with the reason. Embedding entries and builds without GenieX ask nothing.
- *Registration:* Q4_K_M offers two units and Q4_0 four. When the runtime did not start, every
  unit is disabled. Cancel registers nothing, and a refusal still uses its Alert.

**#132**
- `models-geniex-alternate.test.tsx` passes, 5 of 5. Its assertions are unchanged, except that
  the CPU/GPU choice is made in the chooser.

**Storage**
- No migration. `setModelGgufMetadata` writes the existing v21 column.

## 5. Limitations and what is not done

- **Not on a device.** The Q4_0 download, HTP/hybrid on runtime 2.45+ on this device, and UI
  responsiveness under NPU are for the physical checklist.
- **The chooser's "experimental" label is static.** It does not read per-mode device evidence,
  as before. Confirmed state per mode stays in the fallback profile and Diagnostics.
- **Metadata read once per process.** An unread Q4_0 copy whose metadata cannot be read stays
  under Installed for that process; the next launch tries again.
- **Thread model bar (#134):** not implemented. It needs chat-screen changes beyond M2 (the bar
  exists only for thread overrides; selected and loaded compute need async and engine reads).
  Recorded as a separate scoped correction.
- **Not in scope:**
  - #133 (empty conversation on thread return), recorded and to be investigated separately;
  - G29 (initialization, UI responsiveness, the background-extraction reset), recorded only;
  - G03, G12, G15;
  - M1's remaining physical rows (deletion safety G1–G5), which are M1 acceptance.
