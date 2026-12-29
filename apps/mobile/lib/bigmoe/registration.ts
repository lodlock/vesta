// Whether the NPU engine can run a model that is on the phone, by what its file says.

import * as FileSystem from "expo-file-system/legacy";
import { ggufFileTypeLabel } from "../models/geniex-gguf-lane";
import type { InstalledModel } from "../models/types";
import { t } from "../strings";
import { readExpertsOfFile, type ExpertFacts, type ExpertRead } from "./experts";
import { layerSizesOfFiles, type LayerSizes } from "./layer-sizes";
import { modelParts, partName } from "./parts";
import type { DenseShape } from "./compute";
import { engineKnows } from "./engine-models";
import { denseModelsAllowed, saveDenseShape, savedDenseShape } from "./settings";
import { replacesGenieX } from "./variant";

type Row = Pick<InstalledModel, "id" | "displayName" | "backend" | "artifact" | "role" | "runtimeModelName" |
  "sharedArtifactOf" | "state" | "filePath">;

/** Whether the action applies to this row at all, and what to show. No file is read. */
export type RegistrationOffer = { show: "none" } | { show: "action" | "takeover" } | { show: "already"; name: string };

export function registrationOffer(model: Row, installed: readonly Row[], inBuild: boolean): RegistrationOffer {
  const takeover = isTakeoverRow(model) && model.state === "ready" && replacesGenieX();
  if (!inBuild || (!takeover && refuseRow(model))) return { show: "none" };
  const part = partName(model.filePath);
  if (part && part.count > 1 && part.index !== 1) return { show: "none" };
  const existing = existingFor(model, installed);
  return existing ? { show: "already", name: existing.displayName } : { show: takeover ? "takeover" : "action" };
}

/** A chat model in GGUF format that GenieX ran (lib/bigmoe/takeover.ts). */
export function isTakeoverRow(model: Pick<Row, "backend" | "artifact" | "role">): boolean {
  return model.backend === "geniex_llama_cpp" && model.artifact === "gguf" && model.role === "primary";
}

export function existingFor(model: Row, installed: readonly Row[]): Row | undefined {
  return installed.find((m) => m.id !== model.id && m.backend === "bigmoe" && m.filePath === model.filePath);
}

function refuseRow(model: Row): string | null {
  if (model.backend !== "llama_cpp" || model.artifact !== "gguf" || model.runtimeModelName ||
      model.sharedArtifactOf || model.role !== "primary") {
    return t("bigmoe.refuse.kind", { model: model.displayName });
  }
  return model.state === "ready" ? null : t("bigmoe.refuse.notReady", { model: model.displayName });
}

export interface RegistrationPlan {
  ok: true;
  facts: ExpertFacts;
  parts: string[];
  /** All parts together. */
  totalBytes: number;
  /** Null for an expert model. */
  dense: DenseShape | null;
}
export type RegistrationVerdict = RegistrationPlan | { ok: false; reason: string };

export interface RegistrationPorts {
  modelsDir: string;
  readExperts: (path: string, readSplit: boolean) => Promise<ExpertRead>;
  /** Of an ordinary model: what each layer takes. Null when the file does not say it. */
  layerSizes: (parts: readonly string[], layers: number) => Promise<LayerSizes | null>;
  /** Null when there is no such file. */
  fileSize: (path: string) => Promise<number | null>;
  /** The switch for ordinary models. */
  denseAllowed: () => Promise<boolean>;
}

export async function planRegistration(
  model: InstalledModel | null | undefined,
  installed: readonly InstalledModel[],
  ports: RegistrationPorts,
): Promise<RegistrationVerdict> {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!model) return no(t("bigmoe.refuse.gone"));
  const refusal = refuseRow(model);
  if (refusal) return no(refusal);
  const existing = existingFor(model, installed);
  if (existing) return no(t("bigmoe.register.already", { model: existing.displayName }));
  if (!model.filePath.startsWith(ports.modelsDir) || model.filePath.slice(ports.modelsDir.length).includes("/")) {
    return no(t("bigmoe.refuse.place", { model: model.displayName }));
  }
  return inspectModel(model, ports);
}

/** What the file itself says, and whether the engine takes it. */
export async function inspectModel(model: InstalledModel, ports: RegistrationPorts): Promise<RegistrationVerdict> {
  const no = (reason: string) => ({ ok: false as const, reason });
  const part = partName(model.filePath);
  if (part && part.count > 1 && part.index !== 1) {
    return no(t("bigmoe.refuse.firstPart", { index: part.index, count: part.count }));
  }
  const parts = modelParts(model.filePath);
  const read = await ports.readExperts(model.filePath, parts.length > 1);
  if (!read.ok) return no(t("bigmoe.refuse.unreadable", { reason: read.error }));
  const { facts } = read;
  if (!engineKnows(facts.architecture)) {
    return no(t("bigmoe.refuse.architecture", { model: model.displayName, architecture: facts.architecture }));
  }
  const dense = facts.expertCount <= 1;
  if (dense && !(await ports.denseAllowed())) return no(t("bigmoe.refuse.notExpert", { model: model.displayName }));
  if (dense && !facts.layers) return no(t("bigmoe.refuse.unreadable", { reason: "the number of layers is missing" }));
  // A renamed part would otherwise be found out by the engine, minutes into a load.
  if (facts.splitCount !== null && facts.splitCount !== parts.length) {
    return no(t("bigmoe.refuse.partCount", { named: parts.length, declared: facts.splitCount }));
  }
  let totalBytes = 0;
  for (let i = 0; i < parts.length; i++) {
    const size = await ports.fileSize(parts[i]);
    if (!size) return no(t("bigmoe.refuse.partMissing", { index: i + 1, count: parts.length }));
    totalBytes += size;
  }
  return { ok: true, facts, parts, totalBytes, dense: dense ? denseShape(facts, totalBytes, await ports.layerSizes(parts, facts.layers!)) : null };
}

/** The tested list needs the exact file type, so one worked out from the weights does not count. */
function denseShape(facts: ExpertFacts, sizeBytes: number, sizes: LayerSizes | null): DenseShape {
  return { layers: facts.layers!, sizeBytes, architecture: facts.architecture, width: facts.width,
    fileType: facts.fileTypeFromWeights ? null : facts.fileType, sizes };
}

/** What cannot be read is not known; then the average of all layers counts. */
const sizesOf = (parts: readonly string[], layers: number) => layerSizesOfFiles(parts, layers).catch((err) => {
  console.warn("[bigmoe] sizes of the layers not read:", err);
  return null;
});

/** Entries from before the whole metadata was read: what they lack is read from the file, once. True when the entry changed. */
export async function completeFacts(modelId: string): Promise<boolean> {
  const { getModelById, setModelGgufMetadata } = registry();
  const model = await getModelById(modelId);
  if (model?.backend !== "bigmoe") return false;
  const shape = await savedDenseShape(modelId);
  if (model.ggufFileType != null && (!shape || (shape.architecture && shape.fileType != null && shape.sizes !== undefined))) return false;
  const read = await readExpertsOfFile(model.filePath, false);
  if (!read.ok) return false;
  const { facts } = read;
  if (shape && facts.layers === shape.layers) {
    await saveDenseShape(modelId, denseShape(facts, shape.sizeBytes, await sizesOf(modelParts(model.filePath), shape.layers)));
  }
  if (model.ggufFileType != null || facts.fileType === null) return false;
  await setModelGgufMetadata(modelId, facts.fileType, ggufFileTypeLabel(facts.fileType) ?? model.quant);
  return true;
}

export function registrationPorts(): RegistrationPorts {
  const { MODELS_DIR } = require("../models/download-manager") as typeof import("../models/download-manager");
  return {
    modelsDir: MODELS_DIR,
    readExperts: readExpertsOfFile,
    layerSizes: sizesOf,
    fileSize: async (path) => {
      const info = await FileSystem.getInfoAsync(path);
      return info.exists && !info.isDirectory ? (info.size ?? 0) : null;
    },
    denseAllowed: denseModelsAllowed,
  };
}

const registry = () => require("../models/model-registry") as typeof import("../models/model-registry");

export async function previewRegistration(modelId: string): Promise<RegistrationVerdict> {
  const installed = await registry().listInstalled();
  return planRegistration(installed.find((m) => m.id === modelId), installed, registrationPorts());
}
