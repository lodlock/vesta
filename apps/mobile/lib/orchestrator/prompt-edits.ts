// The user's own version of the instructions (docs/PROMPTS.md).
//
// A prompt is a list of sections with ids. An edit is laid over it: a section's own wording, a
// section switched off, sections added. The defaults stay in the source, so an update can improve
// them; an edited section remembers which default it replaced, and a different one is then reported
// and never taken without the user.
//
// Nothing here can make an action run or skip a question to the user. The dispatcher's checks do not
// read the prompt.

import { promptSections } from "./prompt-builder";
import type { ActionGroup } from "./prompt-actions";
import type { Language } from "./types";
import { WRITING_KINDS, writingSections, type WritingKind } from "./writing-prompt";

/** "mixed" is the instruction of writing chats from before there were kinds. */
export type PromptKind = "assistant" | "mixed" | WritingKind;
export const PROMPT_KINDS: readonly PromptKind[] = ["assistant", ...WRITING_KINDS, "mixed"];

export interface Section {
  id: string;
  text: string;
}

export interface PromptEdit {
  /** By `wordingKey`: one wording per language. `was` is the default that it replaced. */
  texts: Record<string, { text: string; was: string }>;
  /** Ids of sections that are not sent. */
  off: string[];
  /** The user's own sections, in the order in which they are sent. */
  own: Section[];
}

export type PromptEdits = Partial<Record<PromptKind, PromptEdit>>;

export interface PromptPreset {
  name: string;
  kind: PromptKind;
  edit: PromptEdit;
}

export const NO_EDIT: PromptEdit = { texts: {}, off: [], own: [] };
export const MAX_PROMPT_PRESETS = 20;

const wordingKey = (lang: Language, id: string) => `${lang}:${id}`;
const OWN = "own:";
export const isOwn = (id: string): boolean => id.startsWith(OWN);

/** Without these the model does not know how to ask for an action. */
const ACTION_PARTS: readonly string[] = ["format", "rules", "tools", "closing"];
export const isActionPart = (id: string): boolean => ACTION_PARTS.includes(id);
/** The user's data with a sentence around it. They can be left out; the data is edited elsewhere. */
const DATA_PARTS: readonly string[] = ["memories", "knowledge"];
export const isDataPart = (id: string): boolean => DATA_PARTS.includes(id);

export function withEdit(sections: readonly Section[], edit: PromptEdit | null | undefined, lang: Language): Section[] {
  if (!edit) return [...sections];
  const out = sections.map((s) => ({ id: s.id, text: edit.texts[wordingKey(lang, s.id)]?.text ?? s.text }));
  // Before the memories: those differ between chats, and an engine reuses only an equal beginning.
  const at = out.findIndex((s) => isDataPart(s.id));
  out.splice(at < 0 ? out.length : at, 0, ...edit.own);
  return out.filter((s) => !edit.off.includes(s.id) && s.text.trim() !== "");
}

export function joinSections(kind: PromptKind, sections: readonly Section[]): string {
  return sections.map((s) => s.text).join(kind === "assistant" ? "\n\n" : "\n");
}

export interface ShownSection {
  id: string;
  text: string;
  state: "default" | "edited" | "own";
  off: boolean;
  /** False: this chat has not asked for an action so far, or has, and this is the part for neither. */
  used: boolean;
  /** The present default, when it is no longer the one that the user's wording replaced. */
  newDefault: string | null;
}

/** Every section of a prompt for the editor. Those `used` and not `off` are what the model reads. */
export function shownSections(
  kind: PromptKind, lang: Language, edit: PromptEdit,
  chat: { actions: readonly ActionGroup[]; memories: string | null; knowledge: string | null },
): ShownSection[] {
  const sent: Section[] = kind === "assistant"
    ? promptSections(lang, chat.memories, chat.knowledge, chat.actions) : defaultSections(kind, lang);
  const [identity, ...rest] = sent;
  const missing = defaultSections(kind, lang).filter((d) => !sent.some((s) => s.id === d.id));
  // The answer without actions stands where the action part would stand, and the other way round.
  const all: Section[] = !identity ? [] : chat.actions.length === 0
    ? [identity, ...rest.filter((s) => !isDataPart(s.id)), ...missing, ...rest.filter((s) => isDataPart(s.id))]
    : [identity, ...missing, ...rest];
  const complete = withEdit(all, { ...edit, off: [] }, lang);
  return complete.map(({ id, text }) => {
    const wording = edit.texts[wordingKey(lang, id)];
    const now = wording && defaultText(kind, lang, id);
    return {
      id, text,
      state: isOwn(id) ? "own" : wording ? "edited" : "default",
      off: edit.off.includes(id),
      used: isOwn(id) || sent.some((s) => s.id === id),
      newDefault: wording && now !== undefined && now !== wording.was ? now : null,
    };
  });
}

/** All sections of a kind that have a default wording, with every action named. */
export function defaultSections(kind: PromptKind, lang: Language): Section[] {
  if (kind !== "assistant") return writingSections(lang, kind === "mixed" ? undefined : kind);
  const [identity, noActions] = promptSections(lang, null, null, []);
  return [identity, noActions, ...promptSections(lang).slice(1)];
}

/** What an editor starts from: the wording for all actions, not only those of this chat. */
export function defaultText(kind: PromptKind, lang: Language, id: string): string | undefined {
  return defaultSections(kind, lang).find((s) => s.id === id)?.text;
}

export function setText(edit: PromptEdit, kind: PromptKind, lang: Language, id: string, text: string): PromptEdit {
  if (isOwn(id)) return { ...edit, own: edit.own.map((s) => (s.id === id ? { id, text } : s)) };
  const was = defaultText(kind, lang, id);
  if (was === undefined) return edit;
  if (text === was) return restore(edit, lang, id);
  return { ...edit, texts: { ...edit.texts, [wordingKey(lang, id)]: { text, was } } };
}

/** The user has seen the new default and keeps their own wording. */
export function keepText(edit: PromptEdit, kind: PromptKind, lang: Language, id: string): PromptEdit {
  const wording = edit.texts[wordingKey(lang, id)];
  return wording ? setText(edit, kind, lang, id, wording.text) : edit;
}

/** Back to the default wording. An own section has none and is removed. */
export function restore(edit: PromptEdit, lang: Language, id: string): PromptEdit {
  const { [wordingKey(lang, id)]: _gone, ...texts } = edit.texts;
  return { texts, off: edit.off.filter((o) => o !== id), own: edit.own.filter((s) => s.id !== id) };
}

export function switchSection(edit: PromptEdit, id: string, on: boolean): PromptEdit {
  const off = edit.off.filter((o) => o !== id);
  return { ...edit, off: on ? off : [...off, id] };
}

export function addSection(edit: PromptEdit, text: string): PromptEdit {
  const next = 1 + Math.max(0, ...edit.own.map((s) => Number(s.id.slice(OWN.length)) || 0));
  return { ...edit, own: [...edit.own, { id: `${OWN}${next}`, text }] };
}

export function isEdited(edit: PromptEdit | null | undefined): boolean {
  return !!edit && (Object.keys(edit.texts).length > 0 || edit.off.length > 0 || edit.own.length > 0);
}

export function sameEdit(a: PromptEdit, b: PromptEdit): boolean {
  const flat = (e: PromptEdit) => JSON.stringify([Object.entries(e.texts).map(([k, v]) => [k, v.text]).sort(), [...e.off].sort(), e.own.map((s) => s.text)]);
  return flat(a) === flat(b);
}

/** About how many tokens; prose has some four characters in each. */
export const aboutTokens = (text: string): number => Math.ceil(text.length / 4);

// --- Storage as JSON ---

const object = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function parseEdit(raw: unknown): PromptEdit {
  const { texts, off, own } = object(raw);
  return {
    texts: Object.fromEntries(Object.entries(object(texts)).flatMap(([key, v]) => {
      const { text, was } = object(v);
      return typeof text === "string" && typeof was === "string" ? [[key, { text, was }]] : [];
    })),
    off: list(off).filter((id): id is string => typeof id === "string"),
    own: list(own).flatMap((v) => {
      const { id, text } = object(v);
      return typeof id === "string" && isOwn(id) && typeof text === "string" ? [{ id, text }] : [];
    }),
  };
}

/** Throws for text that is not JSON: taking it for "none" would let the next change replace it. */
export function parsePromptEdits(json: string | null | undefined): PromptEdits {
  const stored = object(json ? JSON.parse(json) : null);
  return Object.fromEntries(PROMPT_KINDS.filter((k) => k in stored).map((k) => [k, parseEdit(stored[k])]));
}

/** Null when nothing is set. */
export function serializePromptEdits(edits: PromptEdits): string | null {
  return Object.values(edits).some((e) => e !== undefined) ? JSON.stringify(edits) : null;
}

export function parsePromptPresets(json: string | null | undefined): PromptPreset[] {
  return list(json ? JSON.parse(json) : null).flatMap((v) => {
    const { name, kind, edit } = object(v);
    return typeof name === "string" && PROMPT_KINDS.includes(kind as PromptKind)
      ? [{ name, kind: kind as PromptKind, edit: parseEdit(edit) }] : [];
  });
}
