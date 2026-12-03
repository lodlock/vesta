// The lock-screen assistant surface — TypeScript bridge to SystemActionsModule.
//
// Carries values only. What may be shown is decided in lib/lockscreen/locked-turn.ts; the
// panel itself is LodnarbVoiceActivity, and LodnarbLockAssist.kt drops anything addressed to an
// invocation that is not the surface's own. A missing native method means "no surface": the
// claim fails, so no lock-screen turn runs.

import { NativeModules, Platform } from "react-native";
import type { LockedOutcome } from "../lockscreen/locked-turn";

const { SystemActionsModule } = NativeModules;

const has = (name: string): boolean =>
  Platform.OS === "android" && !!SystemActionsModule && typeof SystemActionsModule[name] === "function";

export async function claimLockedTurn(invocationId: number): Promise<boolean> {
  if (!has("claimLockedTurn")) return false;
  try {
    return (await SystemActionsModule.claimLockedTurn(invocationId)) === true;
  } catch {
    return false;
  }
}

export function presentLockedOutcome(invocationId: number, outcome: LockedOutcome): void {
  if (!has("presentLockedOutcome")) return;
  try {
    SystemActionsModule.presentLockedOutcome(invocationId, JSON.stringify(outcome));
  } catch {
    // The surface is gone; there is nobody to show it to.
  }
}
