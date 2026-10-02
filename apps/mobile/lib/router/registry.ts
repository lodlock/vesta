// Which routing backends exist, and what is true about each of them.
//
// One table. Everything that is a static fact about a backend — its label, its
// neutral description, the engine string a manifest declares to target it, the
// extension that engine's deployable artifact uses, the runtime version this
// build links for it, and which manifest envelope versions may declare it —
// lives here and nowhere else, so a third backend is one entry plus one adapter
// rather than an architectural change.
//
// `__tests__/isolation.test.ts` enforces that literally: no other file under
// `lib/router/` may name an engine or an artifact extension in code. Two facts
// moved into this table because of that rule rather than in spite of it — the
// LiteRT-LM version pin and "manifest v1 is Needle-only" — and both are better
// here, because both are per-backend facts that a third backend would otherwise
// have to be remembered about in two more files.
//
// This module is pure: no native module, no host probe, no SQLite. It answers
// "what backends are there and what are they called", which is a question a
// Settings screen, a manifest validator and a test all need and none of them
// should need a device to ask. Availability — "can this one actually run now" —
// is a different question, it needs the host, and it lives on the backend
// adapters (`RouterBackend.probe`).
//
// ON THE DEFAULT
//
// `needle3` is the default because it is the only backend whose engine is hosted
// in this repository today. That is a statement about what exists, NOT a
// judgement: the two have never been benchmarked against each other, and nothing
// in this module or in the Settings UI may describe either as better,
// recommended, or preferred.

import type { RouterBackendDescriptor, RouterBackendId } from "./types";

/**
 * Every backend this build knows about, in the order Settings offers them.
 *
 * Ordering is declaration order, not ranking. It is fixed so the control does
 * not reshuffle itself between launches.
 */
export const ROUTER_BACKENDS: readonly RouterBackendDescriptor[] = [
  {
    id: "needle3",
    label: "Needle 3",
    description:
      "Cactus Needle 3, hosted in Vesta's separate :router process. Validated on device for process lifecycle; its routing quality is recorded, not settled.",
    engine: "needle",
    artifactExtension: ".cact",
    // A vendored native drop built by `libvesta_needle_jni`: no Maven
    // coordinate, no version string in the drop, nothing in this repository that
    // asserts one. Null is truthful, and it means an artifact for this engine
    // refuses with `engine-version-unknown` until the host reports a version.
    runtimeVersion: null,
    // The only engine manifest v1 may declare — v1 is the legacy envelope and
    // these are the artifacts already in the field.
    manifestVersions: [1, 2],
    experimental: false,
  },
  {
    id: "functiongemma",
    label: "FunctionGemma",
    description:
      "A FunctionGemma router, hosted by the router runtime. Not benchmarked against Needle 3.",
    engine: "functiongemma",
    artifactExtension: ".litertlm",
    // The pinned Maven coordinate: must equal `LITERTLM_VERSION` in
    // `apps/mobile/plugins/with-needle-router.js`, which writes the Gradle
    // `implementation` line. `__tests__/registry.test.ts` reads that plugin off
    // disk and asserts it — two copies of a version are how an APK comes to
    // disagree with its own compatibility screen.
    runtimeVersion: "0.9.0-beta",
    // v2 only. There is no legacy FunctionGemma artifact, so there is no reason
    // to accept one in an envelope that cannot state what it was evaluated
    // behind.
    manifestVersions: [2],
    // Experimental, and said as a field rather than only in the prose above, so a
    // Settings row, a developer screen and a diagnostics report all say it. See
    // `RouterBackendDescriptor.experimental`: this is a deployment fact, not a
    // claim that Needle 3 is better.
    experimental: true,
  },
];

/**
 * The id used when nothing has been chosen.
 *
 * See the header: this is "the one that exists", not "the one that is better".
 */
export const DEFAULT_ROUTER_BACKEND: RouterBackendId = "needle3";

const BY_ID = new Map<string, RouterBackendDescriptor>(
  ROUTER_BACKENDS.map((descriptor) => [descriptor.id, descriptor]),
);

const BY_ENGINE = new Map<string, RouterBackendDescriptor>(
  ROUTER_BACKENDS.map((descriptor) => [descriptor.engine, descriptor]),
);

/** Whether a stored or received string is a backend id this build knows. */
export function isRouterBackendId(value: unknown): value is RouterBackendId {
  return typeof value === "string" && BY_ID.has(value);
}

/**
 * The descriptor for an id, or null.
 *
 * Null rather than a throw or a fallback: a persisted preference outlives the
 * code that wrote it, and a build that no longer carries a backend should say so
 * rather than quietly route to a different one.
 */
export function routerBackendDescriptor(
  id: RouterBackendId | string,
): RouterBackendDescriptor | null {
  return BY_ID.get(id) ?? null;
}

/** The label a human reads. Falls back to the raw id so an unknown value is visible. */
export function routerBackendLabel(id: RouterBackendId | string): string {
  return BY_ID.get(id)?.label ?? id;
}

/**
 * The backend that can host an artifact declaring this `runtime.engine`.
 *
 * This is the seam between the backend registry and the artifact contract in
 * `lib/router-model/`: a manifest names an engine, and exactly one backend
 * claims it. An engine no backend claims returns null, which the compatibility
 * screen turns into a refusal — the direction that matters, since the
 * alternative is loading an artifact into a runtime that cannot read it.
 */
export function routerBackendForEngine(engine: string): RouterBackendDescriptor | null {
  return BY_ENGINE.get(engine) ?? null;
}

/**
 * The deployable artifact extension for an engine, including the dot.
 *
 * A FORMAT, derived from what the manifest declares — not a filename. Vesta
 * hard-codes no model filename for any backend; the filename is derived from the
 * version and the engine by `routerArtifactFilename()`.
 */
export function routerArtifactExtension(engine: string): string | null {
  return BY_ENGINE.get(engine)?.artifactExtension ?? null;
}

/**
 * The runtime version this build links for an engine, or null.
 *
 * Null for an engine this build does not carry AND for one whose version it
 * cannot state. The two are distinguished by `routerBackendForEngine` returning
 * null for the first, and the distinction matters: `engine-mismatch` and
 * `engine-version-unknown` are different refusals with different fixes.
 */
export function routerEngineRuntimeVersion(engine: string): string | null {
  return BY_ENGINE.get(engine)?.runtimeVersion ?? null;
}

/**
 * Whether this engine may appear in a manifest of that envelope version.
 *
 * False for an engine no backend claims, which is the fail-closed direction: an
 * unknown engine is refused by `runtime.engine` validation anyway, and this
 * must not be the thing that lets one through.
 */
export function engineAllowsManifestVersion(engine: string, manifestVersion: number): boolean {
  return BY_ENGINE.get(engine)?.manifestVersions.includes(manifestVersion) ?? false;
}
