// Bridge to LodnarbVulkanModule.kt: the process of llama.cpp's server with Vulkan. Present only in a
// build made with LODNARB_ENABLE_VULKAN (plugins/with-vulkan-engine.js).

import { NativeModules, Platform } from "react-native";

export interface VulkanStartOptions {
  /** A plain path inside LODNARB's model folder. */
  modelPath: string;
  /** As the engine lists it: "Vulkan0". */
  device: string;
  contextSize: number;
  gpuLayers: number;
  threads: number;
  chatTemplate?: string;
}

export interface VulkanStatus {
  running: boolean;
  /** Null while the engine reads the model. */
  port: number | null;
  exit: { code: number; signal: number | null; requested: boolean } | null;
  /** The last output of the engine. */
  log: string[];
  /** The lines that say where memory was taken. */
  buffers: string[];
}

export interface VulkanNative {
  devices(): Promise<{ engineFile: boolean; cpuSupported: boolean; lines: string[] }>;
  /** Resolves when the process runs. It names its port when it has read the model. */
  start(options: VulkanStartOptions): Promise<{ key: string }>;
  stop(): Promise<{ gone: boolean; forced: boolean }>;
  status(): Promise<VulkanStatus>;
  setBusy(busy: boolean): Promise<void>;
  /** A pause that also ends while the app is in the background; JavaScript timers do not. */
  delay(ms: number): Promise<void>;
}

/** Null in a build without the engine. */
export function vulkanNative(): VulkanNative | null {
  if (Platform.OS !== "android") return null;
  return (NativeModules.LodnarbVulkan as VulkanNative | undefined) ?? null;
}
