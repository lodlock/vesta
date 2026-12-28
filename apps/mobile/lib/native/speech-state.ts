// What the voice is doing right now, for the play and pause controls. Written only by
// `./speech`; memory only, so nothing spoken is kept after the app closes.

import { create } from "zustand";

export type SpeechStatus = "idle" | "playing" | "paused";

interface SpeechState {
  status: SpeechStatus;
  /** The whole text being read, also after a continue. */
  text: string;
  language: string;
  /** Where the current reading started, or where a paused one continues. */
  offset: number;
}

export const useSpeechState = create<SpeechState>(() => ({ status: "idle", text: "", language: "en", offset: 0 }));
