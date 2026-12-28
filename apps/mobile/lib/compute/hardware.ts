// Why llama.rn 0.11.4 has no graphics part on a phone. It loads its library with OpenCL only for a
// CPU with the dotprod and i8mm instructions in a Snapdragon it knows (RNLlama.java); on every other
// phone it loads a library for the CPU, which finds no GPU.

import type { NativeComputeHardware } from "../native/system-actions";
import { t } from "../strings";

export function whyNoGpu(hardware: NativeComputeHardware | null, soc: string | null): string {
  if (hardware?.gpu && !/adreno/i.test(hardware.gpu)) return t("compute.no.gpuMaker", { gpu: hardware.gpu });
  if (hardware?.i8mm === false || hardware?.dotprod === false) return t("compute.no.gpuCpu");
  if (soc && !/^SM8\d{3}/i.test(soc)) return t("compute.no.gpuChip", { chip: soc });
  // Everything known fits, so the library with OpenCL was loaded and found nothing it can use.
  if (hardware?.gpu && hardware.i8mm && soc) return t("compute.no.gpuDriver", { gpu: hardware.gpu });
  return t("compute.no.gpu");
}
