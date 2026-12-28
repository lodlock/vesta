// Play, pause and continue one chat answer (brief 015). It uses the assistant's own voice and
// text rules, so an answer the assistant is reading shows as playing on its bubble too.

import { pauseSpeaking, resumeSpeaking, setSpeechPowerButtonSilences, speak } from "../native/speech";
import { useSpeechState } from "../native/speech-state";
import { spokenAnswer, visibleAnswer } from "./response-text";
import { powerButtonSilences } from "./speech-policy";

/** What would be read aloud for a stored answer; empty when there is nothing to read. */
export function playableText(content: string): string {
  return spokenAnswer(visibleAnswer(content));
}

export async function toggleAnswer(text: string, language: string): Promise<void> {
  const now = useSpeechState.getState();
  const mine = now.text === text;
  if (mine && now.status === "playing") return pauseSpeaking();
  setSpeechPowerButtonSilences(await powerButtonSilences());
  if (mine && now.status === "paused") await resumeSpeaking();
  else await speak(text, language);
}
