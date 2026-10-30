/**
 * The native wire shape of a handoff, both directions. Pure.
 *
 * Out: the closed `HandoffIntent` becomes a request the native side re-validates. The action
 * travels as a wire KIND (send / process_text / view), never as an action string, so no other
 * Android action can be expressed even by a caller that skips the planner.
 *
 * In: a native status becomes a `LaunchOutcome` with the distinctions the executor reports:
 * configured (the plan exists), preflight-resolvable (`resolvable` / `unknown`; package
 * visibility can hide a target, so `unknown` never blocks), launch attempted, and accepted by
 * Android (`started`). Acceptance is not a provider answer.
 */

import { ANDROID_INTENT_ACTIONS, type AndroidIntentAction } from "../frontier/types";
import { EXTRA_PROCESS_TEXT, EXTRA_TEXT, type HandoffIntent } from "./plan";

export type NativeHandoffKind = "send" | "process_text" | "view";

export interface NativeHandoffRequest {
  kind: NativeHandoffKind;
  packageName: string;
  mimeType: string | null;
  text: string | null;
  uri: string | null;
}

export type NativeLaunchStatus =
  | "started"
  | "activity_not_found"
  | "security_exception"
  | "invalid_request"
  | "keyguard_locked"
  | "keyguard_unknown"
  | "not_foreground"
  | "launch_failed"
  /** The JS↔native call itself failed, or the method is missing. */
  | "bridge_error";

export interface NativeLaunchResult {
  status: NativeLaunchStatus;
  preflight: "resolvable" | "unknown" | null;
  errorClass: string | null;
  message: string | null;
}

export type Preflight = "resolvable" | "unknown" | null;

/** What the launcher reports to the executor. */
export type LaunchOutcome =
  | { readonly kind: "launched"; readonly preflight: Preflight }
  | { readonly kind: "activity_not_found"; readonly preflight: Preflight; readonly error: string | null }
  | { readonly kind: "security_rejected"; readonly preflight: Preflight; readonly error: string | null }
  | { readonly kind: "invalid_request"; readonly error: string | null }
  /** Refused by the device policy at the last moment: not attempted, so it can be held. */
  | { readonly kind: "blocked"; readonly reason: "keyguard_locked" | "keyguard_unknown" | "not_foreground" }
  | { readonly kind: "failed"; readonly preflight: Preflight; readonly errorClass: string | null; readonly error: string | null };

const KIND_BY_ACTION: Readonly<Record<AndroidIntentAction, NativeHandoffKind>> = {
  [ANDROID_INTENT_ACTIONS.SEND]: "send",
  [ANDROID_INTENT_ACTIONS.PROCESS_TEXT]: "process_text",
  [ANDROID_INTENT_ACTIONS.VIEW]: "view",
};

const EXTRA_BY_KIND: Readonly<Partial<Record<NativeHandoffKind, string>>> = {
  send: EXTRA_TEXT,
  process_text: EXTRA_PROCESS_TEXT,
};

/** Null when the intent is not one the native side could carry faithfully. */
export function toNativeRequest(i: HandoffIntent): NativeHandoffRequest | null {
  const kind = (KIND_BY_ACTION as Record<string, NativeHandoffKind | undefined>)[i.action];
  if (!kind || !i.packageName) return null;
  if (kind === "view") {
    if (!i.dataUri || i.textExtra || i.mimeType) return null;
    return { kind, packageName: i.packageName, mimeType: null, text: null, uri: i.dataUri };
  }
  // The native side chooses the extra from the kind; the intent must agree with that choice.
  if (!i.textExtra || i.textExtra.key !== EXTRA_BY_KIND[kind] || i.mimeType !== "text/plain" || i.dataUri) return null;
  return { kind, packageName: i.packageName, mimeType: i.mimeType, text: i.textExtra.value, uri: null };
}

export function launchOutcomeOf(r: NativeLaunchResult): LaunchOutcome {
  switch (r.status) {
    case "started": return { kind: "launched", preflight: r.preflight };
    case "activity_not_found": return { kind: "activity_not_found", preflight: r.preflight, error: r.message };
    case "security_exception": return { kind: "security_rejected", preflight: r.preflight, error: r.message };
    case "invalid_request": return { kind: "invalid_request", error: r.message };
    case "keyguard_locked":
    case "keyguard_unknown":
    case "not_foreground": return { kind: "blocked", reason: r.status };
    case "launch_failed":
    case "bridge_error":
    default:
      return { kind: "failed", preflight: r.preflight, errorClass: r.errorClass ?? r.status, error: r.message };
  }
}
