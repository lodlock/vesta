// The writing mode of one conversation: a short instruction for stories, roleplay, lyrics and
// music planning, instead of the assistant prompt. It has no action format, no tool list, no
// memories and no knowledge, so there is less to read and nothing to mistake for an action.
//
// Each kind of writing sends only what it needs: lyrics carry no roleplay, a story no music.
// Sections have ids: the user can change each one (./prompt-edits). Like `buildStablePrefix`, the result depends on nothing per turn.

import { DEFAULT_ASSISTANT_NAME } from "../brand";
import type { Language } from "./types";

export interface WritingSection {
  id: "identity" | "craft" | "roleplay" | "continuity" | "music" | "labels" | "plan";
  text: string;
}

export const WRITING_KINDS = ["story", "roleplay", "lyrics", "music", "free"] as const;
export type WritingKind = (typeof WRITING_KINDS)[number];

const CONTINUITY: WritingSection = {
  id: "continuity",
  text: "Keep names, events and mood consistent with what was written before.",
};

const KIND_SECTIONS: Record<WritingKind, readonly WritingSection[]> = {
  story: [
    {
      id: "craft",
      text:
        "You help with stories. Write the story itself, not a description of it.\n" +
        "Follow the user's wishes for genre, tone, length and point of view. Dark and frightening themes are welcome in horror.",
    },
    CONTINUITY,
  ],
  roleplay: [
    {
      id: "craft",
      text:
        "This is a roleplay. Follow the user's wishes for setting, tone and length. " +
        "Dark and frightening themes are welcome in horror.",
    },
    { id: "roleplay", text: "Stay in character and never decide what the user's character says or does." },
    CONTINUITY,
  ],
  lyrics: [
    {
      id: "craft",
      text: "You help with song lyrics. Write the lyrics themselves, in the genre, mood and language the user wants.",
    },
    { id: "labels", text: "Label the parts, such as Verse and Chorus." },
  ],
  music: [
    { id: "craft", text: "You help with planning music. Follow the user's wishes for genre and mood." },
    { id: "plan", text: "Suggest tempo, key, structure, instruments and sounds." },
  ],
  // The user's own words and nothing else, until they add something.
  free: [],
};

/** Without a kind: the one instruction for everything, which older writing chats keep. */
export function writingSections(lang: Language, kind?: WritingKind): WritingSection[] {
  const identity: WritingSection = {
    id: "identity",
    text:
      `You are ${DEFAULT_ASSISTANT_NAME}, writing together with the user. ` +
      `Respond in ${lang === "it" ? "Italian" : "English"}.`,
  };
  if (kind) return kind === "free" ? [] : [identity, ...KIND_SECTIONS[kind]];
  return [
    identity,
    {
      id: "craft",
      text:
        "You help with stories, roleplay, song lyrics and music planning. Write the piece itself, not a description of it.\n" +
        "Follow the user's wishes for genre, tone, length and point of view. Dark and frightening themes are welcome in horror.",
    },
    {
      id: "roleplay",
      text: "In roleplay, stay in character and never decide what the user's character says or does.",
    },
    CONTINUITY,
    {
      id: "music",
      text:
        "For lyrics, label the parts, such as Verse and Chorus. " +
        "For music planning, suggest tempo, key, structure, instruments and sounds.",
    },
  ];
}

export function buildWritingPrompt(lang: Language, kind?: WritingKind): string {
  return writingSections(lang, kind).map((s) => s.text).join("\n");
}

/** A conversation's writing mode. `null` everywhere means the normal assistant. */
export interface WritingMode {
  temperature: number;
  /** Absent in chats from before there were kinds, until the user picks one. */
  kind?: WritingKind;
}

export const DEFAULT_WRITING_TEMPERATURE = 0.8;

export function serializeWritingMode(mode: WritingMode): string {
  return JSON.stringify({ v: 1, temperature: mode.temperature, kind: mode.kind });
}

/** The stored value. Unreadable JSON keeps the mode on, with the default temperature: turning a
 *  story chat into one that can run actions is the worse mistake. */
export function parseWritingMode(raw: string | null | undefined): WritingMode | null {
  if (!raw) return null;
  try {
    const { temperature: t, kind } = (JSON.parse(raw) ?? {}) as { temperature?: unknown; kind?: unknown };
    return {
      temperature: typeof t === "number" && t >= 0 && t <= 2 ? t : DEFAULT_WRITING_TEMPERATURE,
      ...(WRITING_KINDS.includes(kind as WritingKind) ? { kind: kind as WritingKind } : {}),
    };
  } catch {
    // falls through
  }
  return { temperature: DEFAULT_WRITING_TEMPERATURE };
}

// Which prompt a conversation's last generation used, for the lanes that keep the conversation in
// a native session and render only what is new: after a switch the whole array must be rendered
// again, or the old system prompt stays in force. The same holds when an action is added to the
// prompt, or a memory was deleted. Unset = nothing generated in this process.
// `null` = a generation started and did not finish.
const lastPrompt = new Map<string, string | null>();

export function promptChangedFor(conversationId: string | null, prompt: string): boolean {
  return conversationId !== null && lastPrompt.has(conversationId) && lastPrompt.get(conversationId) !== prompt;
}

export function notePrompt(conversationId: string | null, prompt: string | null): void {
  if (conversationId !== null) lastPrompt.set(conversationId, prompt);
}
