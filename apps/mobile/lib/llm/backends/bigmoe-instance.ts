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
  // The only other model this process can hold. Speech belongs to Android, and nothing prepares the
  // router's own process in ordinary use.
  releaseOthers: () => (require("../embed-engine") as typeof import("../embed-engine")).unloadEmbeddingModel(),
  freeBytes: async () => {
    const { getDeviceInfo } = require("../../native/system-actions") as typeof import("../../native/system-actions");
    const info = await getDeviceInfo();
    return info ? info.availMemMb * 1024 * 1024 : null;
  },
  modelBytes: async (files) => {
    const { getInfoAsync } = require("expo-file-system/legacy") as typeof import("expo-file-system/legacy");
    let total = 0;
    for (const file of files) {
      const info = await getInfoAsync(file);
      if (!info.exists) return null;
      total += info.size;
    }
    return total;
  },
  sayCareful: (model, why) => {
    const { Alert } = require("react-native") as typeof import("react-native");
    const { t } = require("../../strings") as typeof import("../../strings");
    Alert.alert(t("bigmoe.tuning.saidTitle"), t(`bigmoe.tuning.said.${why}`, { model }));
  },
  askMemory: (question) => {
    const { askAboutMemory } = require("../../bigmoe/memory-question") as typeof import("../../bigmoe/memory-question");
    askAboutMemory({
      ...question,
      loadAnyway: async () => {
        const { useModelStore } = require("../../store/model-store") as typeof import("../../store/model-store");
        bigMoeBackend.loadDespiteMemory(question.modelId);
        await useModelStore.getState().activate(question.modelId);
      },
    });
  },
});
