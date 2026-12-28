// Which graphics chip the Vulkan engine finds. The engine is asked in a short run of its own, so the
// answer is what it can use and not a guess from the phone's name.

import type { GpuState } from "../compute/modes";
import type { VulkanNative } from "../native/vulkan";
import { t } from "../strings";

const LISTED = /^\s*(Vulkan\d+): (.+?) \(\d+ MiB, \d+ MiB free\)\s*$/;

export const isVulkanDevice = (device: string | null): device is string => !!device && /^Vulkan\d+$/.test(device);

/** Null in an app without the engine. */
export async function vulkanState(native: VulkanNative | null): Promise<GpuState | null> {
  if (!native) return null;
  const { engineFile, cpuSupported, lines } = await native.devices();
  if (!engineFile) return null;
  if (!cpuSupported) return { device: null, why: t("compute.no.vulkanCpu") };
  const found = lines.map((l) => LISTED.exec(l)).find((m) => m);
  return found ? { device: found[1], vulkan: found[2] } : { device: null, why: t("compute.no.vulkan") };
}
