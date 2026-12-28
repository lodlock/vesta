// A QAIRT bundle is made for Qualcomm's own runtime, which the BigMoE engine is not. For such a
// model the same model as a GGUF is named, if the catalog has it.

import { CATALOG } from "../models/catalog";
import { catalogCardRows } from "../models/catalog-identity";
import type { CatalogModel, InstalledModel } from "../models/types";
import { replacesGenieX } from "./variant";

/** "qualcomm/Qwen3-4B-Instruct-2507" and "unsloth/Qwen3-4B-Instruct-2507-GGUF" are one model. */
const plainName = (repo: string) =>
  repo.slice(repo.lastIndexOf("/") + 1).toLowerCase().replace(/[-_ ]?gguf$/, "").replace(/[^a-z0-9.]+/g, "-");

/** The same model, by its whole name, never a similar one. Q4_0 first: the NPU's own format. */
export function ggufFor(row: Pick<InstalledModel, "runtimeModelName">, catalog: readonly CatalogModel[] = CATALOG): CatalogModel | null {
  if (!row.runtimeModelName) return null;
  const same = catalog.filter((c) => c.role === "primary" && plainName(c.hfRepo) === plainName(row.runtimeModelName!));
  return same.find((c) => c.quant === "Q4_0") ?? same[0] ?? null;
}

export type Replacement =
  | { step: "none" }
  | { step: "unknown" }
  | { step: "download" | "loading"; entry: CatalogModel }
  /** It is on the phone. `added`: it already runs with the engine. */
  | { step: "ready"; entry: CatalogModel; added: boolean };

export function replacementFor(row: InstalledModel, installed: readonly InstalledModel[]): Replacement {
  if (!replacesGenieX() || row.backend !== "qualcomm_npu" || row.role !== "primary") return { step: "none" };
  const entry = ggufFor(row);
  if (!entry) return { step: "unknown" };
  const have = catalogCardRows(CATALOG, installed).get(entry.id);
  if (!have) return { step: "download", entry };
  if (have.state !== "ready") return { step: "loading", entry };
  return { step: "ready", entry, added: installed.some((m) => m.backend === "bigmoe" && m.filePath === have.filePath) };
}
