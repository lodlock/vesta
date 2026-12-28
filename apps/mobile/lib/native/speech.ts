// Android system text-to-speech, for the assistant and for Play in the chat.
//
// The system engine — no cloud voice, no bundled voice, nothing leaving the
// device. Whatever the user has set as their TTS engine speaks.
//
// `speak` resolves when the utterance ENDS (finished, interrupted or failed),
// which is what lets the assistant wait for its confirmation to be heard before
// dismissing itself instead of guessing a delay. It never rejects on a missing
// engine: speech is an enhancement and the text is on screen regardless.

import { NativeModules, Platform } from "react-native";
import { useSpeechState } from "./speech-state";

const { SystemActionsModule } = NativeModules;

export type SpeechOutcome = "done" | "stopped" | "error" | "unavailable";

function available(): boolean {
  return (
    Platform.OS === "android" &&
    !!SystemActionsModule &&
    typeof SystemActionsModule.speak === "function"
  );
}

export function canSpeak(): boolean {
  return available();
}

export async function speak(text: string, language: string): Promise<SpeechOutcome> {
  return speakFrom(text, language, 0);
}

/** Names the reading in progress: only the latest one may change the state. */
let reading = 0;

async function speakFrom(text: string, language: string, offset: number): Promise<SpeechOutcome> {
  const rest = text.slice(offset);
  if (!available() || !rest.trim()) return "unavailable";
  const mine = ++reading;
  useSpeechState.setState({ status: "playing", text, language, offset });
  let outcome: SpeechOutcome;
  try {
    outcome = (await SystemActionsModule.speak(rest, language)) as SpeechOutcome;
  } catch {
    outcome = "error";
  }
  if (mine === reading) useSpeechState.setState({ status: "idle", offset: 0 });
  return outcome;
}

/**
 * Pauses at the word being read. The `speak` in progress resolves as "stopped", so an assistant
 * waiting for it is not held up; continuing is a new reading of the rest. An engine that does
 * not report its position continues from the start of the text.
 */
export async function pauseSpeaking(): Promise<void> {
  const { status, offset } = useSpeechState.getState();
  if (status !== "playing" || !available() || typeof SystemActionsModule.pauseSpeaking !== "function") return;
  const mine = ++reading;
  useSpeechState.setState({ status: "paused" });
  const reached = await Promise.resolve(SystemActionsModule.pauseSpeaking()).catch(() => 0);
  if (mine === reading) useSpeechState.setState({ offset: offset + (Number(reached) || 0) });
}

/** Continues a paused reading. */
export async function resumeSpeaking(): Promise<SpeechOutcome> {
  const { status, text, language, offset } = useSpeechState.getState();
  return status === "paused" ? speakFrom(text, language, offset) : "unavailable";
}

/** Cuts speech off. Safe to call when nothing is playing. */
export function stopSpeaking(): void {
  reading += 1;
  useSpeechState.setState({ status: "idle", offset: 0 });
  if (!available() || typeof SystemActionsModule.stopSpeaking !== "function") return;
  try {
    SystemActionsModule.stopSpeaking();
  } catch {
    // Nothing to stop, or no engine — either way there is nothing to report.
  }
}

/**
 * #141: whether the sleep/wake button may silence the next spoken answer. The native side arms
 * it only while LODNARB's own window keeps the screen on, so an automatic screen-off never
 * silences anything. A build without the native method simply never silences.
 */
export function setSpeechPowerButtonSilences(enabled: boolean): void {
  if (!available() || typeof SystemActionsModule.setSpeechPowerButtonSilences !== "function") return;
  try {
    SystemActionsModule.setSpeechPowerButtonSilences(enabled);
  } catch {
    // No native support: the button does what Android does by default.
  }
}
