/**
 * The generic EXPLICIT-PROVIDER handoff executor.
 *
 *   explicit command (parsed) → effective provider → deterministic transport selection
 *     → package-pinned intent plan → executor availability → confirmation policy
 *     → lock-state policy → launch
 *
 * One path for every provider: nothing here branches on a provider id. All device effects go
 * through `HandoffPorts`, so the state machine is testable and the native side is a seam.
 *
 * What a result means, and does not:
 *   `launched` = LODNARB handed the request to the provider's app. It does NOT mean the provider
 *   answered, accepted the prompt, or that the user is signed in. A consumer-app handoff has no
 *   response channel; nothing here pretends otherwise.
 *
 * Authority: this is a LODNARB capability reached only from the deterministic layer for an
 * utterance the USER typed. It is not in the tool registry, the dispatcher or the router's
 * tool surface, so no model or router output can reach it. The intent it builds is the closed
 * `HandoffIntent` shape — a catalog record cannot widen it.
 *
 * Confirmation is the transport's EFFECTIVE `requireConfirmation` policy, nothing else: a fact
 * such as `submission: auto_submit` is shown to the user in the confirmation, and never forces
 * or skips one. The global `confirm_destructive_actions` setting is about device actions and is
 * not consulted here.
 */

import { factValue } from "../frontier/facts";
import { getEffectiveProvider, type EffectiveCatalog, type EffectiveProvider, type EffectiveTransport } from "../frontier/resolver";
import { TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY, type HandoffCapabilityId } from "../frontier/types";
import type { Language } from "../orchestrator/types";
import type { ParsedProviderCommand } from "./command";
import { handoffMessage, type HandoffFacts, type HandoffStatus } from "./messages";
import {
  AWAITING_USER,
  HELD,
  freshnessOf,
  type FreshnessPolicy,
  type HandoffOrigin,
  type PendingHandoff,
  type PendingHandoffRegistry,
  type PendingState,
} from "./pending";
import { intentTargetKey, planHandoffIntent, selectTransport, type HandoffIntent, type HandoffPlan, type PlanResult } from "./plan";
import { recordHandoffTrace, type TraceValue } from "./trace";
import type { LaunchOutcome } from "./native-request";
import { atLeast, resolveLockPolicy } from "../lockscreen/policy";

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** `unknown` is a real answer: it is never read as "unlocked". */
export type LockState = "locked" | "unlocked" | "unknown";

export type { LaunchOutcome };

export interface HandoffPorts {
  now(): number;
  newId(): string;
  catalog(): Promise<EffectiveCatalog>;
  /** Whether this build can launch a handoff intent at all. */
  launcherAvailable(): boolean;
  launch(intent: HandoffIntent): Promise<LaunchOutcome>;
  /** Whether the keyguard is SHOWING (`KeyguardManager.isKeyguardLocked()`). */
  lockState(): Promise<LockState>;
  /**
   * Whether LODNARB is in a state where Android lets it bring another app forward: its own UI
   * visible and resumed. False when unknown. Never inferred from lock state, and never forced.
   */
  foregroundEligible(): Promise<boolean>;
  /** Whether the request's originating message still exists. */
  originStillValid(origin: HandoffOrigin): Promise<boolean>;
}

export interface HandoffEnv {
  readonly ports: HandoffPorts;
  readonly registry: PendingHandoffRegistry;
  readonly freshness: FreshnessPolicy;
  readonly lang: Language;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface HandoffResult {
  readonly status: HandoffStatus;
  /** What LODNARB tells the user. */
  readonly message: string;
  readonly pendingId: string | null;
  /** True only when a live pending record is waiting for THIS user's yes/no. */
  readonly awaitingConfirmation: boolean;
  readonly origin: HandoffOrigin | null;
  readonly providerId: string | null;
  readonly transportId: string | null;
  readonly capability: HandoffCapabilityId | null;
}

interface Subject {
  readonly provider: EffectiveProvider | null;
  readonly transport: EffectiveTransport | null;
  readonly capability: HandoffCapabilityId | null;
}

const NO_SUBJECT: Subject = { provider: null, transport: null, capability: null };

function factsOf(t: EffectiveTransport | null): HandoffFacts | null {
  if (!t) return null;
  return {
    submission: factValue(t.facts.submission.fact) ?? null,
    prompt: factValue(t.facts.prompt.fact) ?? null,
    account: factValue(t.facts.account.fact) ?? null,
  };
}

function result(
  env: HandoffEnv,
  status: HandoffStatus,
  s: Subject,
  extra: { pending?: PendingHandoff | null; origin?: HandoffOrigin | null; candidates?: readonly string[];
    payload?: string | null; providerId?: string | null } = {},
): HandoffResult {
  const pending = extra.pending ?? null;
  const awaiting = !!pending && AWAITING_USER.includes(pending.state)
    && (status === "confirmation_required" || status === "reconfirmation_required");
  return {
    status,
    message: handoffMessage(status, {
      providerName: s.provider?.displayName.value ?? pending?.providerName ?? extra.providerId ?? null,
      capability: s.capability ?? pending?.capability ?? null,
      payload: extra.payload ?? null,
      facts: factsOf(s.transport),
      candidates: extra.candidates ?? [],
    }, env.lang),
    pendingId: pending?.id ?? null,
    awaitingConfirmation: awaiting,
    origin: pending?.origin ?? extra.origin ?? null,
    providerId: s.provider?.id ?? pending?.providerId ?? extra.providerId ?? null,
    transportId: s.transport?.id ?? pending?.transportId ?? null,
    capability: s.capability ?? pending?.capability ?? null,
  };
}

type TraceSubject = PendingHandoff | { pendingId?: string | null; providerId?: string | null; transportId?: string | null };

function trace(event: Parameters<typeof recordHandoffTrace>[0]["event"], env: HandoffEnv,
  who: TraceSubject, detail: Record<string, TraceValue> = {}): void {
  recordHandoffTrace({
    at: env.ports.now(),
    event,
    pendingId: "id" in who ? who.id : who.pendingId ?? null,
    providerId: who.providerId ?? null,
    transportId: who.transportId ?? null,
    detail,
  });
}

const sameOwner = (a: HandoffOrigin, b: Pick<HandoffOrigin, "surface" | "conversationId">) =>
  a.surface === b.surface && a.conversationId === b.conversationId;

function planStatus(p: Exclude<PlanResult, { kind: "planned" }>): HandoffStatus {
  return p.kind === "target_not_configured" ? "target_not_configured" : "transport_unsupported";
}

// ---------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------

/** Held records past the freshness window can never launch; they are expired on every entry. */
export function expireStale(env: HandoffEnv): PendingHandoff[] {
  const now = env.ports.now();
  const expired: PendingHandoff[] = [];
  for (const r of env.registry.list(HELD)) {
    const done = freshnessOf(r.createdAt, now, env.freshness) === "expired"
      ? env.registry.transition(r.id, HELD, "expired", now) : null;
    if (done) {
      trace("expired", env, r, { from: r.state, ageMs: now - r.createdAt });
      expired.push(done);
    }
  }
  return expired;
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/**
 * A freshly parsed command. Validates against `cat` and either refuses, asks for
 * confirmation (holding a pending record), or proceeds to dispatch.
 */
export async function requestProviderHandoff(
  cmd: ParsedProviderCommand,
  cat: EffectiveCatalog,
  origin: HandoffOrigin,
  env: HandoffEnv,
): Promise<HandoffResult> {
  expireStale(env);
  const found = cmd.providerId ? getEffectiveProvider(cat, cmd.providerId) : null;
  const provider = found?.kind === "found" ? found.value : null;
  const subject: Subject = { provider, transport: null, capability: cmd.capability };

  if (cmd.kind === "refused") {
    trace("command_refused", env, { providerId: cmd.providerId }, { reason: cmd.reason, capability: cmd.capability,
      candidates: cmd.candidates.join(",") || null });
    const status: HandoffStatus = cmd.reason === "invalid_provider" ? "provider_invalid" : cmd.reason;
    return result(env, status, subject, { origin, candidates: cmd.candidates, providerId: cmd.providerId });
  }
  trace("command_parsed", env, { providerId: cmd.providerId }, { syntax: cmd.syntax, capability: cmd.capability,
    payloadChars: cmd.payload?.length ?? 0 });
  if (!provider) {
    return result(env, "provider_invalid", subject, { origin, providerId: cmd.providerId });
  }

  const sel = selectTransport(provider, cmd.capability);
  if (sel.kind !== "selected") {
    const status: HandoffStatus =
      sel.kind === "provider_blocked"
        ? sel.blockedBy.some((b) => b.code === "override_unreadable") ? "provider_invalid" : "provider_disabled"
        : sel.kind === "no_eligible_transport" ? "transport_disabled"
        : sel.kind;
    trace("selection_refused", env, { providerId: provider.id }, { reason: sel.kind,
      blockedBy: "blockedBy" in sel ? sel.blockedBy.map((b) => b.code).join(",") : null,
      candidates: sel.kind === "ambiguous_transport" ? sel.candidates.join(",") : null });
    return result(env, status, subject, { origin, candidates: sel.kind === "ambiguous_transport" ? sel.candidates : [] });
  }
  const transport = sel.transport;
  const s: Subject = { ...subject, transport };
  trace("transport_selected", env, { providerId: provider.id, transportId: transport.id }, {
    rule: sel.rule, preferenceOrigin: sel.preferenceOrigin, kind: transport.kind,
    action: transport.intent?.action ?? null, catalogVersion: cat.catalogVersion });

  const planned = planHandoffIntent(provider, transport, cmd.capability, cmd.payload);
  if (planned.kind !== "planned") {
    trace("plan_refused", env, { providerId: provider.id, transportId: transport.id },
      { reason: planned.kind, detail: planned.kind === "transport_unsupported" ? planned.detail : planned.missing });
    return result(env, planStatus(planned), s, { origin });
  }

  if (!env.ports.launcherAvailable()) {
    trace("handoff_unavailable", env, { providerId: provider.id, transportId: transport.id }, { reason: "no_native_launcher" });
    return result(env, "handoff_unavailable", s, { origin });
  }

  const policy = transport.policy.requireConfirmation;
  const policyDetail = { requireConfirmation: policy.effective, policyOrigin: policy.origin, override: policy.override };
  // Both surfaces show the first confirmation (chat: the bubble's Confirm/Cancel; assistant:
  // the overlay's confirm step). Only a LATER prompt — a reconfirmation after unlock, or a
  // policy that changed while held — needs chat, which can show it after the fact.

  const now = env.ports.now();
  const rec = env.registry.create({
    id: env.ports.newId(),
    origin,
    providerId: provider.id,
    providerName: provider.displayName.value,
    transportId: transport.id,
    capability: cmd.capability,
    payload: cmd.payload,
    payloadChars: cmd.payload?.length ?? 0,
    targetKey: intentTargetKey(planned.plan.intent),
    createdAt: now,
    state: policy.effective ? "awaiting_confirmation" : "validating",
    confirmation: policy.effective ? "required" : "waived",
  });
  if (policy.effective) {
    trace("confirmation_requested", env, { pendingId: rec.id, providerId: provider.id, transportId: transport.id }, policyDetail);
    return result(env, "confirmation_required", s, { pending: rec });
  }
  trace("confirmation_waived", env, { pendingId: rec.id, providerId: provider.id, transportId: transport.id }, policyDetail);
  return dispatchClaimed(rec, env, cat);
}

// ---------------------------------------------------------------------------
// Dispatch (of a record this path has claimed: state `validating`)
// ---------------------------------------------------------------------------

function finish(env: HandoffEnv, rec: PendingHandoff, to: PendingState, status: HandoffStatus, s: Subject,
  detail: Record<string, TraceValue> = {}): HandoffResult {
  const done = env.registry.transition(rec.id, ["validating", "launching"], to, env.ports.now()) ?? rec;
  if (to === "cancelled") trace("cancelled", env, rec, { during: rec.state });
  else if (to === "refused") trace("revalidation_refused", env, rec, { reason: status, ...detail });
  return result(env, status, s, { pending: done });
}

async function dispatchClaimed(claimed: PendingHandoff, env: HandoffEnv, knownCat?: EffectiveCatalog): Promise<HandoffResult> {
  const id = claimed.id;
  const current = () => env.registry.get(id) ?? claimed;
  let s: Subject = { ...NO_SUBJECT, capability: claimed.capability };

  // Re-read everything: a pending request may have waited minutes, and the provider, transport
  // or user policy may have changed. Nothing is re-selected — a different transport than the
  // one the user was shown is a refusal, never a quiet substitute.
  let cat: EffectiveCatalog;
  try {
    cat = knownCat ?? await env.ports.catalog();
  } catch {
    return finish(env, current(), "refused", "catalog_unavailable", s);
  }
  if (!(await env.ports.originStillValid(claimed.origin))) {
    return finish(env, current(), "refused", "origin_invalid", s);
  }
  const found = getEffectiveProvider(cat, claimed.providerId);
  if (found.kind !== "found") return finish(env, current(), "refused", found.kind === "invalid" ? "provider_invalid" : "changed_while_pending", s);
  const provider = found.value;
  s = { ...s, provider };
  const transport = provider.transports.find((t) => t.id === claimed.transportId);
  if (!transport || !TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY[claimed.capability].includes(transport.kind)) {
    return finish(env, current(), "refused", "changed_while_pending", s);
  }
  s = { ...s, transport };
  const blocks = provider.eligibility.blockedBy.map((b) => b.code);
  if (blocks.includes("override_unreadable")) return finish(env, current(), "refused", "provider_invalid", s);
  if (blocks.includes("provider_disabled")) return finish(env, current(), "refused", "provider_disabled", s);
  if (!transport.eligibility.eligible) {
    return finish(env, current(), "refused", "transport_disabled", s,
      { blockedBy: transport.eligibility.blockedBy.map((b) => b.code).join(",") });
  }
  const planned = planHandoffIntent(provider, transport, claimed.capability, current().payload);
  if (planned.kind !== "planned") return finish(env, current(), "refused", planStatus(planned), s);
  if (intentTargetKey(planned.plan.intent) !== claimed.targetKey) {
    return finish(env, current(), "refused", "changed_while_pending", s, { reason: "target_changed" });
  }
  const plan: HandoffPlan = planned.plan;

  // A request that went ahead without confirmation must ask if the user has since turned
  // confirmation on. One that the user already confirmed stays confirmed.
  const policy = transport.policy.requireConfirmation;
  if (policy.effective && current().confirmation === "waived") {
    if (claimed.origin.surface !== "chat") {
      return finish(env, current(), "refused", "confirmation_unsupported_on_surface", s);
    }
    const back = env.registry.transition(id, ["validating"], "awaiting_confirmation", env.ports.now(), { confirmation: "required" });
    trace("confirmation_requested", env, claimed, { requireConfirmation: true, policyOrigin: policy.origin,
      override: policy.override, reason: "policy_changed_while_pending" });
    return result(env, "confirmation_required", s, { pending: back ?? current() });
  }

  if (current().cancelRequested) return finish(env, current(), "cancelled", "cancelled", s);

  let lock: LockState;
  try {
    lock = await env.ports.lockState();
  } catch {
    lock = "unknown";
  }
  // Launching another app is the `provider_handoff` lock capability, whose FLOOR is
  // defer_until_unlock: no user or catalog choice can permit an external launch while the
  // keyguard shows (a transport's `lockScreenEligible` override no longer can — the native
  // launcher refuses it anyway). Held here, revalidated and dispatched once after unlock.
  const lockSensitive = atLeast(resolveLockPolicy("provider_handoff").policy, "defer_until_unlock");
  if (lockSensitive && lock === "locked") return hold(env, id, claimed, s, "pending_unlock", { lock });
  if (lockSensitive && lock === "unknown") {
    trace("lock_state_unavailable", env, claimed, { lockPolicy: "defer_until_unlock" });
    return finish(env, current(), "refused", "lock_state_unavailable", s);
  }
  // Even an unlocked device is not permission to pull another app over whatever the user is
  // doing: only LODNARB's own visible, resumed UI may hand off. Otherwise the request waits for the
  // next legitimate foreground (or expires) — a background launch is never forced.
  let foreground = false;
  try {
    foreground = await env.ports.foregroundEligible();
  } catch {
    foreground = false;
  }
  trace("foreground_eligibility", env, claimed, { foreground, lock });
  if (!foreground) return hold(env, id, claimed, s, "pending_foreground", { lock, foreground });
  if (current().cancelRequested) return finish(env, current(), "cancelled", "cancelled", s);

  // The claim that makes a second dispatch impossible: only one path moves validating → launching.
  const launching = env.registry.transition(id, ["validating"], "launching", env.ports.now());
  if (!launching) return result(env, "not_pending", s, { pending: current() });
  trace("dispatch_attempted", env, claimed, { action: plan.intent.action, packageName: plan.intent.packageName,
    packageSource: plan.packageSource, packageOrigin: plan.packageOrigin, carriesPayload: plan.carriesPayload,
    payloadChars: claimed.payloadChars, lock, foreground });

  let outcome: LaunchOutcome;
  try {
    outcome = await env.ports.launch(plan.intent);
  } catch (err) {
    outcome = { kind: "failed", preflight: null, errorClass: "port_threw", error: err instanceof Error ? err.message : String(err) };
  }
  const response = factValue(transport.facts.response.fact) ?? null;
  const now = env.ports.now();
  const base = { configured: true, preflight: "preflight" in outcome ? outcome.preflight : null };
  switch (outcome.kind) {
    case "launched": {
      const done = env.registry.transition(id, ["launching"], "launched", now) ?? current();
      trace("launch_result", env, claimed, { ...base, native: "started", accepted: true, responseChannel: response });
      return result(env, "launched", s, { pending: done });
    }
    case "blocked": {
      // The native side re-checked and refused before attempting anything: hold, or fail closed.
      trace("launch_result", env, claimed, { ...base, native: outcome.reason, accepted: false, attempted: false });
      if (outcome.reason === "keyguard_unknown") {
        const done = env.registry.transition(id, ["launching"], "refused", now) ?? current();
        return result(env, "lock_state_unavailable", s, { pending: done });
      }
      const held = env.registry.transition(id, ["launching"], "awaiting_device", now) ?? current();
      return result(env, outcome.reason === "keyguard_locked" ? "pending_unlock" : "pending_foreground", s, { pending: held });
    }
    default: {
      const done = env.registry.transition(id, ["launching"], "failed", now) ?? current();
      const status: HandoffStatus = outcome.kind === "activity_not_found" ? "app_unavailable"
        : outcome.kind === "security_rejected" ? "launch_rejected"
        : outcome.kind === "invalid_request" ? "transport_unsupported"
        : "launch_failed";
      trace("launch_result", env, claimed, { ...base, native: outcome.kind, accepted: false,
        errorClass: outcome.kind === "failed" ? outcome.errorClass : null, error: outcome.error });
      return result(env, status, s, { pending: done });
    }
  }
}

/** Back to held: the request stays LODNARB's, undispatched, until the device is usable. */
function hold(env: HandoffEnv, id: string, claimed: PendingHandoff, s: Subject,
  status: "pending_unlock" | "pending_foreground", detail: Record<string, TraceValue>): HandoffResult {
  const held = env.registry.transition(id, ["validating"], "awaiting_device", env.ports.now());
  trace(status === "pending_unlock" ? "lock_blocked" : "foreground_blocked", env, claimed, detail);
  return result(env, status, s, { pending: held ?? env.registry.get(id) ?? claimed });
}

// ---------------------------------------------------------------------------
// User answers
// ---------------------------------------------------------------------------

export type HandoffActor = Pick<HandoffOrigin, "surface" | "conversationId">;

/** The user said yes to a pending confirmation or reconfirmation. */
export async function confirmProviderHandoff(id: string, actor: HandoffActor, env: HandoffEnv): Promise<HandoffResult> {
  expireStale(env);
  const rec = env.registry.get(id);
  if (!rec) return result(env, "not_pending", NO_SUBJECT);
  if (!sameOwner(rec.origin, actor)) return result(env, "not_owner", NO_SUBJECT);
  if (rec.state === "expired") return result(env, "expired", NO_SUBJECT, { pending: rec });
  if (!AWAITING_USER.includes(rec.state)) return result(env, "not_pending", NO_SUBJECT, { pending: rec });
  const claimed = env.registry.transition(id, AWAITING_USER, "validating", env.ports.now(), { confirmation: "accepted" });
  if (!claimed) return result(env, "not_pending", NO_SUBJECT, { pending: rec });
  trace("confirmation_accepted", env, rec, { reconfirmation: rec.state === "awaiting_reconfirmation" });
  return dispatchClaimed(claimed, env);
}

/** The user said no — or moved on. Cancel means cancel: a held request never launches after it. */
export function cancelProviderHandoff(id: string, actor: HandoffActor, env: HandoffEnv): HandoffResult {
  const rec = env.registry.get(id);
  if (!rec) return result(env, "not_pending", NO_SUBJECT);
  if (!sameOwner(rec.origin, actor)) return result(env, "not_owner", NO_SUBJECT);
  const now = env.ports.now();
  if (HELD.includes(rec.state)) {
    const done = env.registry.transition(id, HELD, "cancelled", now);
    trace("cancelled", env, rec, { during: rec.state });
    return result(env, "cancelled", NO_SUBJECT, { pending: done ?? rec });
  }
  if (rec.state === "validating") {
    // Claimed by a path still checking catalog/lock: it reads this flag before it can launch.
    env.registry.requestCancel(id, now);
    return result(env, "cancelled", NO_SUBJECT, { pending: env.registry.get(id) ?? rec });
  }
  return result(env, "not_pending", NO_SUBJECT, { pending: rec });
}

/**
 * Re-owns a request still held (waiting for the user's yes/no, or confirmed and waiting for the
 * device): an assistant or lock-screen turn continued in a conversation. Owner-checked, and a
 * no-op for anything already claimed or terminal.
 */
export function transferPendingOwner(id: string, from: HandoffActor, to: HandoffOrigin, promptMessageId: string,
  env: HandoffEnv): boolean {
  const moved = env.registry.reassign(id, from, to, promptMessageId, env.ports.now());
  if (moved) trace("owner_transferred", env, moved, { fromSurface: from.surface, toSurface: to.surface });
  return !!moved;
}

/** The question `owner` still owes an answer to, if any (most recent first). */
export function awaitingFor(owner: HandoffActor, env: HandoffEnv): PendingHandoff | null {
  const mine = env.registry.list(AWAITING_USER).filter((r) => sameOwner(r.origin, owner));
  return mine.length ? mine[mine.length - 1] : null;
}

/**
 * Cancels every request in `owner`'s conversation still waiting for a yes/no. Called when the
 * user leaves or deletes that conversation, so its question can never be answered from
 * somewhere else. A request the user already confirmed and that is only held for unlock is
 * not cancelled by navigation.
 */
export function cancelAwaitingUser(owner: HandoffActor, env: HandoffEnv): number {
  let n = 0;
  for (const r of env.registry.list(AWAITING_USER)) {
    if (sameOwner(r.origin, owner) && env.registry.transition(r.id, AWAITING_USER, "cancelled", env.ports.now())) {
      trace("cancelled", env, r, { during: r.state, reason: "conversation_left" });
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Unlock
// ---------------------------------------------------------------------------

export type ReevaluationTrigger = "user_present" | "foreground" | "manual";

/**
 * Something suggests the device may be usable again (keyguard dismissed, LODNARB foregrounded).
 * That is a HINT, never authority: the keyguard and LODNARB's foreground state are re-read here,
 * and if either says no, every held request simply stays held (or expires by age).
 *
 * When usable, each held request is decided ONCE, by age:
 *   fresh     → revalidated (catalog, policy, origin) and dispatched;
 *   reconfirm → the user is asked again ("Do you still want me to send this?");
 *   expired   → discarded.
 * The record's own state transition is the guard, so duplicate events cannot dispatch twice.
 */
export async function reevaluateHeld(env: HandoffEnv, trigger: ReevaluationTrigger): Promise<HandoffResult[]> {
  const out: HandoffResult[] = expireStale(env).map((r) => result(env, "expired", NO_SUBJECT, { pending: r }));
  const held = env.registry.list(["awaiting_device"]);
  if (!held.length) return out;

  let lock: LockState = "unknown";
  let foreground = false;
  try { lock = await env.ports.lockState(); } catch { lock = "unknown"; }
  try { foreground = await env.ports.foregroundEligible(); } catch { foreground = false; }
  trace("device_reevaluation", env, {}, { trigger, lock, foreground, held: held.length });
  if (lock !== "unlocked" || !foreground) return out;

  for (const r of env.registry.list(["awaiting_device"])) {
    const now = env.ports.now();
    const f = freshnessOf(r.createdAt, now, env.freshness);
    trace("freshness", env, r, { freshness: f, ageMs: now - r.createdAt, trigger });
    if (f === "fresh") {
      const claimed = env.registry.transition(r.id, ["awaiting_device"], "validating", now);
      if (claimed) out.push(await dispatchClaimed(claimed, env));
    } else if (f === "reconfirm" && r.origin.surface === "chat") {
      const asked = env.registry.transition(r.id, ["awaiting_device"], "awaiting_reconfirmation", now);
      if (asked) {
        trace("reconfirmation_requested", env, r);
        out.push(result(env, "reconfirmation_required", { ...NO_SUBJECT, capability: r.capability,
          ...(await subjectFor(r, env)) }, { pending: asked, payload: r.payload }));
      }
    } else {
      // Too old, or a surface with no way to ask again.
      const done = env.registry.transition(r.id, ["awaiting_device"], "expired", now);
      if (done) {
        trace("expired", env, r, { from: "awaiting_device", freshness: f });
        out.push(result(env, "expired", NO_SUBJECT, { pending: done }));
      }
    }
  }
  return out;
}

/** Provider/transport for a message only; no decision is taken from it. */
async function subjectFor(r: PendingHandoff, env: HandoffEnv): Promise<Partial<Subject>> {
  try {
    const f = getEffectiveProvider(await env.ports.catalog(), r.providerId);
    if (f.kind !== "found") return {};
    return { provider: f.value, transport: f.value.transports.find((t) => t.id === r.transportId) ?? null };
  } catch {
    return {};
  }
}