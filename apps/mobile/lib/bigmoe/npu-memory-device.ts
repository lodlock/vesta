// The figures of ./npu-memory, read from the model file and the phone.

import type { InstalledModel } from "../models/types";
import type { BackendModelRef } from "../llm/backends/types";
import { modelParts } from "./parts";
import type { DenseShape } from "./compute";
import type { NpuMemory } from "./npu-memory";

type Row = Pick<InstalledModel, "id" | "filePath">;

export async function phoneMemory(): Promise<number | null> {
  const { getDeviceInfo } = require("../native/system-actions") as typeof import("../native/system-actions");
  const info = await getDeviceInfo();
  return info?.totalMemMb ? info.totalMemMb * 1024 * 1024 : null;
}

/** Null when the file or the phone cannot be read. A load works it out again and is the last word. */
export async function npuMemoryOf(model: Row, dense: Pick<DenseShape, "layers" | "sizes"> | null): Promise<NpuMemory | null> {
  try {
    const { fileBytes, freeMemory } = require("../context/device") as typeof import("../context/device");
    const { chatBytes, loadContextChoice } = require("../context/store") as typeof import("../context/store");
    const { SMALLEST_CONTEXT } = require("../context/size") as typeof import("../context/size");
    const tokens = (await loadContextChoice(model.id)) ?? SMALLEST_CONTEXT;
    const [modelBytes, contextBytes, totalBytes, freeBytes] = await Promise.all([
      fileBytes(modelParts(model.filePath)), chatBytes(model as BackendModelRef, tokens), phoneMemory(), freeMemory()]);
    return modelBytes ? { modelBytes, layers: dense?.layers ?? null, sizes: dense?.sizes, contextBytes, totalBytes, freeBytes } : null;
  } catch (err) {
    console.warn("[bigmoe] memory of a model not worked out:", err);
    return null;
  }
}
