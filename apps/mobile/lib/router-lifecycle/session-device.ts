// The router session coordinator, on a device — and the one place it is wired.
//
// This module is the designated boundary between the app and the router lifecycle.
// `app/_layout.tsx` calls `installDeviceRouterSessionGate()` once; that registers
// the coordinator as `lib/router`'s session gate, which is what every chat turn's
// `routeRequest` asks before it sends anything. Registering loads nothing: there is
// no warm-up here, and in this phase nothing in production calls `prepare`, so a
// router build's chat turns are refused as `not-prepared` and escalate to the chat
// model exactly as they did when the host was never bound — now with a reason that
// says why. `lib/router-model/__tests__/not-wired.test.ts` holds that this is the
// only file outside the lifecycle that the app may reach it through.
//
// The ports are the existing ones: the SQLite slot store, the device engine loader
// with its host calls attributed to the session, the transport's status and its
// foreign-mutation count, and this build's host description.

import { VESTA_APP_VERSION } from "../build/app-version";
import { isRouterAvailable, routerForeignMutationCount, routerStatus } from "../native/router-spike";
import { getPreferredRouterBackend } from "../router/preference";
import { setRouterSessionGate } from "../router/session-gate";
import { deviceRouterEngineLoader } from "./device-loader";
import { hostedRouterEngines, routerHostForThisBuild } from "./host";
import { createRouterSessionCoordinator, type RouterHostSnapshot } from "./session";
import { sqliteRouterSlotStore } from "./sqlite-store";

/** The `:router` process's own report, reduced to what a session is checked against. */
async function hostSnapshot(): Promise<RouterHostSnapshot | null> {
  const status = await routerStatus();
  if (!status) return null;
  const router = status.router;
  return {
    hostedEngines: status.hostedEngines,
    // The pid the PROCESS reported over IPC, the same source as a completion's
    // `routerPid` — not the client's cached view of the binding.
    routerPid: router?.pid ?? null,
    engine: status.engine,
    modelLoaded: router?.modelLoaded === true,
    modelPath: router?.modelPath ?? null,
    initialized: router?.initialized === true,
  };
}

export const deviceRouterSession = createRouterSessionCoordinator({
  present: isRouterAvailable,
  slots: sqliteRouterSlotStore,
  loader: deviceRouterEngineLoader({ origin: "session" }),
  status: hostSnapshot,
  foreignMutations: routerForeignMutationCount,
  host: (engine, hosted) =>
    routerHostForThisBuild({
      vestaVersion: VESTA_APP_VERSION,
      engines: hostedRouterEngines(hosted),
      inference: { engine },
    }),
  selected: getPreferredRouterBackend,
  now: () => new Date().toISOString(),
});

/** Makes the device coordinator the gate every routed chat turn passes. Loads nothing. */
export function installDeviceRouterSessionGate(): void {
  setRouterSessionGate(deviceRouterSession);
}
