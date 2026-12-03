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
// THE SESSION CAPABILITY
//
// This module claims the transport's session capability at load, once per JS
// runtime, and is the only file allowed to (an AST boundary test). It is what lets
// its restart and its host-control preparation not count as foreign mutations,
// and it is what `prepareRouterSession` demands — so nothing but this coordinator
// can start a preparation.
//
// The ports are the existing ones plus host control: the SQLite slot store, the
// transport's status (now with the service's host-control identity) and its
// foreign-mutation count, this build's host description, and the exact prompt and
// tool bytes from the same tables the contract digests were computed from.

import { LODNARB_APP_VERSION } from "../build/app-version";
import {
  bindRouter,
  claimRouterSessionCapability,
  isRouterAvailable,
  killRouter,
  prepareRouterSession,
  routerForeignMutationCount,
  routerHostControlPresent,
  routerStatus,
} from "../native/router-spike";
import { readHostControl } from "../router/host-control";
import { canonicalRouterSystemPrompt } from "../router/inference-identity";
import { getPreferredRouterBackend } from "../router/preference";
import { routerEngineSystemPrompt } from "../router/registry";
import { setRouterSessionGate } from "../router/session-gate";
import { ROUTER_ERRORS, explain } from "../router-spike/errors";
import { hostedRouterEngines, routerHostForThisBuild } from "./host";
import {
  createRouterSessionCoordinator,
  type RouterHostControlPort,
  type RouterHostSnapshot,
} from "./session";
import { sqliteRouterSlotStore } from "./sqlite-store";
import { canonicalRouterToolSurface } from "./tool-surface";

const SESSION = claimRouterSessionCapability();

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
    hostControlVersion: status.hostControlVersion,
    hostControl: readHostControl(router?.hostControl),
  };
}

/**
 * Restart and preparation, attributed to the session.
 *
 * Restart is kill-and-respawn, as it always was: Needle has no unload, so process
 * death is the unload primitive. The kill is best-effort and the rebind is not; a
 * kill whose death could not be confirmed is caught later, because the host core
 * refuses to prepare a process that still holds Needle weights, and a recreated
 * service instance has a new identity either way.
 */
const control: RouterHostControlPort = {
  present: routerHostControlPresent,
  async restart(): Promise<void> {
    await killRouter(SESSION).catch(() => undefined);
    const bound = await bindRouter(SESSION);
    if (bound.code !== ROUTER_ERRORS.OK) {
      throw new Error(bound.error ?? explain(bound.code) ?? bound.code);
    }
  },
  async prepare(request) {
    const reply = await prepareRouterSession(request, SESSION);
    return {
      code: reply.code,
      error: reply.error,
      requestId: typeof reply.requestId === "string" ? reply.requestId : null,
      hostControl: readHostControl(reply.hostControl),
    };
  },
};

export const deviceRouterSession = createRouterSessionCoordinator({
  present: isRouterAvailable,
  slots: sqliteRouterSlotStore,
  control,
  inferenceInput: (engine) => {
    const systemPrompt = canonicalRouterSystemPrompt(routerEngineSystemPrompt(engine));
    return systemPrompt === null ? null : { systemPrompt, toolsJson: canonicalRouterToolSurface() };
  },
  status: hostSnapshot,
  foreignMutations: routerForeignMutationCount,
  host: (engine, hosted) =>
    routerHostForThisBuild({
      vestaVersion: LODNARB_APP_VERSION,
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
