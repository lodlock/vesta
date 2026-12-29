// The question after the NPU did not do its part. LODNARB never goes on with the CPU by itself:
// it says what happened, and "CPU only" is the user's own choice.

import { Alert } from "react-native";
import { t } from "../strings";
import type { BigMoeCompute } from "./compute";
import { acceptNpuCheck, loadCompute, loadNpuCheck, saveCompute } from "./settings";

export interface NpuQuestion {
  modelId: string;
  modelName: string;
  /** True: the model did not load. False: it did, but the CPU read a prompt. */
  loadFailed: boolean;
  /** The mode that failed. */
  compute?: BigMoeCompute;
  /** Loads the model again with the new choice. */
  reload: () => Promise<void>;
}

let open = false;

export function askAboutNpu(question: NpuQuestion): void {
  // One question at a time: a chat could otherwise ask again after every message.
  if (open) return;
  open = true;
  const close = () => { open = false; };
  const run = (work: () => Promise<void>) => {
    close();
    work().then(() => question.reload())
      .catch((err) => Alert.alert(t("bigmoe.ask.title"), err instanceof Error ? err.message : String(err)));
  };
  const show = (failed: BigMoeCompute | null) => Alert.alert(
    t("bigmoe.ask.title"),
    t(question.loadFailed ? "bigmoe.ask.loadFailed" : "bigmoe.ask.promptMissed", { model: question.modelName }),
    [
      { text: t("bigmoe.ask.leave"), style: "cancel", onPress: close },
      ...(failed ? [{ text: t("risk.anyway"), onPress: () => run(() => acceptNpuCheck(question.modelId, failed)) }] : []),
      { text: t("bigmoe.ask.cpuOnly"), onPress: () => run(() => saveCompute(question.modelId, "cpu_only")) },
    ],
    { cancelable: true, onDismiss: close },
  );
  // Only a mode whose results differed can be used all the same. One that did not start cannot.
  if (!question.loadFailed) show(null);
  else failedCheck(question).catch(() => null).then(show);
}

async function failedCheck({ modelId, compute: failed }: NpuQuestion): Promise<BigMoeCompute | null> {
  const compute = failed ?? (await loadCompute(modelId)) ?? "npu_only";
  return (await loadNpuCheck(modelId, compute))?.verdict === "failed" ? compute : null;
}
