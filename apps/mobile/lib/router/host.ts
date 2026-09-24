// Does this build carry a router host at all?
//
// One question, one line, and its own module for two reasons that are both about
// the name of the thing underneath it.
//
// `lib/native/router-spike.ts` is the transport. It was named for a feasibility
// spike and is now the production router lane's only way to reach the `:router`
// process, which makes the filename a piece of historical debt rather than a
// description. Two consequences follow, and this module is the fix for both:
//
//   1. `lib/router-spike/__tests__/no-production-path.test.ts` fails any file
//      under `lib/orchestrator` that mentions `router-spike` — correctly, because
//      the orchestrator must not know which engine or which transport exists. A
//      test for the routing lane that had to mock the transport BY NAME would
//      have to break that rule, and the honest way out is not to relax the rule.
//   2. Renaming the transport is a larger change that touches the developer
//      screen, the Kotlin module name and the spike documentation. This is the
//      seam that lets the routing lane stop depending on the name in the
//      meantime.
//
// So: everything above this line asks `hostPresent()`, and only this file knows
// where the answer comes from.
//
// WHAT THIS IS NOT
//
// It is not "can the selected backend run". That question needs the host's state
// and an IPC round trip, and it lives on `RouterBackend.probe`. This one is about
// the APK and is a synchronous module lookup — which is what makes it safe to ask
// on every chat turn, before anything resolves a preference or opens a database.

import { isRouterAvailable } from "../native/router-spike";

/** True when this build has a router module to talk to. Synchronous and cheap. */
export function hostPresent(): boolean {
  return isRouterAvailable();
}
