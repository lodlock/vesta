// The runner port, on a device: `routeRequest`, bound to one backend.
//
// Four lines of substance, and the four lines are the point. The harness runs the
// PRODUCTION routing path - the same `routeRequest` a chat turn would use, the
// same screen, the same normalization - with the backend pinned instead of read
// from the persisted preference. Nothing about an eval run is a special path, so
// nothing measured here is a measurement of the harness.
//
// `backend` is passed explicitly for exactly that reason. `routeRequest` with no
// opinion reads the user's stored choice, which would make an A/B depend on what
// the Settings control happened to say when the run started.
//
// Separated from `run.ts` because importing it pulls in the native transport, and
// the harness itself must stay testable with no device.

import { mintRouterDeveloperBypass } from "../router/developer-bypass";
import { routeRequest } from "../router/route";
import type { Language } from "../orchestrator/types";
import type { RouterBackendId } from "../router/types";
import type { RouterEvalRunner } from "./run";

/** The eval runner's pass past the chat session gate. Never handed to anything else. */
const DEVICE_EVAL_BYPASS = mintRouterDeveloperBypass("router-device-eval");

/** A runner that routes through one named backend, on this device. */
export function deviceRouterEvalRunner(
  backend: RouterBackendId,
  lang: Language = "en",
): RouterEvalRunner {
  return (text, temporal) =>
    // `includeRawOutput` is deliberately not set. See the header of `run.ts`.
    //
    // `temporal` is the CASE's frozen context, passed straight through. Nothing here
    // reads a clock, so a corpus with a Thursday reference is asked on a Thursday
    // whatever day the run happens on — which is what makes the same-weekday rule
    // measurable at all.
    //
    // The developer bypass: an eval measures the host as the developer prepared it,
    // not the chat session gate — the same behaviour it had before the gate existed.
    routeRequest({ text, temporal }, { backend, lang, developerBypass: DEVICE_EVAL_BYPASS });
}
