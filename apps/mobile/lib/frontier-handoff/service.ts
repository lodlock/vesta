/**
 * The process's explicit-provider handoff service: one pending registry, the device ports,
 * and the entry points the orchestrator and chat store call.
 *
 * Device ports (lib/native/provider-handoff.ts → SystemActionsModule):
 *   launch            package-pinned SEND / PROCESS_TEXT / VIEW, validated again natively;
 *   lockState         `KeyguardManager.isKeyguardLocked()`: the keyguard is SHOWING;
 *   foregroundEligible LODNARB's own activity is resumed AND AppState is active. AppState is
 *                     visibility only, never a lock signal.
 * A bridge method that is missing or fails reads as unavailable / `unknown` / not eligible,
 * which fails closed. Device events (keyguard dismissed, screen off, app foregrounded) only
 * trigger `reevaluateHeldHandoffs`, which re-reads everything before acting.
 */

import {
  editProviderOverride,
  getEffectiveCatalog,
  readCustomProvider,
  updateCustomProvider,
} from "../frontier/catalog-store";
import { setTransportToggle } from "../frontier/overrides";
import type { EffectiveCatalog } from "../frontier/resolver";
import type { Language } from "../orchestrator/types";
import { getMessages } from "../storage/database";
import { mayBeProviderCommand, parseProviderCommand } from "./command";
import {
  awaitingFor,
  cancelAwaitingUser,
  cancelProviderHandoff,
  transferPendingOwner,
  confirmProviderHandoff,
  reevaluateHeld,
  requestProviderHandoff,
  type HandoffActor,
  type HandoffEnv,
  type HandoffPorts,
  type HandoffResult,
  type ReevaluationTrigger,
} from "./executor";
import { handoffMessage } from "./messages";
import { DEFAULT_FRESHNESS_POLICY, PendingHandoffRegistry, type FreshnessPolicy, type HandoffOrigin } from "./pending";
import { recordHandoffTrace } from "./trace";
import { launchOutcomeOf, toNativeRequest } from "./native-request";
import {
  appIsActive,
  launchNativeHandoff,
  nativeHandoffAvailable,
  readHandoffDeviceState,
  subscribeHandoffDeviceEvents,
} from "../native/provider-handoff";

// Pending ids only need to be unique within this process: the registry is process memory and
// a restart cancels everything in it. Start time + a counter is that, with no dependency.
const processTag = Date.now().toString(36);
let seq = 0;

export function deviceHandoffPorts(): HandoffPorts {
  return {
    now: () => Date.now(),
    newId: () => `handoff-${processTag}-${(++seq).toString(36)}`,
    catalog: () => getEffectiveCatalog(),
    launcherAvailable: () => nativeHandoffAvailable(),
    launch: async (intent) => {
      const req = toNativeRequest(intent);
      if (!req) return { kind: "invalid_request", error: "intent cannot be expressed as a native handoff request" };
      return launchOutcomeOf(await launchNativeHandoff(req));
    },
    lockState: async () => (await readHandoffDeviceState()).keyguard,
    foregroundEligible: async () => appIsActive() && (await readHandoffDeviceState()).foreground === true,
    originStillValid: async (o: HandoffOrigin) => {
      // A chat request is tied to its persisted user message; if that row is gone, the request
      // is gone. The assist surface keeps no message row, so there is nothing to re-check.
      if (o.surface === "assist") return true;
      if (!o.conversationId || !o.messageId) return false;
      return (await getMessages(o.conversationId)).some((m) => m.id === o.messageId);
    },
  };
}

let ports: HandoffPorts = deviceHandoffPorts();
let registry = new PendingHandoffRegistry();
let freshness: FreshnessPolicy = DEFAULT_FRESHNESS_POLICY;

const env = (lang: Language): HandoffEnv => ({ ports, registry, freshness, lang });

/** Test seam: replace the ports/registry/policy. Returns a restore function. */
export function __setHandoffServiceForTests(o: { ports?: HandoffPorts; registry?: PendingHandoffRegistry;
  freshness?: FreshnessPolicy }): () => void {
  const prev = { ports, registry, freshness };
  ports = o.ports ?? ports;
  registry = o.registry ?? new PendingHandoffRegistry();
  freshness = o.freshness ?? freshness;
  return () => {
    ({ ports, registry, freshness } = prev);
  };
}

/**
 * The deterministic layer. Null = not an explicit provider command (including an unknown
 * name), and the utterance continues down the ordinary pipeline untouched. Anything else is
 * this turn's complete answer — it never reaches a model.
 */
export async function tryExplicitProviderHandoff(text: string, lang: Language, origin: HandoffOrigin): Promise<HandoffResult | null> {
  if (!mayBeProviderCommand(text)) return null;
  let cat: EffectiveCatalog;
  try {
    cat = await ports.catalog();
  } catch (err) {
    // The utterance has the shape of a provider command and the catalog that would say whether
    // it is one cannot be read. Answer deterministically rather than handing "Ask ChatGPT …" to
    // a local model that might play along.
    console.warn("[frontier-handoff] provider catalog unreadable:", err);
    recordHandoffTrace({ at: ports.now(), event: "command_refused", pendingId: null, providerId: null, transportId: null,
      detail: { reason: "catalog_unavailable" } });
    return {
      status: "catalog_unavailable",
      message: handoffMessage("catalog_unavailable", { providerName: null, capability: null, payload: null, facts: null,
        candidates: [] }, lang),
      pendingId: null, awaitingConfirmation: false, origin, providerId: null, transportId: null, capability: null,
    };
  }
  const cmd = parseProviderCommand(text, cat);
  if (!cmd) return null;
  return requestProviderHandoff(cmd, cat, origin, env(lang));
}

/**
 * Whether `text` is an explicit provider command, with nothing created or launched. An
 * unreadable catalog answers true: a command-shaped utterance is then treated as one (the
 * stricter reading), exactly as {@link tryExplicitProviderHandoff} refuses to pass it on.
 */
export async function isExplicitProviderCommand(text: string): Promise<boolean> {
  if (!mayBeProviderCommand(text)) return false;
  try {
    return parseProviderCommand(text, await ports.catalog()) !== null;
  } catch {
    return true;
  }
}

export function confirmHandoff(id: string, actor: HandoffActor, lang: Language): Promise<HandoffResult> {
  return confirmProviderHandoff(id, actor, env(lang));
}

export function cancelHandoff(id: string, actor: HandoffActor, lang: Language): HandoffResult {
  return cancelProviderHandoff(id, actor, env(lang));
}

export function cancelHandoffsAwaitingUser(owner: HandoffActor): number {
  return cancelAwaitingUser(owner, env("en"));
}

export function attachHandoffPrompt(pendingId: string, messageId: string): void {
  registry.attachPrompt(pendingId, messageId);
}

/** Moves an assistant-owned question to the conversation Open chat created for it. */
export function transferHandoffToChat(pendingId: string, from: HandoffActor, to: HandoffOrigin,
  promptMessageId: string): boolean {
  return transferPendingOwner(pendingId, from, to, promptMessageId, env("en"));
}

/** The open handoff question of a conversation, so reopening it shows Confirm/Cancel again. */
export function openHandoffQuestionFor(owner: HandoffActor): { pendingId: string; promptMessageId: string } | null {
  const r = awaitingFor(owner, env("en"));
  return r && r.promptMessageId ? { pendingId: r.id, promptMessageId: r.promptMessageId } : null;
}

/**
 * "Don't ask again for this handoff": writes the SAME catalog policy the Frontier providers
 * screen edits — `requireConfirmation = disabled` for this provider's transport (an override of a
 * shipped record, or the user-created record itself) — then confirms this request. No second
 * preference exists, and nothing global changes: other transports keep their own setting.
 */
export async function confirmHandoffAndStopAsking(id: string, actor: HandoffActor, lang: Language): Promise<HandoffResult> {
  const rec = registry.get(id);
  if (!rec || rec.origin.surface !== actor.surface || rec.origin.conversationId !== actor.conversationId) {
    return confirmHandoff(id, actor, lang); // reports not_pending / not_owner, changes nothing
  }
  const custom = await readCustomProvider(rec.providerId);
  if (custom) {
    await updateCustomProvider({ ...custom, transports: custom.transports.map((t) =>
      t.id === rec.transportId ? { ...t, requireConfirmation: false } : t) });
  } else {
    await editProviderOverride(rec.providerId, (p) => setTransportToggle(p, rec.transportId, "requireConfirmation", "disabled"));
  }
  recordHandoffTrace({ at: ports.now(), event: "confirmation_policy_changed", pendingId: id, providerId: rec.providerId,
    transportId: rec.transportId, detail: { requireConfirmation: false, source: "dont_ask_again", scope: "transport" } });
  return confirmHandoff(id, actor, lang);
}

type SettledListener = (results: readonly HandoffResult[]) => void;
const listeners = new Set<SettledListener>();

/** Who wants to hear what happened to held requests after a re-evaluation (the chat store). */
export function onHeldHandoffsSettled(l: SettledListener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * A hint that the device may be usable again. Re-reads keyguard and foreground state, then
 * decides each held request once. Never itself a reason to launch.
 */
export async function reevaluateHeldHandoffs(trigger: ReevaluationTrigger, lang: Language): Promise<readonly HandoffResult[]> {
  const results = await reevaluateHeld(env(lang), trigger);
  if (results.length) for (const l of listeners) l(results);
  return results;
}

let unsubscribeDevice: (() => void) | null = null;

/**
 * Starts listening for device hints for the life of this JS runtime. Idempotent. The native
 * receiver is context-registered while the process lives; nothing wakes a dead process, and a
 * dead process has no pending requests to wake for.
 */
export function installHandoffDeviceObservers(lang: () => Language): void {
  if (unsubscribeDevice) return;
  try {
    unsubscribeDevice = subscribeHandoffDeviceEvents(
      (e) => {
        // Only while a request is actually held for the device (BUGS #115). Every screen
        // broadcast used to be recorded, which filled the 60-entry trace with screen_off lines
        // and evicted the handoff entries it exists to keep. With nothing held, a broadcast
        // decides nothing, so there is nothing to record.
        if (registry.list(["awaiting_device"]).length > 0) {
          recordHandoffTrace({ at: ports.now(), event: "device_event", pendingId: null, providerId: null,
            transportId: null, detail: { event: e } });
        }
        if (e === "user_present") void reevaluateHeldHandoffs("user_present", lang());
      },
      () => void reevaluateHeldHandoffs("foreground", lang()),
    );
  } catch (err) {
    console.warn("[frontier-handoff] device observers unavailable:", err);
  }
}
