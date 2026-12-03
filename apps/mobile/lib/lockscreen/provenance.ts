/**
 * Where an assistant message came from when it was NOT produced in the conversation that holds
 * it: a lock-screen turn, or an assistant-overlay turn, that the user continued with Open chat.
 * Pure.
 *
 * The turn had already run — the model already answered, the timer was already set, the
 * provider request was already held — before any conversation existed. Open chat only WRITES
 * that down; nothing is generated or executed again. This record is what lets the conversation
 * say so, instead of looking like a turn that ran at the moment the chat was opened:
 *
 *   invokedAt / completedAt   when the turn really ran (the messages carry these timestamps)
 *   continuedAt               when Open chat wrote it (nothing ran then)
 *   capability / lockPolicy   the lock policy the turn ran under
 *   executedWhileLocked       read from the keyguard when the turn started; null = not recorded
 *   producer                  the model run, the deterministic layer, the tool and its receipt,
 *                             or the provider request that is still held
 *
 * A sibling of `content` (Message.turnOrigin), persisted in `messages.turn_origin`
 * (migration 17). Like `generation`, nothing that builds a prompt reads it.
 */

import type { LockCapabilityId, LockPolicy } from "./policy";

export const TURN_ORIGIN_VERSION = 1;

export type LockScreenProducer =
  /** The one-shot model. Its run (model, backend, timings) is the message's `generation`. */
  | { readonly kind: "model"; readonly modelName?: string; readonly backendLabel?: string }
  /** LODNARB's deterministic layer (world time) — no model ran. */
  | { readonly kind: "deterministic" }
  /** An Action Registry tool that already executed. The receipt is what was dispatched. */
  | {
      readonly kind: "tool";
      readonly tool: string;
      readonly success: boolean;
      readonly executedAt: number;
      readonly parameters: Readonly<Record<string, unknown>>;
    }
  /** An explicit provider request. Not executed here; the SAME pending request moved with it. */
  | { readonly kind: "handoff"; readonly pendingId: string; readonly status: string };

export interface LockScreenTurnOrigin {
  readonly v: number;
  readonly origin: "lockscreen_assist";
  readonly invocationId: number;
  readonly invokedAt: number;
  readonly completedAt: number;
  readonly continuedAt: number;
  readonly capability: LockCapabilityId;
  readonly lockPolicy: LockPolicy;
  readonly executedWhileLocked: boolean | null;
  /** Always true: the result existed before the conversation did. */
  readonly alreadyProduced: true;
  readonly producer: LockScreenProducer;
}

/**
 * An assistant-overlay turn (the system assistant button, unlocked) that Open chat wrote down.
 * The same "already produced" record as a lock-screen turn, without the lock fields: no lock
 * policy applied, so none is recorded rather than one being invented.
 */
export interface AssistOverlayTurnOrigin {
  readonly v: number;
  readonly origin: "assist_overlay";
  /** The assistant session (the native invocation id when the bridge gave one). */
  readonly invocationId: number;
  readonly invokedAt: number;
  readonly completedAt: number;
  readonly continuedAt: number;
  /** Always true: the result existed before the conversation did. */
  readonly alreadyProduced: true;
  readonly producer: LockScreenProducer;
}

export type TurnOrigin = LockScreenTurnOrigin | AssistOverlayTurnOrigin;

const ORIGINS: readonly TurnOrigin["origin"][] = ["lockscreen_assist", "assist_overlay"];

export function serializeTurnOrigin(o: TurnOrigin): string {
  return JSON.stringify(o);
}

/** A stored record, or null for NULL, corrupt JSON or an envelope this build does not know. */
export function parseTurnOrigin(raw: string | null | undefined): TurnOrigin | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object") return null;
    const o = v as TurnOrigin;
    if (o.v !== TURN_ORIGIN_VERSION || !ORIGINS.includes(o.origin)) return null;
    if (typeof o.invocationId !== "number" || typeof o.invokedAt !== "number") return null;
    if (!o.producer || typeof o.producer !== "object") return null;
    return o;
  } catch {
    return null;
  }
}
