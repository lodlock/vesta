// What the packaged engine can open, and which ordinary models have passed on a phone's NPU.

/**
 * Ordinary (dense) models that passed the engine's comparison of NPU and CPU on a phone. This is
 * the one place for that list: a line here removes the "not tested" note.
 *
 * A model is known by what its file says, never by its name. The width is part of it because
 * other sizes of a family can have the same number of layers.
 */
export const TESTED_DENSE_MODELS: readonly (DenseFacts & { name: string; evidence: string })[] = [
  {
    name: "Qwen3.5 4B, Q4_0",
    architecture: "qwen35", layers: 32, width: 2560, fileType: 2,
    evidence: "2026-12-27, SM8850: 94% of the compared tokens agreed",
  },
  {
    name: "Qwen3 4B, Q4_K_M",
    architecture: "qwen3", layers: 36, width: 2560, fileType: 15,
    evidence: "2026-12-27, SM8850: 97% of the compared tokens agreed and five equal readings with NPU + CPU, " +
      "three equal readings with NPU only",
  },
];

export interface DenseFacts {
  architecture: string;
  layers: number;
  /** `<architecture>.embedding_length` */
  width: number | null;
  /** `general.file_type`, the quantization. */
  fileType: number | null;
}

export function isTestedDense(facts: DenseFacts): boolean {
  return TESTED_DENSE_MODELS.some((m) => m.architecture === facts.architecture && m.layers === facts.layers &&
    m.width === facts.width && m.fileType === facts.fileType);
}

/**
 * Architectures the engine knows: `LLM_ARCH_NAMES` in src/llama-arch.cpp of the llama.cpp commit
 * it is built from (2cde998, engine v0.59.0), without those that write no text (embeddings,
 * speech, helper models). Update it together with the engine.
 */
const ARCHITECTURES: ReadonlySet<string> = new Set(`
  llama llama4 deci falcon grok gpt2 gptj gptneox mpt baichuan starcoder refact bloom stablelm qwen
  qwen2 qwen2moe qwen2vl sensenova_u1 qwen3 aion flint qwen3moe clover_moe qwen3next qwen3vl
  qwen3vlmoe qwen35 qwen35moe clef clef-omni clef2 vllm-decision2 qwen4exp phi2 phi3 phimoe plamo
  plamo2 plamo3 codeshell orion internlm2 minicpm minicpm3 gemma gemma2 gemma3 gemma3n gemma4
  starcoder2 mamba mamba2 maple jamba falcon-h1 xverse command-r cohere2 cohere2moe dbrx olmo olmo2
  olmoe muse-glimmer muse-spark openelm arctic deepseek deepseek2 deepseek2-ocr deepseek32 deepseek4
  deepseek41 xing4_0 chatglm glm4 glm4moe glm-dsa bitnet jais jais2 nemotron nemotron_h
  nemotron_h_moe metis16 exaone exaone4 exaone-moe rwkv6 rwkv6qwen2 rwkv7 arwkv7 granite granitemoe
  granitehybrid graniteswitch granite_swa chameleon plm bailingmoe bailingmoe2 bailingmoe3 dots1
  dots3note arcee afmoe minicpm5_moe laguna ernie4_5 ernie4_5-moe hunyuan-moe hunyuan-dense
  hunyuan_vl hy_v3 hy_v4 hy_v4_flash smollm3 gpt-oss lfm2 lfm2moe lfm3 zaya1 dream smallthinker
  llada llada-moe seed_oss grovemoe apertus minimax-01 hrm_text limite minimax-m2 minimax-m3 cogvlm
  rnd1 pangu-embedded mistral3 mistral4 mistral-large4 nemochonk paddleocr mimo2 step35 spark2_5
  maincoder maion-coder kimi-linear kimi-k3 kimi-k31 raon1 glm5-next talkie mellum nanbeige
  k2-horizon beam ergo bienenelfe1 kolibri1 ricursive inkling2 inkling2_loop domynedge
`.trim().split(/\s+/));

export const engineKnows = (architecture: string): boolean => ARCHITECTURES.has(architecture);
