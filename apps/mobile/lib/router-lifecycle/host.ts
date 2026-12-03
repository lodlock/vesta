// What THIS build of LODNARB can host, assembled once.
//
// `RouterHost` is the right-hand side of every compatibility question in
// `lib/router-model/compat.ts`, and until now nothing built one: the contract
// module is pure and takes a host, the lifecycle takes a host, and every test
// supplied a literal. That was fine while nothing was installed. It stops being
// fine the moment a real artifact is selected, because a host assembled at the
// call site is a host each call site can get wrong — and the fields most likely
// to be got wrong are the newest ones, since omitting them reads as "no
// admission policy" and "no inference contract" rather than as a type error.
//
// So there is exactly one assembler, and everything that is a fact about the
// BUILD comes from this build's own constants rather than from the caller:
//
//   routerAdmissionPolicyVersion  lib/guards/admission-policy.ts
//   routerProtocolVersion         lib/router/protocol.ts
//   toolSchemaVersions            lib/router/protocol.ts
//   supportedManifestVersions     lib/router/protocol.ts  — the ONE list
//   the canonical tool surface    ./tool-surface.ts — English, one of it
//   inferenceIdentity             lib/router/inference-identity.ts
//
// ONE MANIFEST-VERSION LIST, NOT TWO
//
// `SUPPORTED_ROUTER_MANIFEST_VERSIONS` in `lib/router/protocol.ts` is the single
// source. `manifest.ts` reads the same constant for its own gate. There used to
// be two independent arrays — one in the validator, one here — and they could
// disagree in both directions: a document the validator read and the
// compatibility screen refused as `manifest-unsupported`, or the reverse. Adding
// v2 to one of them would have been exactly that bug.
//
// WHAT THE CALLER STILL SUPPLIES, AND WHY
//
// Three things, because all three are facts about the DEVICE or about a model
// that does not exist yet:
//
//   vestaVersion  `expo.version`, which reaches the app through the embedded
//                 config (`lib/build/provenance.ts`). Passed in so this module
//                 needs no expo-constants and stays testable off-device.
//   engines       which engines `:router` reports hosting, and at what version.
//                 That is an IPC round trip, it changes with the build flags and
//                 the service binding, and it is the backend adapters' question
//                 (`RouterBackend.probe`). `hostedRouterEngines()` attaches the
//                 build-pinned version to the names the host reported.
//   inference     WHICH ENGINE is being screened, so the canonical instruction
//                 for it can be read out of `lib/router/registry.ts` — the same
//                 table `deviceRouterEngineLoader` reads before it calls
//                 `initRouter`, which is what makes this digest a digest of the
//                 bytes that will actually be sent rather than of a second
//                 string that happened to be passed in. There is no LODNARB router
//                 model for either engine yet, so the table holds null for both
//                 and this reports the digest as null — which `compat.ts`
//                 refuses as `inference-contract-unverifiable`. That is the
//                 honest answer and it is the current state.
//
// THE PROMPT IS NO LONGER A FREE PARAMETER EITHER
//
// It used to be passed in as `{ systemPrompt }`, which was the same hazard the
// tool surface had: a caller could digest one instruction here and hand the
// engine another, and every version axis would still pass. Naming an ENGINE
// instead removes the opportunity — there is nowhere to put bytes. A caller that
// genuinely holds the four values (a test proving the mechanism with real bytes
// while the registry carries none, a diagnostics screen) still passes a
// `RouterInferenceIdentity` directly, which is explicit about being an
// already-computed answer rather than looking like an input.
//
// THE TOOL SURFACE IS NOT ONE OF THEM ANY MORE
//
// It used to be passed in beside the prompt. It is a BUILD fact — there is
// exactly one canonical surface, it is English on every turn, and the deployed
// models were measured on those bytes — so it is read from `./tool-surface.ts`
// here rather than offered as a parameter a caller could vary by language. That
// removes the last way to digest one surface and send another.
//
// All three are REQUIRED. An empty engines list is a legitimate value — a
// default build hosts none — and it produces `engine-mismatch` for every
// artifact, which is correct. What is not legitimate is defaulting any of them:
// a host that invented its own app version would silently satisfy
// `minVestaVersion`, one that invented an engine list would admit an artifact
// for a runtime that is not there, and one that invented an inference identity
// would admit a model built against input this build does not send.
//
// NOTHING HERE PROBES, READS A FILE OR OPENS A DATABASE. It is a pure function
// of its arguments and this build's constants, so the interesting cases — an
// older policy version, an unreported engine version, a reworded tool surface —
// are asserted in milliseconds.

import { ROUTER_ADMISSION_POLICY_VERSION } from "../guards/admission-policy";
import { routerInferenceIdentity } from "../router/inference-identity";
import { canonicalRouterToolSurface } from "./tool-surface";
import {
  ROUTER_PROTOCOL_VERSION,
  SUPPORTED_ROUTER_MANIFEST_VERSIONS,
  SUPPORTED_TOOL_SCHEMA_VERSIONS,
} from "../router/protocol";
import { routerEngineRuntimeVersion, routerEngineSystemPrompt } from "../router/registry";
import type {
  RouterEngineRef,
  RouterHost,
  RouterInferenceIdentity,
} from "../router-model/types";

export interface RouterHostInput {
  /** `expo.version`. Unreadable or absent is refused downstream, never defaulted. */
  vestaVersion: string;
  /**
   * The engines `:router` reports hosting, with the version each reported.
   *
   * A `null` version is a real and distinct answer — "the runtime would not say"
   * — and `compat.ts` refuses it with `engine-version-unknown` rather than
   * assuming it is current. Do not substitute a guess here to make that refusal
   * go away. `hostedRouterEngines()` is the intended producer.
   */
  engines: RouterEngineRef[];
  /**
   * The model input this build will send: the engine whose canonical input to
   * read, or an already-computed identity.
   *
   * Two shapes because two callers exist, and neither can supply BYTES:
   *
   *   `{ engine }`  the production shape. The system prompt comes from
   *                 `routerEngineSystemPrompt(engine)` and the tool surface from
   *                 `canonicalRouterToolSurface()` — the two things the loader
   *                 sends, read from the same places it reads them.
   *   an identity   a caller that already has the four values: a test asserting
   *                 the byte-identity mechanism with real bytes while the
   *                 registry carries none, or a diagnostics screen reporting
   *                 what it was given.
   *
   * There is no third shape and no default. See the header.
   */
  inference: RouterInferenceIdentity | { engine: string };
}

/**
 * The engine refs for a `RouterHost`, from the names the host reported.
 *
 * `hostedEngines` is the device fact — which engines the running `:router`
 * process says it can run — and it is the caller's to supply; this attaches the
 * version. `reported` lets a host that eventually sends versions win, because a
 * running process knows what it loaded and a build constant only knows what it
 * was compiled against. `RouterStatus` carries no versions today, so the build
 * pin is what is used.
 *
 * An engine the host names and this build has no version for gets `null`, which
 * `compat.ts` refuses with `engine-version-unknown`. An engine this build knows
 * and the host did NOT name is absent from the result, which `compat.ts` refuses
 * with `engine-mismatch` — two different wrong answers, kept apart.
 *
 * It lives here rather than in `lib/router/` because assembling a host is this
 * module's job and because `lib/router/` keeps every engine string in
 * `registry.ts` alone; this reads that table instead of restating it.
 */
export function hostedRouterEngines(
  hostedEngines: readonly string[],
  reported: Readonly<Record<string, string | null>> = {},
): RouterEngineRef[] {
  return hostedEngines.map((name) => ({
    name: name,
    version: reported[name] ?? routerEngineRuntimeVersion(name),
  }));
}

function identityOf(input: RouterHostInput["inference"]): RouterInferenceIdentity {
  if ("routerPolicyVersion" in input) return input;
  return routerInferenceIdentity({
    // Not bytes a caller chose. Read from the one table the loader reads, so
    // "the digest of what will be sent" is true by construction rather than by
    // a convention two call sites have to keep.
    systemPrompt: routerEngineSystemPrompt(input.engine),
    // Not a parameter. See the header: one canonical surface, English, always.
    toolSurfaceJson: canonicalRouterToolSurface(),
  });
}

/**
 * This build's host description.
 *
 * The only producer of a `RouterHost` outside tests. A caller that needs one for
 * a compatibility question calls this; a caller that assembles a literal has
 * written a second answer to a question with one answer.
 */
export function routerHostForThisBuild(input: RouterHostInput): RouterHost {
  return {
    vestaVersion: input.vestaVersion,
    routerProtocolVersion: ROUTER_PROTOCOL_VERSION,
    toolSchemaVersions: [...SUPPORTED_TOOL_SCHEMA_VERSIONS],
    engines: input.engines,
    supportedManifestVersions: [...SUPPORTED_ROUTER_MANIFEST_VERSIONS],
    routerAdmissionPolicyVersion: ROUTER_ADMISSION_POLICY_VERSION,
    inferenceIdentity: identityOf(input.inference),
  };
}
