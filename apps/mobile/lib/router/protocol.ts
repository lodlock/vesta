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
// WHY IT IS 3
//
// v1 was the Needle spike's contract: `loadModel(path)` loaded whatever engine the
// `:router` process happened to be built around, and nothing on the wire said
// which. Fine while there is exactly one engine and wrong the moment there are two,
// because the failure mode is silent — a request routed by a different engine than
// the caller selected, reported under the selected engine's name.
//
// v2 made the engine EXPLICIT and REFUSABLE:
//
//   - `loadModel` takes the backend's engine string as its first argument;
//   - the host refuses an engine it does not host, by name, with
//     `ERR_ENGINE_UNSUPPORTED`, and loads nothing;
//   - `status()` reports `hostedEngines` — every engine this host can run — and
//     `engine`, the one currently loaded.
//
// v3 makes the TURN'S INSTANT explicit and refusable in exactly the same way.
//
//   - `complete` takes `referenceTime` (offset-aware ISO 8601, seconds required)
//     and `timeZone` (an IANA name) alongside the input;
//   - the host refuses a request whose context is missing, naive, not an IANA zone,
//     or whose declared offset is not the one that zone was at that instant, with
//     `ERR_INVALID_REQUEST`, and runs nothing;
//   - no host, no engine and no stage downstream of the capture reads a clock, a
//     locale or a system timezone of its own.
//
// WHY THAT IS A PROTOCOL CHANGE AND NOT AN ADDITION
//
// Two reasons, and either alone would be enough.
//
// It changes what a request MEANS. Under v2 "Remind me Friday at three" had no
// correct absolute answer — a host with no reference date cannot produce one, and
// `lib/router-eval/temporal.ts` said so in as many words. Under v3 it has exactly
// one. A v2 model answering a v3 request, or the reverse, is not degraded; it is
// answering a different question.
//
// And it changes the model's INPUT BYTES. The context has to reach the engine, and
// the only place a per-turn value can go is the per-turn input — the same reason
// Vesta's own chat prompt carries `[Time context: ...]` on the message rather than
// in the static system prompt. Two models are not comparable across that change and
// neither are two eval runs, which is what a version number is for.
//
// `compat.ts` compares `requiredRouterProtocolVersion` with EQUALITY rather than
// `>=`, so an older model on a newer router is as refused as the reverse. That is
// the intent: a router model trained without a temporal context in its prompt has
// no idea what the extra block is.
//
// WHAT VESTA DOES NOT DELEGATE
//
// Resolving the value. The host and the engine are given the reference instant so
// they can PROPOSE an absolute value; `lib/router/temporal.ts` then re-derives it
// from the same words with `lib/scheduling/parse.ts` and refuses a disagreement.
// Vesta owns scheduling semantics, and v3 does not move that ownership — it only
// makes the proposal possible. See `docs/router-temporal-rules.md`.
//
// A NOTE FOR RELEASE AUTHORS
//
// The worked example at `docs/router-model/examples/vesta-router-1.0.0.manifest.json`
// and the compatibility test fixtures still declare
// `requiredRouterProtocolVersion: 1`. They predate both bumps, no artifact exists
// that targets 2 or 3, and they were left alone deliberately: bumping them would
// have meant renumbering every fixture that uses a different number as its
// deliberately-mismatched value, which is churn that buys nothing.
//
// The consequence is real and is stated rather than hidden: **an example manifest
// copied verbatim would be refused by a real host**, with `protocol-unsupported`.
// The first real release manifest must declare **3**. See `docs/router-backends.md`
// §3, and the note in `docs/router-model-contract.md` §5.

/** The router IPC/envelope contract this build of Vesta speaks. */
export const ROUTER_PROTOCOL_VERSION = 3;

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
