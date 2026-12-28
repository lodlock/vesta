// The question after the NPU did not do its part. LODNARB never goes on with the CPU by itself:
// it says what happened, and "CPU only" is the user's own choice.

import { Alert } from "react-native";
import { t } from "../strings";
import { saveCompute } from "./settings";

export interface NpuQuestion {
  modelId: string;
  modelName: string;
  /** True: the model did not load. False: it did, but the CPU read a prompt. */
  loadFailed: boolean;
  /** Loads the model again with the new choice. */
  reload: () => Promise<void>;
}

let open = false;

export function askAboutNpu(question: NpuQuestion): void {
  // One question at a time: a chat could otherwise ask again after every message.
  if (open) return;
  open = true;
  const close = () => { open = false; };
  Alert.alert(
    t("bigmoe.ask.title"),
    t(question.loadFailed ? "bigmoe.ask.loadFailed" : "bigmoe.ask.promptMissed", { model: question.modelName }),
    [
      { text: t("bigmoe.ask.leave"), style: "cancel", onPress: close },
      {
        text: t("bigmoe.ask.cpuOnly"),
        onPress: () => {
          close();
          saveCompute(question.modelId, "cpu_only")
            .then(() => question.reload())
            .catch((err) => Alert.alert(t("bigmoe.ask.title"), err instanceof Error ? err.message : String(err)));
        },
      },
    ],
    { cancelable: true, onDismiss: close },
  );
}
