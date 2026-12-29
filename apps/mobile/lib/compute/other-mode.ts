// The question after a mode could not be used, or may have stopped the phone: another mode, the same
// one again, or nothing. LODNARB never changes the mode by itself.

import { Alert } from "react-native";
import type { ModelBackendId } from "../models/types";
import { t } from "../strings";
import { modeLabel, type ComputeMode } from "./modes";

export interface OtherModeQuestion {
  modelId: string;
  modelName: string;
  backend: ModelBackendId;
  setup: string;
  mode: ComputeMode;
  title: string;
  body: string;
  /** Before the same mode is loaded again. Without it, that is not offered. */
  again?: () => Promise<void>;
}

/** The next careful one: what puts less on the NPU or the GPU. */
function next(backend: ModelBackendId, mode: ComputeMode): ComputeMode | null {
  if (backend === "bigmoe") return mode === "npu" ? "npu_cpu" : mode === "npu_cpu" ? "cpu" : null;
  return backend === "llama_cpp" && mode !== "cpu" ? "cpu" : null;
}

/** Whether it is the model's own mode. If not, a chat or the list of fallbacks named it. */
async function isOwn(q: OtherModeQuestion): Promise<boolean> {
  const { getModelById } = require("../models/model-registry") as typeof import("../models/model-registry");
  const model = await getModelById(q.modelId);
  if (!model || model.backend !== q.backend) return false;
  if (q.backend === "bigmoe") {
    const { currentCompute } = require("../bigmoe/settings") as typeof import("../bigmoe/settings");
    const { bigMoeNative } = require("../native/bigmoe") as typeof import("../native/bigmoe");
    return (await currentCompute(q.modelId, (await bigMoeNative()?.probe().catch(() => null)) ?? null)).compute === q.setup;
  }
  if (q.backend !== "llama_cpp") return true;
  const { currentLlamaCompute } = require("./current") as typeof import("./current");
  return (await currentLlamaCompute(model)) === q.setup;
}

async function use(q: OtherModeQuestion, mode: ComputeMode): Promise<void> {
  if (q.backend === "bigmoe") {
    const { loadDenseShape, saveCompute, sharedOf } = require("../bigmoe/settings") as typeof import("../bigmoe/settings");
    await saveCompute(q.modelId, mode === "cpu" ? "cpu_only" : await sharedOf(q.modelId, await loadDenseShape(q.modelId)));
  } else {
    const { saveLlamaCompute } = require("./store") as typeof import("./store");
    await saveLlamaCompute(q.modelId, "cpu");
  }
}

let open = false;

export async function offerOtherMode(q: OtherModeQuestion): Promise<void> {
  if (open) return;
  open = true;
  const own = await isOwn(q).catch(() => false);
  const other = own ? next(q.backend, q.mode) : null;
  const close = () => {
    open = false;
    (require("../llm/load-mark") as typeof import("../llm/load-mark")).noteStopAnswered();
  };
  const run = (before: () => Promise<void>) => () => {
    close();
    before().then(async () => {
      if (own) {
        const { useModelStore } = require("../store/model-store") as typeof import("../store/model-store");
        await useModelStore.getState().activate(q.modelId);
      } else {
        const { useChatStore } = require("../store/chat-store") as typeof import("../store/chat-store");
        await useChatStore.getState().ensureModelLoaded();
      }
    }).catch((err) => Alert.alert(q.title, err instanceof Error ? err.message : String(err)));
  };
  Alert.alert(q.title, own ? q.body : `${q.body}\n\n${t("load.other.elsewhere")}`, [
    { text: t("compute.ask.leave"), style: "cancel", onPress: close },
    ...(q.again ? [{ text: t("load.other.again"), onPress: run(q.again) }] : []),
    ...(other ? [{ text: modeLabel(other), onPress: run(() => use(q, other)) }] : []),
  ], { cancelable: true, onDismiss: close });
}
