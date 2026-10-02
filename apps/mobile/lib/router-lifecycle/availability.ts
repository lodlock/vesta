// Can this backend route a request right now, model and all?
//
// TWO QUESTIONS THAT WERE NEVER JOINED
//
// `RouterBackend.probe` answers "is the runtime there": does this build have a
// router module, does the host answer, does it report hosting this engine. It
// knows nothing about models, and that is correct — it is on the routing lane
// and the routing lane must not depend on the artifact contract.
//
// `screenForActivation` answers "may this artifact be loaded": the bytes are
// verified, the manifest's envelope is readable, the engine matches, the engine
// is new enough, the protocol matches, the tool surface is dispatchable, the app
// is in range, and — new — this build still enforces the admission policy the
// model's safety result was measured behind.
//
// Neither alone is "FunctionGemma is available". A hosted runtime with nothing
// installed cannot route; a verified, compatible artifact on a build whose
// `:router` does not host its engine cannot either. This file is the conjunction,
// and it exists as one function so the conjunction cannot be assembled
// differently by a Settings row, a developer screen and a diagnostics report.
//
// EVERY ANSWER IS ABOUT THE BACKEND THAT WAS ASKED ABOUT
//
// There is no parameter for a second backend and no branch that returns one.
// That is the same rule the routing lane already follows and the same one the
// NPU inference lane follows: a result attributed to an engine that did not
// produce it is worse than a refusal. An unavailable FunctionGemma is reported
// as an unavailable FunctionGemma — the turn then takes the ordinary model
// route, which is what `tryRoutedToolCall` returning null already means, and
// which is not a fallback between routers.
//
// WHY THE REASON IS A CODE PLUS A SENTENCE
//
// Six genuinely different fixes hide behind "not available": enable the build
// flag, make the host provide the engine, install a model, re-fetch a corrupt
// artifact, re-issue a manifest for the right engine, update the app. A caller
// that had to match English to tell them apart would acquire a dependency on the
// prose — the same reason `RouterLifecycleCode` and `RouterRefusalKind` are
// values rather than strings.
//
// IT FAILS CLOSED, AND IT NEVER REPAIRS
//
// Unknown backend, unreported engine version, unverified bytes, a policy version
// this build does not reach, a prompt digest this build cannot even compute:
// every one is `available: false`. Nothing here picks a different model, drops to
// a previous slot or relaxes an axis. A rollback is `rollbackRouterModel`'s job
// and it is something a person or a failed activation triggers, never a readiness
// query.

import {
  screenForActivation,
  type InferenceContractField,
  type RouterRefusal,
} from "../router-model/compat";
import type {
  InstalledRouterModel,
  RouterHost,
  RouterModelStatus,
} from "../router-model/types";
import { routerBackendDescriptor } from "../router/registry";
import type { RouterBackendAvailability, RouterBackendId } from "../router/types";

/**
 * Why a backend cannot route, as a value.
 *
 * Ordered by what the person reading it would have to do, from "change the
 * build" to "update the app".
 */
export type RouterReadinessCode =
  /** No descriptor: the id is not a backend in this build. */
  | "unknown-backend"
  /** `probe()` said no — no router module, no answer, or the engine is not hosted. */
  | "runtime-unavailable"
  /** The runtime is there and no model is installed in the active slot for it. */
  | "no-model-installed"
  /**
   * The installed model's manifest declares a different engine.
   *
   * Should be impossible — `installRouterModel` refuses it — so reaching this is
   * evidence of a store written by something else, and it refuses rather than
   * assuming the slot is authoritative over the manifest.
   */
  | "engine-mismatch"
  /** The bytes are incomplete, unhashed or quarantined. Carries the compat refusal. */
  | "artifact-not-verified"
  /**
   * The artifact was built against model INPUT this build does not supply, or
   * this build cannot state its own.
   *
   * Its own code rather than folded into `incompatible`, because it is the one
   * refusal that is not about versions at all: every version axis can pass while
   * the model reads different bytes from the ones it was measured on.
   * `compatRefusal` says which of the three it is and `inferenceField` says
   * which part.
   */
  | "inference-contract"
  /** A compatibility axis refused. `compatRefusal` names which one. */
  | "incompatible";

/**
 * Whether one backend can route, and what is missing when it cannot.
 *
 * `experimental` is here rather than left to the caller to look up, so a surface
 * that reports readiness cannot report it without the label. It comes from the
 * descriptor and is a deployment fact, not a judgement — see
 * `RouterBackendDescriptor.experimental`.
 */
export interface RouterBackendReadiness {
  backend: RouterBackendId;
  /** The engine string, for a log line. Null for an unknown backend. */
  engine: string | null;
  /** True only when the runtime is hosted AND a usable model is active. */
  available: boolean;
  /** Null when available. */
  code: RouterReadinessCode | null;
  /** One line a developer or a Settings row can show. Null when available. */
  reason: string | null;
  /** The axis `compat.ts` refused on, when one did. Null otherwise. */
  compatRefusal: RouterRefusal | null;
  /**
   * Which part of the inference contract disagreed, for the three
   * `inference-contract-*` refusals. Null for every other refusal.
   *
   * Carried through rather than left inside the message because the four fields
   * have four different fixes — re-issue the manifest, regenerate the tool
   * surface, re-train against the current policy block, re-train against the
   * current temporal template — and a surface that had to match English to tell
   * them apart would depend on the prose.
   */
  inferenceField: InferenceContractField | null;
  /** The active model, when there is one — reported even when it was refused. */
  modelVersion: string | null;
  /** Its build status, so a UI can say "experimental model" rather than guess. */
  modelStatus: RouterModelStatus | null;
  /**
   * The admission policy version that model declares it was evaluated behind.
   *
   * Null when the manifest declares none (a legacy or pre-field build). Reported
   * either way, because "this model makes no claim about the host it was measured
   * behind" is exactly the thing a reviewer of an experimental deployment needs to
   * see, and an absent field rendered as a number would hide it.
   */
  modelAdmissionPolicyVersion: number | null;
  /** Whether selecting this backend is an opt-in to an unshipped lane. */
  experimental: boolean;
}

/**
 * The conjunction: runtime availability AND an activatable model.
 *
 * Pure. `runtime` is whatever `RouterBackend.probe()` returned and `active` is
 * whatever the slot store holds for this backend's engine; both are supplied
 * rather than fetched, so every branch below is assertable without a device, a
 * database or a `:router` process.
 *
 * `active` is the ACTIVE slot specifically, not "any installed model". A
 * candidate awaiting activation and a quarantined previous build are both
 * installed and neither is what a request would route through, so treating them
 * as availability would report a backend as ready that cannot answer a turn.
 */
export function routerBackendReadiness(input: {
  backend: RouterBackendId;
  runtime: RouterBackendAvailability;
  active: InstalledRouterModel | null;
  host: RouterHost;
}): RouterBackendReadiness {
  const { backend, runtime, active, host } = input;
  const descriptor = routerBackendDescriptor(backend);

  const base = {
    backend,
    engine: descriptor?.engine ?? null,
    compatRefusal: null as RouterRefusal | null,
    inferenceField: null as InferenceContractField | null,
    modelVersion: active?.manifest.modelVersion ?? null,
    modelStatus: active?.manifest.status ?? null,
    modelAdmissionPolicyVersion:
      active?.manifest.compatibility.minRouterAdmissionPolicyVersion ?? null,
    experimental: descriptor?.experimental ?? true,
  };

  // Unknown ids default to `experimental: true` above, deliberately: a backend
  // this build cannot describe is not one to present as part of the shipped path.
  if (!descriptor) {
    return {
      ...base,
      available: false,
      code: "unknown-backend",
      reason: `"${backend}" is not a routing backend in this build`,
    };
  }

  // The runtime first. Asking about a model for an engine that is not hosted
  // would report a model problem for what is a build problem, and the person
  // reading it would go looking for the wrong fix.
  if (!runtime.available) {
    return {
      ...base,
      available: false,
      code: "runtime-unavailable",
      reason: runtime.reason ?? `the ${descriptor.engine} runtime is not available in this build`,
    };
  }

  if (!active) {
    return {
      ...base,
      available: false,
      code: "no-model-installed",
      reason: `the ${descriptor.engine} runtime is available and no router model is active for it`,
    };
  }

  // The slot says which engine this model is filed under; the manifest says which
  // engine it was built for. They agreeing is an invariant `installRouterModel`
  // enforces, and checking it again here is the cheap half of not trusting a
  // store that something else may have written.
  if (active.manifest.runtime.engine !== descriptor.engine) {
    return {
      ...base,
      available: false,
      code: "engine-mismatch",
      reason:
        `the model active for ${descriptor.engine} declares engine ` +
        `"${active.manifest.runtime.engine}"`,
    };
  }

  // Everything else — the bytes, the envelope version, the status, the engine
  // version, the protocol, the tool surface, the app version and the admission
  // policy — in one call, so this file holds no second copy of any axis.
  const screen = screenForActivation(active, host);
  if (!screen.ok) {
    return {
      ...base,
      available: false,
      code:
        screen.reason === "artifact-not-verified"
          ? "artifact-not-verified"
          : screen.reason === "inference-contract-mismatch" ||
              screen.reason === "inference-contract-unverifiable" ||
              screen.reason === "inference-contract-missing"
            ? "inference-contract"
            : "incompatible",
      reason: screen.message,
      compatRefusal: screen.reason,
      inferenceField: screen.field ?? null,
    };
  }

  return { ...base, available: true, code: null, reason: null };
}

/** One line for a log or a diagnostics row. Never parsed. */
export function describeReadiness(readiness: RouterBackendReadiness): string {
  const model = readiness.modelVersion ? ` (${readiness.modelVersion})` : "";
  const flag = readiness.experimental ? " [experimental]" : "";
  if (readiness.available) return `${readiness.backend}${model}${flag}: available`;
  const axis = readiness.compatRefusal ? `/${readiness.compatRefusal}` : "";
  const field = readiness.inferenceField ? `(${readiness.inferenceField})` : "";
  return `${readiness.backend}${model}${flag}: ${readiness.code}${axis}${field} — ${readiness.reason}`;
}
