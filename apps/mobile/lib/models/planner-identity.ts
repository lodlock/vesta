import { CATALOG } from "./catalog";
import type { InstalledModel } from "./types";

export interface PlannerIdentity {
  /** Name identity, not an assertion that two artifacts contain identical weights. */
  logicalId: string | null;
  family: string | null;
  paramsB: number | null;
  source: "catalog" | "hf-repo" | "runtime-name" | "file-name" | "display-name" | "unknown";
  strengthSource: "catalog" | "explicit-size-token" | "unknown";
}

function normalize(name: string): string {
  return name.toLowerCase().replace(/\.gguf$/i, "")
    .replace(/[\s_()]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

/** Read explicit identity tokens; never infer parameter count from bytes or quant. */
export function plannerIdentity(model: InstalledModel): PlannerIdentity {
  const catalog = CATALOG.find((entry) => entry.hfRepo === model.hfRepo);
  let source: PlannerIdentity["source"];
  let name: string;
  if (model.hfRepo) {
    name = model.hfRepo.split("/").pop()!;
    source = catalog ? "catalog" : "hf-repo";
  } else if (model.runtimeModelName) {
    name = model.runtimeModelName.split("/").pop()!;
    // importedBundleModelName preserves the exporter model before this suffix.
    if (model.runtimeModelName.startsWith("imported/")) {
      name = name.replace(/-w\d+a\d+-.+$/i, "");
    }
    source = "runtime-name";
  } else if (model.hfFile) {
    name = model.hfFile;
    source = "file-name";
  } else {
    name = model.displayName;
    source = "display-name";
    // Remove only labels LODNARB itself appends, never arbitrary model revisions.
    name = name.replace(/\s*\(NPU(?:, chipset override)?\)$/i, "");
    if (model.targetSoc && name.endsWith(` (${model.targetSoc})`)) {
      name = name.slice(0, -model.targetSoc.length - 3);
    }
  }
  // Strip representation and the recorded quant, retaining Instruct/date/fine-tune.
  name = name.replace(/\.gguf$/i, "");
  if (model.quant) {
    const suffix = normalize(model.quant);
    const normalized = normalize(name);
    name = normalized.endsWith(`-${suffix}`) || normalized.endsWith(`.${suffix}`)
      ? normalized.slice(0, -suffix.length - 1) : name;
  }
  name = name.replace(/-gguf$/i, "");
  // A decimal in a size token is meaningful and remains intact.
  const sizes = [...name.matchAll(/(?:^|[-_\s])(\d+(?:\.\d+)?)b(?=$|[-_\s])/gi)];
  const params = sizes.length === 1 ? Number(sizes[0][1]) : null;
  // MoE active-vs-total and E2B-style identities need richer metadata. No guess.
  const explicitParams = params && !/(?:^|[-_\s])a\d+(?:\.\d+)?b(?:$|[-_\s])/i.test(name)
    ? params : null;
  const logicalId = normalize(name) || null;
  const sizeIndex = sizes.length === 1 ? sizes[0].index! : -1;
  const family = sizeIndex > 0 ? normalize(name.slice(0, sizeIndex)) : null;
  return {
    logicalId,
    family,
    paramsB: catalog?.paramsB ?? explicitParams,
    source: logicalId ? source : "unknown",
    strengthSource: catalog ? "catalog" : explicitParams ? "explicit-size-token" : "unknown",
  };
}
