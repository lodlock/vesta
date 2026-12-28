// The question when little memory is free. The engine would start with a small cache and write
// slowly until the next load, so LODNARB names the figure and leaves the decision to the user.

import { Alert } from "react-native";
import { t } from "../strings";
import { placesLayers, type BigMoeCompute } from "./compute";

export interface MemoryQuestion {
  modelId: string;
  modelName: string;
  freeBytes: number;
  wantedBytes: number;
  /** The mode that is asked about. */
  compute: BigMoeCompute;
  /** Loads the model with the memory there is. */
  loadAnyway: () => Promise<void>;
}

/** Rounded down, so that "too little" never reads as the same figure as "wanted". */
export const gigabytes = (bytes: number) => (Math.floor(bytes / 1e8) / 10).toFixed(1);

let open = false;

export function askAboutMemory(question: MemoryQuestion): void {
  if (open) return;
  open = true;
  const close = () => { open = false; };
  const title = t("bigmoe.memory.title");
  Alert.alert(
    title,
    t(placesLayers(question.compute) ? "bigmoe.memory.bodyNpu" : "bigmoe.memory.body", {
      model: question.modelName, free: gigabytes(question.freeBytes), wanted: gigabytes(question.wantedBytes),
    }),
    [
      { text: t("bigmoe.memory.leave"), style: "cancel", onPress: close },
      {
        text: t("bigmoe.memory.continue"),
        onPress: () => {
          close();
          question.loadAnyway().catch((err) => Alert.alert(title, err instanceof Error ? err.message : String(err)));
        },
      },
    ],
    { cancelable: true, onDismiss: close },
  );
}
