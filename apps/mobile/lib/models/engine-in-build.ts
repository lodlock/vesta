// Whether the engine an installed model needs is part of THIS app variant.
//
// The public variant carries no GenieX, and a build may lack the BigMoE engine. A model that
// needs one of them is intact: it is not faulty, and its saved state must not change, because the
// next build that has the engine runs it as before. So this is asked before any check that would
// read "nobody answers for this file" as "the file is gone".

import { isNpuBuild } from "../native/npu";
import { isBigMoeBuild } from "../native/bigmoe";
import { t } from "../strings";
import { canActivate, type ActivationCheck } from "./activation";
import { isNpuModel } from "./npu-compat";
import type { InstalledModel } from "./types";

type Row = Pick<InstalledModel, "artifact" | "backend">;

/** The missing engine's name, or null when this app has what the model needs. */
export function missingEngine(model: Row): "GenieX" | "NPU engine (Bestagon)" | null {
  if (model.backend === "bigmoe") return isBigMoeBuild() ? null : "NPU engine (Bestagon)";
  const genieX = model.backend === "qualcomm_npu" || model.backend === "geniex_llama_cpp" || isNpuModel(model);
  return genieX && !isNpuBuild() ? "GenieX" : null;
}

/** The sentence for a card or a refused tap, or null. */
export function missingEngineText(model: Row): string | null {
  const engine = missingEngine(model);
  return engine ? t("models.engineMissing.card", { engine }) : null;
}

/** The sentence for the chat when the selected model cannot run here, or null. */
export function missingEngineChatText(model: Row & Pick<InstalledModel, "displayName">): string | null {
  const engine = missingEngine(model);
  return engine ? t("models.engineMissing.chat", { engine, model: model.displayName }) : null;
}

/** `canActivate` plus "is its engine here", which comes first: it holds whatever the row's state is. */
export function canActivateHere(model: InstalledModel): ActivationCheck {
  const message = missingEngineText(model);
  return message ? { ok: false, reason: "engine-missing", message } : canActivate(model);
}
