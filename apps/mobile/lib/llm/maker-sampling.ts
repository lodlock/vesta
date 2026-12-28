// The sampling a model's maker recommends, separately for thinking.
//
// LODNARB's own values (temperature 0.3, repetition penalty 1.1) are made for clean action calls.
// In long thinking they lead a model round in circles, and Qwen names 1.0 as the penalty, which is
// off. So a chat without actions uses the maker's values, where they are known. A value of the user
// always wins, and a writing chat keeps its own temperature.
//
// Qwen also names a presence penalty of 1.5. It is left out: the BigMoE engine counts penalties over
// the prompt too, so it would push the model away from the words the user asked for.
//
// Keyed by the architecture the model file itself names, never by the file's name.

import type { SamplingRequest } from "./sampling";

export type MakerSampling = Required<Pick<SamplingRequest, "temperature" | "topP" | "topK" | "penaltyRepeat">>;

interface Maker {
  thinking: MakerSampling;
  plain: MakerSampling;
}

// https://huggingface.co/Qwen/Qwen3.6-35B-A3B, "Best Practices", read on 28 December 2026.
const QWEN36: Maker = {
  thinking: { temperature: 1, topP: 0.95, topK: 20, penaltyRepeat: 1 },
  plain: { temperature: 0.7, topP: 0.8, topK: 20, penaltyRepeat: 1 },
};

const MAKERS: Readonly<Record<string, Maker>> = { qwen35moe: QWEN36 };

export function makerSampling(architecture: string | null | undefined, thinking: boolean): MakerSampling | null {
  const maker = architecture ? MAKERS[architecture] : undefined;
  return maker ? maker[thinking ? "thinking" : "plain"] : null;
}
