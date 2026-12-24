// What may silence a spoken assistant answer (BUGS.md #141; owner, 24 December 2026).
//
//   Open chat     keeps the answer playing by default, so moving from the card to the chat is
//                 smooth. A setting makes Open chat stop it instead.
//   Sleep/wake    off by default. When on, pressing the button while an answer is spoken
//                 silences it without opening the app. The native guard arms only while
//                 LODNARB's own window keeps the screen on during the answer, so the screen
//                 timing out by itself can never be taken for a press; with the screen already
//                 off, or on the headless lock-screen turn, nothing is armed and nothing is
//                 silenced. Off by default because it is not yet confirmed on a phone.
//
// Done, Back and a new invocation still stop speech, as before.

import { getConfig, setConfig } from "../storage/database";

/** "true": Open chat stops the answer. Unset or anything else: it keeps playing. */
export const OPEN_CHAT_STOPS_SPEECH_KEY = "assist_open_chat_stops_speech";
/** "true": the sleep/wake button silences a spoken answer. Unset: it does not. */
export const POWER_BUTTON_SILENCES_KEY = "assist_power_button_silences";

async function flag(key: string): Promise<boolean> {
  try {
    return (await getConfig(key)) === "true";
  } catch {
    return false;
  }
}

export const openChatStopsSpeech = (): Promise<boolean> => flag(OPEN_CHAT_STOPS_SPEECH_KEY);
export const powerButtonSilences = (): Promise<boolean> => flag(POWER_BUTTON_SILENCES_KEY);

export async function saveOpenChatStopsSpeech(on: boolean): Promise<void> {
  await setConfig(OPEN_CHAT_STOPS_SPEECH_KEY, on ? "true" : "false");
}

export async function savePowerButtonSilences(on: boolean): Promise<void> {
  await setConfig(POWER_BUTTON_SILENCES_KEY, on ? "true" : "false");
}
