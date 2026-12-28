// The one BigMoeBackend. A leaf module for the same reason as npu-instance.ts: the engine and the
// registry both need it. What it uses is loaded on first use, so a build without the engine pays
// nothing and importing this has no effect.

import { BigMoeBackend } from "./bigmoe-backend";
import { bigMoeNative } from "../../native/bigmoe";
import type { HttpFetch } from "../../openai-chat/client";

export const bigMoeBackend = new BigMoeBackend({
  native: bigMoeNative,
  fetch: ((url, init) => {
    // React Native's own `fetch` does not stream.
    const { fetch } = require("expo/fetch") as typeof import("expo/fetch");
    return fetch(url, init);
  }) as HttpFetch,
  savedCompute: (id) => (require("../../bigmoe/settings") as typeof import("../../bigmoe/settings")).loadCompute(id),
  savedShape: (id) => (require("../../bigmoe/settings") as typeof import("../../bigmoe/settings")).loadDenseShape(id),
  npuWaitSeconds: () => (require("../../bigmoe/settings") as typeof import("../../bigmoe/settings")).loadNpuWaitSeconds(),
  offers: (probe) => (require("../../bigmoe/compute") as typeof import("../../bigmoe/compute")).computeOffers(probe),
  ask: (question) => {
    const { askAboutNpu } = require("../../bigmoe/npu-question") as typeof import("../../bigmoe/npu-question");
    askAboutNpu({
      ...question,
      reload: async () => {
        const { useModelStore } = require("../../store/model-store") as typeof import("../../store/model-store");
        await useModelStore.getState().activate(question.modelId);
      },
    });
  },
});
