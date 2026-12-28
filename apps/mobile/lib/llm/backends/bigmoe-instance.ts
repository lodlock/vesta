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
  // Every load asks this first, so the user's own thread and cache numbers are known by then.
  savedCompute: async (id, probe) => {
    await (require("../../limits") as typeof import("../../limits")).loadLimits();
    return (require("../../bigmoe/settings") as typeof import("../../bigmoe/settings")).currentCompute(id, probe);
  },
  npuCheck: {
    load: (id, compute) => (require("../../bigmoe/settings") as typeof import("../../bigmoe/settings")).npuCheckForLoad(id, compute),
    save: (id, compute, result) => (require("../../bigmoe/settings") as typeof import("../../bigmoe/settings")).saveNpuCheck(id, compute, result),
  },
  savedShape: (id) => (require("../../bigmoe/settings") as typeof import("../../bigmoe/settings")).loadDenseShape(id),
  npuWaitSeconds: () => (require("../../bigmoe/settings") as typeof import("../../bigmoe/settings")).loadNpuWaitSeconds(),
  offers: (probe) => (require("../../bigmoe/compute") as typeof import("../../bigmoe/compute")).computeOffers(probe),
  ask: (question) => {
    // In a turn the list of fallbacks goes on, or the turn says what failed.
    const { turnIsRunning } = require("../engine-owner") as typeof import("../engine-owner");
    if (question.loadFailed && turnIsRunning()) return;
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
  sayCareful: (model, why) => {
    const { Alert } = require("react-native") as typeof import("react-native");
    const { t } = require("../../strings") as typeof import("../../strings");
    Alert.alert(t("bigmoe.tuning.saidTitle"), t(`bigmoe.tuning.said.${why}`, { model }));
  },
  freeBytes: () => (require("../../context/device") as typeof import("../../context/device")).freeMemory(),
  modelBytes: (files) => (require("../../context/device") as typeof import("../../context/device")).fileBytes(files),
  prepareContext: (model) => (require("../../context/store") as typeof import("../../context/store")).prepareContext(model),
  contextSize: (model, free, size) => (require("../../context/store") as typeof import("../../context/store"))
    .contextForLoad(model, { free: async () => free, modelBytes: async () => size }),
  contextExtra: (model, tokens) => (require("../../context/store") as typeof import("../../context/store")).contextExtra(model, tokens),
  totalBytes: () => (require("../../bigmoe/npu-memory-device") as typeof import("../../bigmoe/npu-memory-device")).phoneMemory(),
  chatBytes: (model, tokens) => (require("../../context/store") as typeof import("../../context/store")).chatBytes(model, tokens),
  marked: (model, compute, load) => {
    const { bigMoeMode } = require("../../compute/modes") as typeof import("../../compute/modes");
    return (require("../load-mark") as typeof import("../load-mark")).markedLoad(model, compute, bigMoeMode(compute), load);
  },
  askOther: ({ modelId, modelName, compute, reason }) => {
    const { turnIsRunning } = require("../engine-owner") as typeof import("../engine-owner");
    if (turnIsRunning()) return;
    const { offerOtherMode } = require("../../compute/other-mode") as typeof import("../../compute/other-mode");
    const { bigMoeMode, modeLabel } = require("../../compute/modes") as typeof import("../../compute/modes");
    const { t } = require("../../strings") as typeof import("../../strings");
    const mode = bigMoeMode(compute);
    void offerOtherMode({ modelId, modelName, backend: "bigmoe", setup: compute, mode,
      title: t("compute.ask.title", { mode: modeLabel(mode) }), body: t("load.other.body", { model: modelName, reason }) });
  },
  askMemory: (question) => {
    const { askAboutMemory } = require("../../bigmoe/memory-question") as typeof import("../../bigmoe/memory-question");
    askAboutMemory({
      ...question,
      loadAnyway: async () => {
        bigMoeBackend.loadDespiteMemory(question.modelId, question.compute);
        const { currentCompute } = require("../../bigmoe/settings") as typeof import("../../bigmoe/settings");
        const own = (await currentCompute(question.modelId, await bigMoeBackend.probe())).compute ?? "npu_reads";
        if (own !== question.compute) {
          // The mode of a chat: the chat loads it, and the model's own choice stays.
          const { useChatStore } = require("../../store/chat-store") as typeof import("../../store/chat-store");
          await useChatStore.getState().ensureModelLoaded();
          return;
        }
        const { useModelStore } = require("../../store/model-store") as typeof import("../../store/model-store");
        await useModelStore.getState().activate(question.modelId);
      },
    });
  },
});
