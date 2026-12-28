// A new expert model goes to the BigMoE engine by itself where the phone's NPU can run it. "CPU
// only" stays the user's own choice, as on the card.

import { bigMoeNative, isBigMoeBuild } from "../native/bigmoe";
import type { InstalledModel } from "../models/types";
import { computeOffers, defaultCompute } from "./compute";
import { previewRegistration, registerModel } from "./registration";

/** The id of the new BigMoE entry, or null when this model does not go there. */
export async function registerNewExpert(model: InstalledModel): Promise<string | null> {
  if (!isBigMoeBuild() || model.backend !== "llama_cpp" || model.artifact !== "gguf") return null;
  try {
    const plan = await previewRegistration(model.id);
    if (!plan.ok || plan.dense) return null;
    const compute = defaultCompute(computeOffers((await bigMoeNative()?.probe()) ?? null), null);
    if (!compute) return null;
    const added = await registerModel(model.id, compute);
    return added.ok ? added.id : null;
  } catch (err) {
    console.warn("[bigmoe] new model not added to the engine:", err);
    return null;
  }
}
