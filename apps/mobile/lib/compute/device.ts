// What this phone and a model file offer, read from the phone.

import { LODNARB_APP_VERSION } from "../build/app-version";
import type { FileFacts, GpuState } from "./modes";
import type { CheckScope } from "./check";
import { vulkanState } from "../vulkan/device";
import { whyNoGpu } from "./hardware";

let gpu: Promise<GpuState> | null = null;

/**
 * llama.rn lists the GPU only when its own code can use it. Where it does not, the Vulkan engine is
 * asked, if this app has it. Asked once: it cannot change.
 */
export function gpuState(): Promise<GpuState> {
  gpu ??= (async (): Promise<GpuState> => {
    const { getBackendDevicesInfo } = require("llama.rn") as typeof import("llama.rn");
    const found = (await getBackendDevicesInfo()).find((d) => d.backend === "OpenCL" && (d.type === "gpu" || d.type === "igpu"));
    if (found) return { device: found.deviceName };
    const { vulkanNative } = require("../native/vulkan") as typeof import("../native/vulkan");
    const vulkan = await vulkanState(vulkanNative());
    if (vulkan) return vulkan;
    const { getComputeHardware, getDeviceInfo } = require("../native/system-actions") as typeof import("../native/system-actions");
    const [hardware, info] = await Promise.all([getComputeHardware(), getDeviceInfo()]);
    return { device: null, why: whyNoGpu(hardware, info?.soc ?? null) };
  })().catch((err) => {
    gpu = null;
    console.warn("[compute] graphics devices not read:", err);
    return { device: null };
  });
  return gpu;
}

export function resetGpuStateForTest(): void {
  gpu = null;
}

/** Null when the header could not be read. */
export async function fileFacts(path: string): Promise<FileFacts | null> {
  const { readExpertsOfFile } = require("../bigmoe/experts") as typeof import("../bigmoe/experts");
  const read = await readExpertsOfFile(path, false);
  return read.ok ? { layers: read.facts.layers, fileType: read.facts.fileType, expert: read.facts.expertCount > 1 } : null;
}

export async function checkScope(filePath: string | null): Promise<CheckScope> {
  const { getDeviceInfo } = require("../native/system-actions") as typeof import("../native/system-actions");
  const { BuildInfo } = require("llama.rn") as typeof import("llama.rn");
  const { getInfoAsync } = require("expo-file-system/legacy") as typeof import("expo-file-system/legacy");
  const [info, file] = await Promise.all([getDeviceInfo(), filePath === null ? null : getInfoAsync(filePath)]);
  return { phone: info?.soc ?? info?.model ?? null, system: info?.systemBuild ?? null, app: `${LODNARB_APP_VERSION}/${BuildInfo.number}`,
    file: file ? `${filePath!.split("/").pop()}/${file.exists ? file.size : 0}` : "" };
}
