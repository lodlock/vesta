// How fast one way of running a model was on this phone, in words.

import { t } from "../strings";
import { computeLabel, type BigMoeCompute } from "./compute";
import type { Speed } from "./fits";

/** What this way did on this phone, or that nobody has seen it yet. */
export function speedLine(compute: BigMoeCompute, speed: Speed | undefined): string {
  const mode = computeLabel(compute);
  if (!speed) return t("bigmoe.speed.none", { mode });
  return [
    `${mode}:`,
    [speed.loadMs && t("bigmoe.speed.load", { seconds: Math.round(speed.loadMs / 1000) }),
      speed.read && t("bigmoe.speed.read", { speed: speed.read.toFixed(speed.read < 10 ? 1 : 0) }),
      speed.write && t("bigmoe.speed.write", { speed: speed.write.toFixed(1) }),
      speed.contextSize && t("bigmoe.speed.context", { tokens: speed.contextSize })].filter(Boolean).join(", ") + ".",
    t("bigmoe.speed.here", { date: new Date(speed.at).toLocaleDateString("en-GB") }),
  ].join(" ");
}
