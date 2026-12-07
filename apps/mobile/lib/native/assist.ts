// The system-assistant bridge.
//
// LODNARB is a ROLE_ASSISTANT candidate because it handles ACTION_ASSIST (see
// LodnarbVoiceActivity + plugins/with-system-actions.js). When the assistant
// gesture fires, the native side runs the system recognizer and leaves the
// transcript in an in-process holder; this module is how JS picks it up.
//
// The transcript never travels through an Intent extra or the `lodnarb://` deep
// link: those are reachable from outside the app, and an assistant turn is
// ACTED ON rather than pre-filled. `consumeAssistRequest` clears as it reads,
// so one invocation runs one action.

import { BackHandler, NativeModules, NativeEventEmitter, Platform } from "react-native";

const { SystemActionsModule } = NativeModules;

function available(): boolean {
  return (
    Platform.OS === "android" &&
    !!SystemActionsModule &&
    typeof SystemActionsModule.consumeAssistRequest === "function"
  );
}

/** One assistant invocation: what was said, and which invocation it is. */
export interface AssistRequest {
  text: string;
  /**
   * Monotonic per-process invocation id from the native bridge. It becomes the
   * assistant session id, so everything a turn owns — the surface, the TTS
   * utterance, the persistence record — can be checked against the invocation
   * that is actually live.
   */
  invocationId: number;
  /**
   * Opaque owner token from the native invocation contract (LodnarbAssistInvocations.kt): it
   * names the MainActivity instance this invocation owns. Null on a native build without the
   * contract. It authorizes nothing; it only says which Activity Done may close.
   */
  token: string | null;
}

/** The pending assistant invocation, or null. Reading it clears it. */
export async function consumeAssistRequest(): Promise<AssistRequest | null> {
  if (!available()) return null;
  try {
    const raw = await SystemActionsModule.consumeAssistRequest();
    if (!raw || typeof raw.text !== "string" || !raw.text) return null;
    return {
      text: raw.text,
      invocationId: Number(raw.invocationId) || 0,
      token: typeof raw.token === "string" && raw.token ? raw.token : null,
    };
  } catch {
    return null;
  }
}

/** Fires when the assistant hands over a transcript while the app is running. */
export function onAssistRequest(handler: () => void): () => void {
  if (!available()) return () => {};
  const emitter = new NativeEventEmitter(SystemActionsModule);
  const sub = emitter.addListener("lodnarbAssist", handler);
  return () => sub.remove();
}

// ── Invocation ownership ──────────────────────────────────────────────────────
//
// Each invocation's token binds the MainActivity instance showing it (new, or the singleTask
// instance re-intented). Ending and handing over go through the token, so a callback that
// belongs to an earlier invocation can neither close nor modify the instance a newer one, or
// the user's own launch, now owns.

/** How {@link finishAssistInvocation} ended the invocation. */
export type AssistFinishOutcome =
  | "finished" // its instance (created for the assistant) was finished
  | "moved_back" // its instance has hosted the full app; the task was moved back
  | "deferred" // no instance yet; its arrival will be dismissed before it is shown
  | "stale" // already ended, superseded or handed to the app: nothing was touched
  | "not_owner" // the user opened the app over it: ended, the app left alone
  | "unknown" // never issued in this process
  | "unavailable"; // no native contract, or the call failed

/** Done, timeout, Back, Cancel: end this invocation and close only what it owns. */
export async function finishAssistInvocation(token: string): Promise<AssistFinishOutcome> {
  if (!available() || typeof SystemActionsModule.finishAssistInvocation !== "function") {
    return "unavailable";
  }
  try {
    return (await SystemActionsModule.finishAssistInvocation(token)) as AssistFinishOutcome;
  } catch {
    return "unavailable";
  }
}

export type AssistTransferOutcome = "transferred" | "stale" | "unknown" | "unavailable";

/**
 * Open chat: the full app owns this invocation's Activity from now on, so no dismissal still
 * pending for it can close the chat. Anything but "transferred" means ownership could not be
 * established, and the caller must fail closed.
 */
export async function transferAssistInvocation(token: string): Promise<AssistTransferOutcome> {
  if (!available() || typeof SystemActionsModule.transferAssistInvocation !== "function") {
    return "unavailable";
  }
  try {
    return (await SystemActionsModule.transferAssistInvocation(token)) as AssistTransferOutcome;
  } catch {
    return "unavailable";
  }
}

/**
 * What the most recently arrived MainActivity instance is for (AssistInvocationCore.LaunchState).
 * Only `app` is a verified ordinary entry:
 * - `assistant`: bound to live invocation `token`, already handed to JS;
 * - `pending`: bound to live invocation `token`, still unread in the bridge;
 * - `app`: the full app, as the user's own entry;
 * - `ended`: dismissed, or its invocation is over — native is closing it;
 * - `unknown`: the instance is gone and was not dismissed — nothing can be established;
 * - `none`: no arrival recorded in this process (the Activity hooks never ran: legacy gate).
 * `awaiting`: the live invocation bound to no instance yet, whose arrival is still to come.
 */
export interface AssistLaunch {
  state: "assistant" | "pending" | "app" | "ended" | "unknown" | "none";
  token: string | null;
  awaiting?: string | null;
}

const LAUNCH_STATES: ReadonlySet<string> = new Set(["assistant", "pending", "app", "ended", "unknown", "none"]);

const tokenField = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** For a newly mounted root's launch gate. Null when the native contract is absent. */
export async function getAssistLaunch(): Promise<AssistLaunch | null> {
  if (!available() || typeof SystemActionsModule.getAssistLaunch !== "function") return null;
  try {
    const raw = await SystemActionsModule.getAssistLaunch();
    const state = raw?.state;
    if (typeof state !== "string" || !LAUNCH_STATES.has(state)) return null;
    const token = tokenField(raw.token);
    const awaiting = tokenField(raw.awaiting);
    // A bound state without its token cannot be checked against anything. The contract is
    // present, so it is not the legacy gate either (that would end the live session): unknown.
    if ((state === "assistant" || state === "pending") && token === null) {
      return { state: "unknown", token: null, awaiting };
    }
    return { state: state as AssistLaunch["state"], token, awaiting };
  } catch {
    return null;
  }
}

/**
 * The user left the Activity showing a live invocation (onUserLeaveHint: Home, Recents, an app
 * they opened). LODNARB's own action intents raise none. The handler gets that invocation's token.
 * The ABSENCE of this signal proves nothing about the user staying.
 */
export function onAssistUserLeave(handler: (token: string) => void): () => void {
  if (!available()) return () => {};
  const emitter = new NativeEventEmitter(SystemActionsModule);
  const sub = emitter.addListener("lodnarbAssistUserLeave", (token: unknown) => {
    if (typeof token === "string" && token) handler(token);
  });
  return () => sub.remove();
}

/** Re-opens the recognizer for a follow-up turn, routed back through assist. */
export async function startAssistCapture(): Promise<void> {
  if (!available() || typeof SystemActionsModule.startAssistCapture !== "function") {
    return;
  }
  await SystemActionsModule.startAssistCapture();
}

export async function isDefaultAssistant(): Promise<boolean> {
  if (!available() || typeof SystemActionsModule.isDefaultAssistant !== "function") {
    return false;
  }
  try {
    return await SystemActionsModule.isDefaultAssistant();
  } catch {
    return false;
  }
}

/**
 * Finishes LODNARB's activity so the user lands back where they were. LEGACY: only for an
 * invocation without an owner token (a native build without the contract); otherwise
 * {@link finishAssistInvocation}, which closes only what the invocation owns.
 *
 * Called after the assistant has said its piece. It is not a dismissal of the
 * overlay state — the store does that — it is leaving the screen entirely.
 */
export function finishAssistantActivity(): void {
  if (!available() || typeof SystemActionsModule.finishAssistantActivity !== "function") {
    return;
  }
  try {
    SystemActionsModule.finishAssistantActivity();
  } catch {
    // No activity to finish; the user has already moved on.
  }
}

/**
 * LEGACY backstop (no owner token) when {@link finishAssistantActivity} did not take the app
 * out of the foreground: the platform's own default Back. The generated MainActivity moves its task back on
 * Android ≤ 11; on 12+ the system moves a launcher-rooted task back and finishes any other root
 * (a task the assistant created). A no-op while MainActivity is paused: RN clears the back
 * handler in onHostPause. No new native surface; it reports nothing and never shows the app.
 */
export function moveAssistantTaskToBack(): void {
  if (Platform.OS !== "android") return;
  try {
    BackHandler.exitApp();
  } catch {
    // Nothing in front to move.
  }
}

/** When this process started, for the startup breakdown. Null when unknown. */
export async function getProcessStartMillis(): Promise<number | null> {
  if (!available() || typeof SystemActionsModule.getProcessStartMillis !== "function") {
    return null;
  }
  try {
    return (await SystemActionsModule.getProcessStartMillis()) ?? null;
  } catch {
    return null;
  }
}

export type AssistantSettingsOutcome =
  | "settings" // the system assistant setting is up (ROLE_ASSISTANT is not requestable; BUGS #100)
  | "no-activity" // LODNARB has no foreground Activity to host it
  | "unavailable"; // no assistant setting reachable at all

/**
 * Opens the system setting where the user picks the digital assistant, whether
 * or not LODNARB holds the role now; the role itself is {@link isDefaultAssistant}.
 * Never sets it — the choice is the user's, made in a system screen.
 */
export async function openAssistantSettings(): Promise<AssistantSettingsOutcome> {
  if (!available() || typeof SystemActionsModule.openAssistantSettings !== "function") {
    return "unavailable";
  }
  return (await SystemActionsModule.openAssistantSettings()) as AssistantSettingsOutcome;
}
