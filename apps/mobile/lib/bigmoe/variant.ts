// The app variant in which the BigMoE engine is the only way to the NPU, because GenieX is not in
// it (the public app). There it takes over what GenieX did.

import { isBigMoeBuild } from "../native/bigmoe";
import { isNpuBuild } from "../native/npu";

export const replacesGenieX = (): boolean => isBigMoeBuild() && !isNpuBuild();
