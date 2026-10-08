// Turning one finished assistant turn into runtime thinking evidence.
//
// The only producer of a `thinking_evidence` row. It is deliberately tiny and
// deliberately refuses in five places, because an observation is the strongest
// claim in this area and the easiest one to make falsely.
//
// What it refuses, and why each refusal matters:
//
//   no reasoning block            absence proves nothing — see
//                                 `observedThinkingBlock`, and note the assist
//                                 surface asks for no thinking at all.
//   no `modelId` in the metadata  the run came from a bare path (the dev
//                                 benchmark, GGUF validation, the legacy
//                                 migration). There is no installation to
//                                 attribute it to.
//   no registry row              the model was deleted between generating and
//                                 recording. Nothing to scope it to.
//   no artifact scope            a row missing a path or a size. See
//                                 `thinkingScopeKey`.
//   no installation identity     the row is incomplete; the provenance would
//                                 be a blank rather than a fact.
//
// It is called fire-and-forget and swallows its own failures: a message the
// user is already reading must never fail to persist because a diagnostics
// observation could not be written.

import { getModelById } from "./model-registry";
import { installationIdentity } from "./installation-identity";
import {
  observedThinkingBlock,
  thinkingScopeKey,
  type ThinkingObservation,
} from "./thinking-capability";

/** Just the identity fields of a turn's generation metadata. */
export interface ObservationContext {
  modelId?: string;
  backend: string;
  backendLabel: string;
  computeLabel: string;
  generatedAt: number;
}

/**
 * Record that this model produced a distinct reasoning block, if it did.
 *
 * Returns the row it wrote, or null when any of the five refusals applied —
 * which the caller is free to ignore, and does.
 */
export async function recordThinkingObservation(
  text: string | null | undefined,
  context: ObservationContext | null | undefined,
): Promise<ThinkingObservation | null> {
  if (!context?.modelId) return null;
  const block = observedThinkingBlock(text);
  if (!block) return null;
  try {
    const model = await getModelById(context.modelId);
    if (!model) return null;
    const scopeKey = thinkingScopeKey(model);
    const installationKey = installationIdentity(model);
    if (!scopeKey || !installationKey) return null;
    const observation: ThinkingObservation = {
      scopeKey,
      modelId: model.id,
      installationKey,
      backend: context.backend,
      backendLabel: context.backendLabel,
      computeLabel: context.computeLabel,
      // The instant the RUN was recorded, carried by value from the turn's own
      // metadata rather than read from the clock here — the write is
      // asynchronous and may land well after the turn.
      observedAt: context.generatedAt,
      marker: block.marker,
      thinkingChars: block.chars,
    };
    const { saveThinkingObservation }: typeof import("../storage/thinking-evidence-store") =
      require("../storage/thinking-evidence-store");
    await saveThinkingObservation(observation);
    return observation;
  } catch (err) {
    console.warn("[thinking] could not record an observation:", err);
    return null;
  }
}
