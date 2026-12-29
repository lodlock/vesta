// For the tests of this phone: no model is loaded, and no question can start one meanwhile.

import { acquireEngine, currentEngineOwner, releaseEngine } from "../llm/engine-owner";
import { t } from "../strings";

const chat = () => (require("../store/chat-store") as typeof import("../store/chat-store")).useChatStore;

/** Whether a model would have to be closed first. The user is asked about that before. */
export const modelInMemory = (): boolean => (require("../llm/llm-engine") as typeof import("../llm/llm-engine")).isLoaded();

/** Closes the loaded model, runs `work`, and leaves the model to the next message. Rejects while something else runs. */
export async function withPhoneToItself<T>(work: () => Promise<T>): Promise<T> {
  const { activationInFlight, useModelStore } = require("../store/model-store") as typeof import("../store/model-store");
  if (currentEngineOwner() || activationInFlight() || chat().getState().modelLoading) throw new Error(t("phoneTest.busy"));
  if (modelInMemory()) {
    if (!(await useModelStore.getState().rest("memory"))) throw new Error(useModelStore.getState().error ?? t("phoneTest.busy"));
  } else if (useModelStore.getState().installed.some((m) => m.isActive)) {
    // Otherwise opening the chat would load the selected model in the middle of the test.
    chat().setState({ modelResting: "memory" });
  }
  const taken = acquireEngine({ surface: "system", state: "loading" });
  if (!taken.acquired) throw new Error(taken.reason);
  try {
    await (require("../llm/embed-engine") as typeof import("../llm/embed-engine")).unloadEmbeddingModel().catch(() => undefined);
    return await work();
  } finally {
    releaseEngine(taken.claim);
  }
}
