/**
 * Lock-screen policy: what an action may do while the device keyguard is showing. Pure.
 *
 * Four questions, kept apart because they have different answers for the same action:
 *
 *   may execute while locked        a timer: yes. A message to a contact: no.
 *   may disclose its result         world time: yes. Calendar contents: not in full.
 *   may launch another app          never while the keyguard shows — LODNARB does not rely on
 *                                   Android holding an external intent behind the lock screen
 *   requires a credential unlock    LODNARB's chats, settings, private records
 *
 * They resolve to one of four policies, ordered from least to most restrictive:
 *
 *   allow_locked            execute; the lock-screen surface shows and speaks the result
 *   allow_locked_redacted   execute; the lock-screen surface shows only a fixed status line
 *                           ("Done.", "Your answer is ready.") and the result itself is
 *                           revealed only after the user unlocks
 *   defer_until_unlock      hold it (LODNARB-owned), revalidate and continue after unlock; the
 *                           user is not made to unlock now
 *   require_unlock          nothing runs until the user's own unlock succeeds; a cancelled
 *                           unlock runs nothing
 *
 * Every capability declares a DEFAULT, a FLOOR and the policies LODNARB actually IMPLEMENTS for
 * it. The floor is a hard requirement of the capability itself (or of Android): a user override
 * may make an action stricter, or relax it down to — never past — the floor. A stored choice
 * that is not implemented for the capability resolves to the next stricter one that is, so a
 * setting can never claim a behaviour that does not exist. An unknown or unreadable override
 * changes nothing.
 *
 * The policy is resolved from LODNARB's own classification of the tool being dispatched
 * ({@link lockAdmission}), at the dispatch boundary. Nothing a model writes can choose it.
 * The lock-screen surface and its turn runner: LodnarbVoiceActivity and ./locked-turn.ts.
 */

import type { Language } from "../orchestrator/types";

export const LOCK_POLICIES = ["allow_locked", "allow_locked_redacted", "defer_until_unlock", "require_unlock"] as const;
export type LockPolicy = (typeof LOCK_POLICIES)[number];

const STRICTNESS: Readonly<Record<LockPolicy, number>> = {
  allow_locked: 0,
  allow_locked_redacted: 1,
  defer_until_unlock: 2,
  require_unlock: 3,
};

export const stricter = (a: LockPolicy, b: LockPolicy): LockPolicy => (STRICTNESS[a] >= STRICTNESS[b] ? a : b);
export const atLeast = (p: LockPolicy, floor: LockPolicy): boolean => STRICTNESS[p] >= STRICTNESS[floor];

export const LOCK_CAPABILITIES = [
  "timers_alarms",
  "general_questions",
  "provider_handoff",
  "private_actions",
  "lodnarb_app",
] as const;
export type LockCapabilityId = (typeof LOCK_CAPABILITIES)[number];

export interface LockCapabilitySpec {
  readonly default: LockPolicy;
  /** The least restrictive policy this capability can ever have. Not user-editable. */
  readonly floor: LockPolicy;
  /** The policies the runtime implements for this capability. Settings offers no others. */
  readonly supported: readonly LockPolicy[];
  readonly why: string;
}

export const LOCK_CAPABILITY_SPECS: Readonly<Record<LockCapabilityId, LockCapabilitySpec>> = {
  timers_alarms: {
    default: "allow_locked", floor: "allow_locked",
    // No deferred device action: a timer set minutes late is a different timer.
    supported: ["allow_locked", "allow_locked_redacted", "require_unlock"],
    why: "Arms a clock action on this device; reveals nothing private.",
  },
  general_questions: {
    default: "allow_locked_redacted", floor: "allow_locked",
    supported: ["allow_locked", "allow_locked_redacted", "require_unlock"],
    why: "Answered one-shot, without chat history, memories or documents. By default the answer is shown only after unlock.",
  },
  provider_handoff: {
    default: "defer_until_unlock", floor: "defer_until_unlock",
    supported: ["defer_until_unlock", "require_unlock"],
    why: "Launches another app. Never while the keyguard shows; LODNARB holds the request instead.",
  },
  private_actions: {
    default: "require_unlock", floor: "require_unlock", supported: ["require_unlock"],
    why: "Messages, calls, contacts, calendar, reminders, documents: personal data or someone else.",
  },
  lodnarb_app: {
    default: "require_unlock", floor: "require_unlock", supported: ["require_unlock"],
    why: "Chats, settings, memories and credentials are the whole app.",
  },
};

/**
 * Action Registry tools → lock capability. Classified CONSERVATIVELY: only tools whose
 * lock-screen behaviour is plainly harmless are listed; anything else — including any tool
 * added later and not listed here — is `private_actions`, which requires unlock.
 */
const CAPABILITY_BY_TOOL: Readonly<Record<string, LockCapabilityId>> = {
  set_timer: "timers_alarms",
  set_alarm: "timers_alarms",
  get_time: "general_questions",
  general_chat: "general_questions",
};

export function lockCapabilityForTool(tool: string): LockCapabilityId {
  return Object.prototype.hasOwnProperty.call(CAPABILITY_BY_TOOL, tool) ? CAPABILITY_BY_TOOL[tool] : "private_actions";
}

/** The user's choices, keyed by capability. Absence means "the default". */
export type LockOverrides = Readonly<Partial<Record<LockCapabilityId, LockPolicy>>>;

export interface ResolvedLockPolicy {
  readonly capability: LockCapabilityId;
  readonly policy: LockPolicy;
  readonly origin: "default" | "user";
  /** The user asked for something less restrictive than the floor; the floor won. */
  readonly clampedToFloor: boolean;
}

/** The least strict implemented policy at or above `p` (require_unlock is always implemented). */
function implementedAtOrAbove(capability: LockCapabilityId, p: LockPolicy): LockPolicy {
  const supported = LOCK_CAPABILITY_SPECS[capability].supported;
  return LOCK_POLICIES.find((q) => atLeast(q, p) && supported.includes(q)) ?? "require_unlock";
}

export function resolveLockPolicy(capability: LockCapabilityId, overrides: LockOverrides = {}): ResolvedLockPolicy {
  const spec = LOCK_CAPABILITY_SPECS[capability];
  const asked = overrides[capability];
  if (asked === undefined) return { capability, policy: spec.default, origin: "default", clampedToFloor: false };
  const floored = stricter(asked, spec.floor);
  return { capability, policy: implementedAtOrAbove(capability, floored), origin: "user", clampedToFloor: floored !== asked };
}

/** The choices a settings screen may offer: implemented, and at or above the floor. */
export function allowedPolicies(capability: LockCapabilityId): readonly LockPolicy[] {
  const spec = LOCK_CAPABILITY_SPECS[capability];
  return LOCK_POLICIES.filter((p) => atLeast(p, spec.floor) && spec.supported.includes(p));
}

/** Policies under which an action executes while the keyguard shows. */
export const runsWhileLocked = (p: LockPolicy): boolean => p === "allow_locked" || p === "allow_locked_redacted";

/**
 * A turn running on the lock-screen surface. Its presence on a dispatch is what makes the
 * dispatcher ask {@link lockAdmission}; the overrides are the user's stored choices, read by
 * LODNARB — never by, or from, a model.
 */
export interface LockGate {
  readonly overrides: LockOverrides;
}

/** Why a locked turn could not do something here, and what it needs instead. */
export interface LockEscalation {
  readonly capability: LockCapabilityId;
  readonly policy: LockPolicy;
  /** The tool that was refused, when it was a tool. */
  readonly tool: string | null;
}

export type LockAdmission =
  | { readonly executable: true; readonly resolved: ResolvedLockPolicy }
  | { readonly executable: false; readonly escalation: LockEscalation };

/**
 * May this Action Registry tool execute while the keyguard shows? From LODNARB's own
 * classification of the tool and the user's choices only. A tool not in the table — including
 * one added later — is `private_actions`, which never executes locked.
 */
export function lockAdmission(tool: string, gate: LockGate): LockAdmission {
  const resolved = resolveLockPolicy(lockCapabilityForTool(tool), gate.overrides);
  if (runsWhileLocked(resolved.policy)) return { executable: true, resolved };
  return { executable: false, escalation: { capability: resolved.capability, policy: resolved.policy, tool } };
}

/** The dispatcher's sentence when the lock policy stops a tool. Nothing ran. */
export function lockRefusalMessage(lang: Language): string {
  return lang === "it" ? "Sblocca il telefono per continuare." : "Unlock your phone to continue.";
}

/**
 * Parses the stored overrides (config key {@link LOCK_OVERRIDES_KEY}). Unknown capabilities,
 * unknown policies and malformed JSON are dropped — and dropping an override can only return
 * a capability to its default, never past its floor, so failure is never a relaxation.
 */
export function parseLockOverrides(raw: string | null): LockOverrides {
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Partial<Record<LockCapabilityId, LockPolicy>> = {};
  for (const [k, p] of Object.entries(v as Record<string, unknown>)) {
    if ((LOCK_CAPABILITIES as readonly string[]).includes(k) && (LOCK_POLICIES as readonly unknown[]).includes(p)) {
      out[k as LockCapabilityId] = p as LockPolicy;
    }
  }
  return out;
}

export const LOCK_OVERRIDES_KEY = "lockscreen_policy_overrides";

/** Sets (or, with null, clears) one choice. Refuses a choice below the floor or not implemented. */
export function withLockOverride(current: LockOverrides, capability: LockCapabilityId, policy: LockPolicy | null): LockOverrides {
  const next: Partial<Record<LockCapabilityId, LockPolicy>> = { ...current };
  if (policy === null) {
    delete next[capability];
    return next;
  }
  if (!atLeast(policy, LOCK_CAPABILITY_SPECS[capability].floor)) {
    throw new Error(`${capability} cannot be ${policy}: its floor is ${LOCK_CAPABILITY_SPECS[capability].floor}`);
  }
  if (!LOCK_CAPABILITY_SPECS[capability].supported.includes(policy)) {
    throw new Error(`${capability} cannot be ${policy}: not implemented for it`);
  }
  next[capability] = policy;
  return next;
}
