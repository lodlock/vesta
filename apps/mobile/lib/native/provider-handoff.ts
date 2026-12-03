// Explicit provider handoff — TypeScript bridge to SystemActionsModule.
//
// Thin on purpose: the request shape, the keyguard/foreground policy and the error mapping
// live in LodnarbProviderHandoff.kt and lib/frontier-handoff. This file only carries values
// across and reports a missing native method as unavailable rather than guessing.

import { AppState, NativeEventEmitter, NativeModules, Platform } from "react-native";

const { SystemActionsModule } = NativeModules;

import type { NativeHandoffRequest, NativeLaunchResult } from "../frontier-handoff/native-request";

export interface HandoffDeviceState {
  keyguard: "locked" | "unlocked" | "unknown";
  /** LODNARB's own activity is resumed. Null when the bridge could not say. */
  foreground: boolean | null;
}

export type HandoffDeviceEvent = "user_present" | "screen_off";

const has = (name: string): boolean =>
  Platform.OS === "android" && !!SystemActionsModule && typeof SystemActionsModule[name] === "function";

export function nativeHandoffAvailable(): boolean {
  return has("launchProviderHandoff") && has("getHandoffDeviceState");
}

export async function launchNativeHandoff(req: NativeHandoffRequest): Promise<NativeLaunchResult> {
  if (!has("launchProviderHandoff")) {
    return { status: "bridge_error", preflight: null, errorClass: null, message: "launchProviderHandoff is not in this build" };
  }
  try {
    const r = await SystemActionsModule.launchProviderHandoff(req);
    return {
      status: typeof r?.status === "string" ? r.status : "bridge_error",
      preflight: r?.preflight === "resolvable" || r?.preflight === "unknown" ? r.preflight : null,
      errorClass: typeof r?.errorClass === "string" ? r.errorClass : null,
      message: typeof r?.message === "string" ? r.message : null,
    };
  } catch (err) {
    return { status: "bridge_error", preflight: null, errorClass: null, message: err instanceof Error ? err.message : String(err) };
  }
}

/** Never throws; an unreadable state is `unknown`/null, which callers treat as "not usable". */
export async function readHandoffDeviceState(): Promise<HandoffDeviceState> {
  if (!has("getHandoffDeviceState")) return { keyguard: "unknown", foreground: null };
  try {
    const r = await SystemActionsModule.getHandoffDeviceState();
    const keyguard = r?.keyguard === "locked" || r?.keyguard === "unlocked" ? r.keyguard : "unknown";
    return { keyguard, foreground: typeof r?.foreground === "boolean" ? r.foreground : null };
  } catch {
    return { keyguard: "unknown", foreground: null };
  }
}

/** Whether the app's UI is visible. Visibility only — never a lock signal. */
export function appIsActive(): boolean {
  return AppState.currentState === "active";
}

/**
 * Device hints (keyguard dismissed / screen off) and app foreground transitions. Hints only:
 * the listener must re-read state before acting on anything.
 */
export function subscribeHandoffDeviceEvents(
  onDevice: (e: HandoffDeviceEvent) => void,
  onForeground: () => void,
): () => void {
  const subs: { remove(): void }[] = [];
  if (has("addListener")) {
    try {
      const emitter = new NativeEventEmitter(SystemActionsModule);
      subs.push(emitter.addListener("lodnarbHandoffDevice", (e: unknown) => {
        if (e === "user_present" || e === "screen_off") onDevice(e);
      }));
    } catch (err) {
      console.warn("[provider-handoff] device events unavailable:", err);
    }
  }
  subs.push(AppState.addEventListener("change", (s) => {
    if (s === "active") onForeground();
  }));
  return () => subs.forEach((s) => s.remove());
}
