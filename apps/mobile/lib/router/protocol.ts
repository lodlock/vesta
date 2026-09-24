// The IPC/envelope contract between Vesta's main process and its router host.
//
// WHAT THE VERSION COVERS
//
// `requiredRouterProtocolVersion` in a router-model manifest names this number.
// It covers the shape of the calls Vesta makes into the router host and the shape
// of the envelopes that come back — in both directions, which is why
// `compat.ts` compares it with equality rather than `>=`. An older model on a
// newer router is as broken as the reverse.
//
// WHY IT IS 2
//
// v1 was the Needle spike's contract, and it had one engine by construction:
// `loadModel(path)` loaded whatever engine the `:router` process happened to be
// built around, and nothing on the wire said which. That is fine while there is
// exactly one engine and wrong the moment there are two, because the failure mode
// is silent — a request routed by a different engine than the caller selected,
// reported under the selected engine's name.
//
// v2 makes the engine EXPLICIT and REFUSABLE:
//
//   - `loadModel` takes the backend's engine string as its first argument;
//   - the host refuses an engine it does not host, by name, with
//     `ERR_ENGINE_UNSUPPORTED`, and loads nothing;
//   - `status()` reports `hostedEngines` — every engine this host can run — and
//     `engine`, the one currently loaded.
//
// There is no fallback in that list. A host asked for an engine it does not have
// answers no; it does not load the one it does have. This is the same rule the
// NPU lane follows for a failed accelerated load, and for the same reason: a run
// labelled with a backend that did not produce it is worse than a refusal.
//
// A NOTE FOR RELEASE AUTHORS
//
// The worked example at `docs/router-model/examples/vesta-router-1.0.0.manifest.json`
// and the compatibility test fixtures still declare
// `requiredRouterProtocolVersion: 1`. They predate this bump, no artifact exists
// that targets v2, and they were left alone deliberately: bumping them would have
// meant renumbering every fixture that uses 2 as its deliberately-mismatched value,
// which is churn that buys nothing and makes those tests read as if the number
// mattered.
//
// The consequence is real and is stated rather than hidden: **an example manifest
// copied verbatim would be refused by a real host**, with `protocol-unsupported`.
// The first real release manifest must declare **2**. See `docs/router-backends.md`
// §3, and the note in `docs/router-model-contract.md` §5.

/** The router IPC/envelope contract this build of Vesta speaks. */
export const ROUTER_PROTOCOL_VERSION = 2;

/**
 * Manifest envelope versions this build can read.
 *
 * Separate from the protocol version on purpose — the envelope's own schema and
 * the IPC contract move for unrelated reasons, and one combined number would
 * force a bump in both whenever either moved.
 */
export const SUPPORTED_ROUTER_MANIFEST_VERSIONS: readonly number[] = [1];

/**
 * Tool schema versions this build can dispatch.
 *
 * v1 is the spike's four toy tools and is frozen: two of them exist in no
 * dispatcher, so this build cannot dispatch it and must not claim to. v2 is
 * derived from `lib/tools/tool-registry.ts`.
 */
export const SUPPORTED_TOOL_SCHEMA_VERSIONS: readonly number[] = [2];
