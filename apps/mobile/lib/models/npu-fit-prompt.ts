// Asks before a GGUF that may not fit is put on the NPU. Never a block: "Use anyway" is always
// there, and "don't show again" is remembered per model.

import { Alert } from "react-native";

import { loadContextChoice } from "../context/store";
import { getConfig, setConfig } from "../storage/database";
import { t } from "../strings";
import { readGgufFileShape, type GgufShape } from "./gguf-header";
import { loadGenieXComputeUnit, chosenGenieXUnit } from "./geniex-compute";
import { isGenieXPathRegistration } from "./geniex-gguf-lane";
import { getModelById } from "./model-registry";
import { estimateNpuFit, NPU_WINDOW_MIB, usesNpu, type NpuFit } from "./npu-fit";
import type { InstalledModel } from "./types";

type Row = Pick<
  InstalledModel,
  "id" | "displayName" | "filePath" | "sizeBytes" | "contextSize" | "backend" | "artifact"
>;

/** "Use anyway" counts until the app restarts, so choosing and then activating asks once. */
const accepted = new Set<string>();

/** For tests. */
export function resetAcceptedNpuUse(): void {
  accepted.clear();
}

const dismissedKey = (modelId: string) => `npu_fit_dismissed.${modelId}`;
const gb = (mib: number) => (mib / 1024).toFixed(1);

export function npuFitMessage(model: Row, fit: NpuFit): { title: string; body: string } | null {
  switch (fit.kind) {
    case "fits":
      return null;
    case "too-large":
      return {
        title: t("npuFit.title"),
        body: t("npuFit.tooLarge", {
          model: model.displayName,
          needed: gb(fit.neededMib),
          window: gb(NPU_WINDOW_MIB),
        }),
      };
    case "moe":
      return {
        title: t("npuFit.unknownTitle"),
        body: t("npuFit.moe", { model: model.displayName, size: gb(fit.weightsMib) }),
      };
    case "unknown":
      return { title: t("npuFit.unknownTitle"), body: t("npuFit.unknown", { model: model.displayName }) };
  }
}

/**
 * True when the NPU may be used: it fits, it was dismissed for this model, or the user said so.
 *
 * Only GGUFs on the GenieX llama.cpp lane are asked about. A Qualcomm bundle was compiled for
 * the NPU in parts, so this estimate does not describe it.
 */
export async function confirmNpuUse(
  model: Row,
  unit: string | null | undefined,
  readShape: (path: string) => Promise<GgufShape | null> = readGgufFileShape,
): Promise<boolean> {
  if (!usesNpu(unit) || model.backend !== "geniex_llama_cpp" || model.artifact !== "gguf") return true;
  if (accepted.has(model.id)) return true;
  if ((await getConfig(dismissedKey(model.id)).catch(() => null)) === "1") return true;
  const shape = await readShape(model.filePath);
  const contextSize = (await loadContextChoice(model.id).catch(() => null)) ?? model.contextSize;
  const message = npuFitMessage(
    model,
    estimateNpuFit({ sizeBytes: model.sizeBytes, contextSize, shape }),
  );
  if (!message) return true;
  return new Promise((resolve) => {
    Alert.alert(
      message.title,
      message.body,
      [
        { text: t("npuFit.cancel"), style: "cancel", onPress: () => resolve(false) },
        {
          text: t("npuFit.dontShowAgain"),
          onPress: () => {
            // A choice that could not be saved is asked again next time; it still counts now.
            setConfig(dismissedKey(model.id), "1").catch(() => {});
            accepted.add(model.id);
            resolve(true);
          },
        },
        {
          text: t("npuFit.useAnyway"),
          onPress: () => {
            accepted.add(model.id);
            resolve(true);
          },
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

/** The same question for a chosen target, which names its model by id. */
export async function confirmNpuTarget(modelId: string, unit: string | null | undefined): Promise<boolean> {
  if (!usesNpu(unit)) return true;
  const model = await getModelById(modelId).catch(() => null);
  // A row that is gone or unreadable is the caller's own check to report.
  return model ? confirmNpuUse(model, unit) : true;
}

/** Before a model is made the selected one: asks when its saved compute mode is the NPU. */
export async function confirmNpuActivation(modelId: string): Promise<boolean> {
  try {
    const model = await getModelById(modelId);
    if (!model || model.backend !== "geniex_llama_cpp" || model.artifact !== "gguf") return true;
    const unit =
      (await chosenGenieXUnit({ ...model, id: modelId })) ??
      (isGenieXPathRegistration(model) ? null : await loadGenieXComputeUnit());
    return await confirmNpuUse(model, unit);
  } catch {
    return true;
  }
}
