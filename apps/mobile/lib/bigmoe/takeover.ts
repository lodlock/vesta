// Taking a GGUF that ran through GenieX over to the BigMoE engine, in the app without GenieX.
//
// The entry itself changes hands: same id, same file, no copy and no download. The engine reads
// only LODNARB's own model folder, so a file that GenieX's manager keeps is moved there. That is a
// rename on the same storage. Afterwards deleting the entry deletes the file, as for any download.
//
// The app can be killed between the rename and the change of the entry. So the rename is written
// down first, and `recoverTakeover` finishes it when the entry is shown again.

import * as FileSystem from "expo-file-system/legacy";
import { deleteGenieXFiles, genieXFolder } from "../models/geniex-files";
import { ggufFileTypeLabel } from "../models/geniex-gguf-lane";
import type { InstalledModel } from "../models/types";
import { getConfig, setConfig } from "../storage/database";
import { t } from "../strings";
import type { BigMoeCompute } from "./compute";
import { existingFor, inspectModel, isTakeoverRow, registrationPorts, type RegistrationPlan, type RegistrationPorts } from "./registration";
import { partName } from "./parts";
import { saveCompute, saveDenseShape } from "./settings";
import { replacesGenieX } from "./variant";

export interface TakeoverPlan extends RegistrationPlan {
  /** Where the file goes, or null when it already lies in the right folder. */
  moveTo: string | null;
}
export type TakeoverVerdict = TakeoverPlan | { ok: false; reason: string };

export interface TakeoverPorts extends RegistrationPorts {
  docs: string;
}

export async function planTakeover(
  model: InstalledModel | undefined, installed: readonly InstalledModel[], ports: TakeoverPorts,
): Promise<TakeoverVerdict> {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!model) return no(t("bigmoe.refuse.gone"));
  if (!isTakeoverRow(model)) return no(t("bigmoe.refuse.kind", { model: model.displayName }));
  if (model.state !== "ready") return no(t("bigmoe.refuse.notReady", { model: model.displayName }));
  const existing = existingFor(model, installed);
  if (existing) return no(t("bigmoe.register.already", { model: existing.displayName }));
  if ((partName(model.filePath)?.count ?? 1) > 1) return no(t("bigmoe.takeover.parts", { model: model.displayName }));

  const managed = !!model.runtimeModelName;
  const direct = model.filePath.startsWith(ports.modelsDir) && !model.filePath.slice(ports.modelsDir.length).includes("/");
  if (managed ? !genieXFolder(model, ports.docs) : !direct) return no(t("bigmoe.takeover.place", { model: model.displayName }));
  if (managed && installed.some((m) => m.id !== model.id && m.filePath === model.filePath)) {
    return no(t("bigmoe.takeover.shared", { model: model.displayName }));
  }

  const size = await ports.fileSize(model.filePath);
  if (!size) return no(t("bigmoe.takeover.missing", { model: model.displayName }));
  if (model.sizeBytes > 0 && size !== model.sizeBytes) return no(t("bigmoe.takeover.incomplete", { model: model.displayName }));
  // Ordinary models are what GenieX ran, so the switch for them is not asked.
  const plan = await inspectModel(model, { ...ports, denseAllowed: async () => true });
  if (!plan.ok) return plan;
  return { ...plan, moveTo: managed ? await freeName(model.filePath, installed, ports) : null };
}

/** A name in the model folder that neither a file nor an entry has. */
async function freeName(from: string, installed: readonly InstalledModel[], ports: TakeoverPorts): Promise<string> {
  const stem = from.slice(from.lastIndexOf("/") + 1).replace(/\.gguf$/i, "").replace(/^\.+/, "") || "model";
  for (let n = 1; ; n++) {
    const path = `${ports.modelsDir}${stem}${n === 1 ? "" : `-${n}`}.gguf`;
    if (!installed.some((m) => m.filePath === path) && (await ports.fileSize(path)) === null) return path;
  }
}

const devicePorts = (): TakeoverPorts => ({ ...registrationPorts(), docs: FileSystem.documentDirectory ?? "" });
const registry = () => require("../models/model-registry") as typeof import("../models/model-registry");

export async function previewTakeover(modelId: string): Promise<TakeoverVerdict> {
  if (!replacesGenieX()) return { ok: false, reason: t("bigmoe.offer.noEngine") };
  const installed = await registry().listInstalled();
  return planTakeover(installed.find((m) => m.id === modelId), installed, devicePorts());
}

/** Everything that is needed to finish after the rename. */
interface Journal {
  from: string;
  to: string;
  size: number;
  compute: BigMoeCompute | null;
  plan: Pick<TakeoverPlan, "facts" | "dense">;
}
const journalKey = (id: string) => `bigmoe_takeover:${id}`;
const running = new Set<string>();

export async function takeOver(modelId: string, compute: BigMoeCompute | null): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (running.has(modelId)) return { ok: false, reason: t("bigmoe.takeover.running") };
  running.add(modelId);
  try {
    // Decided anew: files may have changed while the question was open.
    const plan = await previewTakeover(modelId);
    if (!plan.ok) return plan;
    const model = (await registry().getModelById(modelId))!;
    const to = plan.moveTo;
    if (!to) {
      await changeHands(model, model.filePath, plan, compute);
      return { ok: true };
    }
    const { ensureModelsDir } = require("../models/download-manager") as typeof import("../models/download-manager");
    await ensureModelsDir();
    const journal: Journal = {
      from: model.filePath, to, size: plan.totalBytes, compute, plan: { facts: plan.facts, dense: plan.dense },
    };
    await setConfig(journalKey(modelId), JSON.stringify(journal));
    await FileSystem.moveAsync({ from: model.filePath, to });
    try {
      await changeHands(model, to, plan, compute);
    } catch (err) {
      // The entry still names the old place. If this fails too, the note stays for the recovery.
      await FileSystem.moveAsync({ from: to, to: model.filePath });
      throw err;
    }
    await finish(model);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    running.delete(modelId);
  }
}

/** The entry last: until it is written, the model is what it was. Then chats and the list follow. */
async function changeHands(
  model: InstalledModel, filePath: string, plan: Pick<TakeoverPlan, "facts" | "dense">, compute: BigMoeCompute | null,
): Promise<void> {
  if (plan.dense) await saveDenseShape(model.id, plan.dense);
  await saveCompute(model.id, compute);
  const plainName = model.displayName.replace(/ \(GenieX\)$/, "");
  await registry().moveToBigMoe(model.id, {
    // An entry beside the original of the same file needs a name of its own.
    displayName: model.sharedArtifactOf ? t("bigmoe.register.name", { model: plainName }) : plainName,
    filePath,
    quant: ggufFileTypeLabel(plan.facts.fileType) ?? model.quant,
    fileType: plan.facts.fileType,
  });
  const { moveSavedTargets } = require("../models/saved-targets") as typeof import("../models/saved-targets");
  await moveSavedTargets();
}

/** What GenieX's manager kept beside the model. Small files: leaving them is not a failure. */
async function finish(before: InstalledModel): Promise<void> {
  try {
    await setConfig(journalKey(before.id), "");
    await deleteGenieXFiles(before, await registry().listInstalled());
  } catch (err) {
    console.warn("[bigmoe] files left after a takeover:", err);
  }
}

/** Finishes a takeover the app was killed in. True when the entry changed. */
export async function recoverTakeover(model: InstalledModel): Promise<boolean> {
  if (running.has(model.id)) return false;
  running.add(model.id);
  try {
    const raw = await getConfig(journalKey(model.id));
    if (!raw) return false;
    const journal = JSON.parse(raw) as Journal;
    const { fileSize } = devicePorts();
    const moved = journal.from === model.filePath && (await fileSize(journal.from)) === null &&
      (await fileSize(journal.to)) === journal.size;
    if (!moved) {
      await setConfig(journalKey(model.id), "");
      return false;
    }
    await changeHands(model, journal.to, journal.plan, journal.compute);
    await finish(model);
    return true;
  } finally {
    running.delete(model.id);
  }
}
