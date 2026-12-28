// What LODNARB ASKS a runtime to do about repetition — and which lane can be asked.
//
// This module exists because the same-sounding knob is three different
// capabilities across the three lanes, and the one time that was left implicit
// the build's only intra-generation loop control reached exactly one of them
// (`docs/BUGS.md` #53). Two rules are enforced here rather than trusted:
//
//   1. **An unsupported control is never sent and never reported.**
//      `SAMPLER_SUPPORT` is the per-lane table and `requestedSampling` drops
//      anything it marks `unsupported`, so a diagnostics line cannot claim
//      LODNARB asked QAIRT for a penalty window that has no argument to carry it.
//   2. **Requested is not attested.** Nothing in this file says a runtime
//      honoured a value. None of the three lanes reports its applied sampler
//      back, so a report built from this says what was SENT and stops there.
//
// Evidence for the table is the GenieX 0.6.1 source, which is the version
// `android/app/build.gradle` pins (`com.qualcomm.qti:geniex-android:0.6.1`),
// read at the `v0.6.1` tag:
//
//   bindings/android/app/src/main/java/com/geniex/sdk/bean/SamplerConfig.kt
//     — the Kotlin surface: temperature, topP, topK, minP, repetitionPenalty,
//       presencePenalty, frequencyPenalty, seed, grammarPath, grammarString.
//       Numeric 0 means "defer to the bundle/plugin default".
//   bindings/android/app/src/main/java/com/geniex/sdk/bean/GenerationConfig.kt
//     — maxTokens, stopWords, samplerConfig, sliding window. No penalty window.
//   bindings/android/app/src/main/cpp/jniutils.cpp
//     — `extract_sampler_config` copies every field above by Kotlin name into
//       `geniex_SamplerConfig`; `extract_generation_config` copies stopWords.
//   sdk/include/geniex.h
//     — `geniex_SamplerConfig` has `repetition_penalty`, `presence_penalty`,
//       `frequency_penalty`. It has NO last-N / penalty-window field at all.
//   sdk/plugins/llama_cpp/src/params.cpp → `build_sampling_params`
//     — `s.penalty_repeat = (cfg->repetition_penalty != 0.0f) ? ... : 1.0f`.
//       That is llama.cpp's own `common_params_sampling.penalty_repeat`, the
//       same field llama.rn sets, so the semantics are identical. The function
//       never assigns `s.penalty_last_n`, so the window is llama.cpp's own
//       default and is not reachable from the SDK.
//   sdk/plugins/qairt/include/sampler_config_utils.h → `apply_sampler_config`
//     — `out.repetition_penalty` is picked user, then bundle, then 1.0.
//       `penalty_last_n` is set ONLY from the bundle's `dialog.sampler` block;
//       no user value can reach it.
//   sdk/plugins/qairt/src/llm.cpp → `QairtLlm::generate`
//     — REFUSES a non-empty stop list outright:
//       `GENIEX_ERROR_COMMON_PARAM_NOT_SUPPORTED`. Sending one does not degrade,
//       it fails the generation.
//   sdk/plugins/llama_cpp/src/llm.cpp → the `emit` lambda
//     — stop matching is `strcmp(token_buf, s) == 0` against ONE detokenized
//       token, not llama.rn's multi-token antiprompt scan over the output.

import type { RunBackendId } from "./run-record";

/**
 * The repeat penalty every lane that can carry one is sent.
 *
 * Named and exported rather than left inside `DEFAULT_GENERATE` (./llm-engine) because it is
 * now applied in two places: the llama.rn path below folds the whole default
 * bag in, and the backend-routed path above it applies THIS ONE value only.
 * Hoisting the whole bag onto that branch would also push `maxTokens: 4096` and
 * `temperature: 0.7` onto the GenieX lanes, where callers that say nothing
 * currently get the bridge's own 320 / 0.3 — a behaviour change nobody asked
 * for, in a change about repetition.
 *
 * 1.1 is the conventional llama.cpp value and is parity, not tuning: on the
 * GenieX llama.cpp lane it lands on the identical `penalty_repeat` field, and
 * on QAIRT the convention and the 1.0-is-off default are the same. See
 * lib/llm/sampling.ts for what each lane does with it.
 */
export const DEFAULT_PENALTY_REPEAT = 1.1;

/**
 * The window llama.rn applies that penalty over, in tokens.
 *
 * llama.rn ONLY. Neither GenieX lane has an argument for a penalty window —
 * `geniex_SamplerConfig` has no such field — so this value is deliberately not
 * forwarded and not reported anywhere else. The asymmetry is recorded in
 * `SAMPLER_SUPPORT` and in docs/NPU-BACKEND.md rather than being papered over
 * with a different knob.
 */
export const DEFAULT_PENALTY_LAST_N = 256;

/** What llama.rn is sent when no caller names a top-p. */
export const DEFAULT_TOP_P = 0.95;

/** The sampler knobs LODNARB has a value for. Not everything either runtime has. */
export type SamplerControl =
  | "temperature"
  | "topP"
  | "topK"
  | "minP"
  | "seed"
  | "penaltyRepeat"
  | "penaltyLastN"
  | "stopSequences";

/**
 * How well a lane can honour a control.
 *
 * `exact` — the value lands on the same parameter of the same sampler, so the
 * number means what it means on llama.rn.
 * `approximate` — the lane has the control, with its own implementation or its
 * own fixed window. The value is portable; the exact effect is not.
 * `unsupported` — there is no argument for it. LODNARB neither sends nor reports
 * one, and nothing is emulated out of a different knob.
 */
export type SamplerSupport = "exact" | "approximate" | "unsupported";

/**
 * Per lane, per control, read off the sources listed at the top of this file.
 *
 * `penaltyLastN` is `unsupported` on both GenieX lanes for the same reason and
 * it is a real asymmetry, not an oversight: `geniex_SamplerConfig` has no
 * window field, the llama.cpp plugin leaves `penalty_last_n` at llama.cpp's own
 * default, and the QAIRT plugin takes it from the context bundle only. There is
 * nothing to widen it with, so llama.rn's 256 stays a llama.rn fact.
 *
 * `stopSequences` is `unsupported` on QAIRT because sending one is an ERROR
 * there, and `approximate` on the GenieX llama.cpp lane because its matcher
 * compares a whole stop string against one detokenized token — a multi-token
 * sequence that llama.rn would catch never matches. LODNARB sends none on any
 * lane today (`DEFAULT_GENERATE.stopSequences` is `[]` and no caller sets one),
 * so this row currently describes a capability rather than a behaviour.
 */
export const SAMPLER_SUPPORT: Record<
  RunBackendId,
  Record<SamplerControl, SamplerSupport>
> = {
  llama_cpp: {
    temperature: "exact",
    topP: "exact",
    topK: "exact",
    minP: "exact",
    seed: "exact",
    penaltyRepeat: "exact",
    penaltyLastN: "exact",
    stopSequences: "exact",
  },
  geniex_llama_cpp: {
    temperature: "exact",
    topP: "exact",
    topK: "exact",
    minP: "exact",
    seed: "exact",
    // The same `common_params_sampling.penalty_repeat`, set by the same
    // llama.cpp `common_sampler_init`. Identical semantics.
    penaltyRepeat: "exact",
    penaltyLastN: "unsupported",
    stopSequences: "approximate",
  },
  qualcomm_npu: {
    temperature: "exact",
    topP: "exact",
    topK: "exact",
    // "genie has no min_p" (sampler_config_utils.h).
    minP: "unsupported",
    // Handed to Genie; how it draws with it is not in the open source.
    seed: "approximate",
    // Genie's own sampler, not llama.cpp's. The scale is the same convention
    // (>1.0 discourages) and the plugin default is 1.0 = off, but the
    // implementation and the window it applies over are the bundle's.
    penaltyRepeat: "approximate",
    penaltyLastN: "unsupported",
    stopSequences: "unsupported",
  },
  // llama.cpp's own sampler, by the same names (`repeat_penalty`, `repeat_last_n`). All of them are
  // fields of a request: docs/server-api.md of the engine at v0.59.0.
  bigmoe: {
    temperature: "exact",
    topP: "exact",
    topK: "exact",
    minP: "exact",
    seed: "exact",
    penaltyRepeat: "exact",
    penaltyLastN: "exact",
    stopSequences: "exact",
  },
};

/** True when this lane can be asked for this control at all. */
export function samplerControlSupported(
  lane: RunBackendId,
  control: SamplerControl,
): boolean {
  return SAMPLER_SUPPORT[lane][control] !== "unsupported";
}

/**
 * What LODNARB sent one generation, for diagnostics. REQUESTED, never attested.
 *
 * Every field is optional and an absent one means LODNARB sent nothing for it, so
 * the runtime's own default stood. That is a different statement from a zero
 * and the formatter must keep them apart — on the GenieX lanes `temperature`
 * is genuinely unset by some callers, and the bridge then reads its own
 * default.
 */
export interface RequestedSampling {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  seed?: number;
  penaltyRepeat?: number;
  penaltyLastN?: number;
  /**
   * How many stop sequences were sent, not what they were.
   *
   * A count answers the question a loop investigation asks ("was anything meant
   * to stop this?") without putting prompt-shaped strings into a report a user
   * pastes into a chat. Always present, because zero here is a measurement.
   */
  stopSequenceCount: number;
}

/** What a caller has, before the lane's table is applied. */
export interface SamplingRequest {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  seed?: number;
  penaltyRepeat?: number;
  penaltyLastN?: number;
  stopSequences?: string[];
}

const NUMERIC_CONTROLS = ["temperature", "topP", "topK", "minP", "seed", "penaltyRepeat", "penaltyLastN"] as const;

/** The controls that callers set only when the user chose a value, without the absent ones. */
export function chosenControls(request: SamplingRequest): Pick<SamplingRequest, "topP" | "topK" | "minP" | "seed" | "penaltyLastN"> {
  const out: ReturnType<typeof chosenControls> = {};
  for (const control of ["topP", "topK", "minP", "seed", "penaltyLastN"] as const) {
    if (request[control] !== undefined) out[control] = request[control];
  }
  return out;
}

/**
 * The record of what reached a lane — with every control that lane cannot carry
 * removed, whether or not the caller supplied one.
 *
 * The filtering is the point. A backend builds this from the options it was
 * handed, and those options are shared across lanes, so a `penaltyLastN` that
 * llama.rn uses is present in the object a GenieX backend sees. Reporting it
 * there would describe a request no argument could express.
 */
export function requestedSampling(
  lane: RunBackendId,
  request: SamplingRequest,
): RequestedSampling {
  const stops = samplerControlSupported(lane, "stopSequences")
    ? (request.stopSequences?.length ?? 0)
    : 0;

  const out: RequestedSampling = { stopSequenceCount: stops };
  // Assigned conditionally rather than set to `undefined`, so the object has no
  // key at all for a control that was not requested. An explicit `undefined`
  // and an absent key serialize alike, but an `in` check does not — and a
  // reader of this shape is asking exactly "was one sent?".
  for (const control of NUMERIC_CONTROLS) {
    const value = request[control];
    if (value !== undefined && samplerControlSupported(lane, control)) out[control] = value;
  }
  return out;
}
