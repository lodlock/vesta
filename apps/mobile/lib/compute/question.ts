// The question after a GPU mode did not start. LODNARB never takes another mode by itself.

import { Alert } from "react-native";
import { t } from "../strings";
import { modeLabel, type ComputeMode } from "./modes";

export interface ComputeQuestion {
  modelName: string;
  mode: ComputeMode;
  reason: string;
  /** Uses the mode although its results differed from the CPU's. */
  anyway?: () => Promise<void>;
  /** What can be used instead; two buttons fit beside "Not now". */
  others: readonly ComputeMode[];
  /** Saves the mode for this model and loads it. */
  use: (mode: ComputeMode) => Promise<void>;
}

let open = false;

export function askForOtherMode(question: ComputeQuestion): void {
  if (open) return;
  open = true;
  const close = () => { open = false; };
  const title = t("compute.ask.title", { mode: modeLabel(question.mode) });
  Alert.alert(title, t("compute.ask.body", { model: question.modelName, reason: question.reason }), [
    { text: t("compute.ask.leave"), style: "cancel", onPress: close },
    ...(question.anyway ? [{
      text: t("risk.anyway"),
      onPress: () => {
        close();
        question.anyway!().catch((err) => Alert.alert(title, err instanceof Error ? err.message : String(err)));
      },
    }] : []),
    ...question.others.slice(0, question.anyway ? 1 : 2).map((mode) => ({
      text: modeLabel(mode),
      onPress: () => {
        close();
        question.use(mode).catch((err) => Alert.alert(title, err instanceof Error ? err.message : String(err)));
      },
    })),
  ], { cancelable: true, onDismiss: close });
}
