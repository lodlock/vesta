// G22-M2: which installed row a catalog card stands for, and which file a
// catalog download may fetch.
//
// Before M2 a card owned every row whose `hfRepo` it named. That stopped being
// true the moment the catalog listed two files of the same repository (the
// Qwen3 4B Instruct 2507 Q4_K_M and Q4_0 entries): both cards would have shown
// the same row, and every GGUF a user added from that repository by hand
// would have been hidden behind a card that did not describe it.
//
// The facts kept apart here:
//
//   repository      `hfRepo`: where the bytes came from. Never enough alone.
//   file            `hfFile`: which file of the repository was downloaded.
//   quantization    what the file's OWN GGUF metadata declares
//                   (`ggufFileType`), as opposed to the catalog's label or
//                   the file name, which are only claims.
//   registration    which runtime a row is for. A GenieX path registration
//                   (G22-M1) is never a card's row; it is its own entry.
//   ownership       which card shows, verifies and deletes the row.
//
// The rules, decided per row:
//
// 1. A row whose (repository, file) is an entry's exact file belongs to that
//    entry. For a strict entry (`strictFile`) a READY row must also have had
//    its metadata read and declare the entry's quantization; until then, or
//    if it declares something else, it is not that entry's artifact and is
//    listed under Installed with what it really is. A strict entry's row that
//    is still downloading, paused or failed is its card's, because that is
//    where its progress and Cancel/Delete live.
// 2. Otherwise a non-strict entry claims a row of its repository only if the
//    row carries that entry's own catalog download provenance: the display
//    name and quantization label a catalog download writes. That is how a
//    pre-M2 download that took a fallback file stays on its card, while a
//    file added by hand from the same repository (labelled with the repository
//    name and no quantization) does not.
// 3. Ambiguity is never resolved by guessing: a row two entries could claim by
//    rule 2, or a second row competing for a card that already shows one, is
//    listed under Installed, where it stays reachable.

import { isGenieXPathRegistration, ggufFileTypeLabel } from "./geniex-gguf-lane";
import { isNpuModel } from "./npu-compat";
import type { HfFile } from "./hf-client";
import type { CatalogModel, InstalledModel } from "./types";

const baseName = (p: string) => (p.split("/").pop() ?? p).toLowerCase();

/** Rows a catalog card can stand for at all: llama.cpp-shaped GGUF rows. */
function cardEligible(row: InstalledModel): boolean {
  return !isNpuModel(row) && row.artifact === "gguf" && !row.runtimeModelName &&
    !isGenieXPathRegistration(row) && !!row.hfRepo;
}

/** The entry whose exact file this row is, ignoring every other rule. */
export function exactCatalogEntry(row: InstalledModel, catalog: readonly CatalogModel[]): CatalogModel | null {
  if (!row.hfRepo || !row.hfFile) return null;
  const file = baseName(row.hfFile);
  return catalog.find((c) => c.hfRepo === row.hfRepo && baseName(c.preferredFile) === file) ?? null;
}

/** Which entry claims `row` (rules 1 and 2), or null. Pure. */
export function catalogEntryForRow(row: InstalledModel, catalog: readonly CatalogModel[]): CatalogModel | null {
  if (!cardEligible(row)) return null;
  const exact = exactCatalogEntry(row, catalog);
  if (exact) {
    if (!exact.strictFile) return exact;
    if (row.state !== "ready") return exact;
    return ggufFileTypeLabel(row.ggufFileType) === exact.quant ? exact : null;
  }
  const claimants = catalog.filter((c) => !c.strictFile && c.hfRepo === row.hfRepo &&
    row.displayName === c.displayName && row.quant === c.quant);
  return claimants.length === 1 ? claimants[0] : null;
}

/**
 * The row each card shows, by entry id. An exact-file row is preferred over a
 * provenance claim; a second claimant is left for Installed (rule 3). Pure.
 */
export function catalogCardRows(
  catalog: readonly CatalogModel[],
  installed: readonly InstalledModel[],
): Map<string, InstalledModel> {
  const out = new Map<string, InstalledModel>();
  for (const exactFirst of [true, false]) {
    for (const row of installed) {
      const entry = catalogEntryForRow(row, catalog);
      if (!entry || out.has(entry.id)) continue;
      if ((exactCatalogEntry(row, catalog)?.id === entry.id) !== exactFirst) continue;
      out.set(entry.id, row);
    }
  }
  return out;
}

/**
 * A ready row that is exactly a strict entry's file but whose metadata has not
 * been read yet: reading it is what lets the card claim it (or not) instead of
 * offering to download the same file again. Pure.
 */
export function needsQuantCheck(row: InstalledModel, catalog: readonly CatalogModel[]): boolean {
  return cardEligible(row) && row.state === "ready" && row.ggufFileType == null &&
    !!exactCatalogEntry(row, catalog)?.strictFile;
}

export type CatalogFilePick =
  | { ok: true; file: HfFile }
  | { ok: false; reason: string };

/**
 * Which file of the live listing a strict entry may download. Pure.
 *
 * Only the exact file, and only with the SHA-256 the listing publishes for it:
 * a strict entry exists to fetch one specific quantization, so any other file
 * — or this one without a digest to check it against — is a refusal.
 */
export function pickStrictCatalogFile(files: readonly HfFile[], entry: CatalogModel): CatalogFilePick {
  const want = baseName(entry.preferredFile);
  const file = files.find((f) => baseName(f.path) === want);
  if (!file) {
    return { ok: false, reason: `${entry.hfRepo} no longer lists ${entry.preferredFile}. Nothing was downloaded; no other file is substituted.` };
  }
  if (!file.sha256) {
    return { ok: false, reason: `${entry.hfRepo} publishes no SHA-256 for ${entry.preferredFile}, so it cannot be verified. Nothing was downloaded.` };
  }
  return { ok: true, file };
}
