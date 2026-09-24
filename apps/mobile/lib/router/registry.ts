// Which routing backends exist, and what is true about each of them.
//
// One table. Everything that is a static fact about a backend — its label, its
// neutral description, the engine string a manifest declares to target it, and
// the extension that engine's deployable artifact uses — lives here and nowhere
// else, so a third backend is one entry plus one adapter rather than an
// architectural change.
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
  },
  {
    id: "functiongemma",
    label: "FunctionGemma",
    description:
      "A FunctionGemma router, hosted by the router runtime. Not benchmarked against Needle 3.",
    engine: "functiongemma",
    artifactExtension: ".litertlm",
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
