// The modes for the default in the settings: a mode is offered when at least one engine of this app
// has it on this phone. Whether a certain model can use it is decided on its card.

import { bigMoeNative } from "../native/bigmoe";
import { gpuState } from "./device";
import { bigMoeOffers, COMPUTE_MODES, llamaOffers, type ModeOffer } from "./modes";

export async function defaultOffers(): Promise<ModeOffer[]> {
  const native = bigMoeNative();
  // A file that every engine takes, so that only the phone and the app decide.
  const llama = llamaOffers(await gpuState(), { layers: 32, fileType: 2, expert: false }, false);
  const bigMoe = native ? bigMoeOffers(await native.probe().catch(() => null), { layers: 32, sizeBytes: 1 }) : [];
  return COMPUTE_MODES.map((mode) => {
    const reasons = [bigMoe, llama].map((list) => list.find((o) => o.mode === mode)?.reason);
    if (reasons.includes(null)) return { mode, reason: null };
    // For the NPU the engine that has one knows best why not; for the GPU it is llama.rn.
    const [fromBigMoe, fromLlama] = reasons;
    return { mode, reason: (mode === "gpu" || mode === "gpu_cpu" ? fromLlama : fromBigMoe ?? fromLlama)! };
  });
}
