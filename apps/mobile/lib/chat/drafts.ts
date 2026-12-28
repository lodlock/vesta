// Text that was typed and not sent, one per chat. It outlives a change of screen, chat or model and
// a restart. It stays in the app's own database on the phone and is not part of a bug report.

import { deleteConfig, getConfig, setConfig } from "../storage/database";

/** A chat without a message has no lasting id yet, so all of those share one draft. */
export const NEW_CHAT_DRAFT = "new";

const KEY = "draft:";
const SAVE_AFTER_MS = 400;
const drafts = new Map<string, string>();
const waiting = new Map<string, ReturnType<typeof setTimeout>>();

/** Undefined: not read yet. */
export function knownDraft(id: string): string | undefined {
  return drafts.get(id);
}

export async function loadDraft(id: string): Promise<string> {
  if (!drafts.has(id)) {
    const stored = await getConfig(KEY + id).catch(() => null);
    // What was typed in the meantime wins.
    if (!drafts.has(id)) drafts.set(id, stored ?? "");
  }
  return drafts.get(id)!;
}

async function write(id: string): Promise<void> {
  clearTimeout(waiting.get(id));
  waiting.delete(id);
  const text = drafts.get(id);
  try {
    if (text) await setConfig(KEY + id, text);
    else await deleteConfig(KEY + id);
  } catch {
    // Still in memory; the next change tries again.
  }
}

export function keepDraft(id: string, text: string): void {
  if (drafts.get(id) === text) return;
  drafts.set(id, text);
  clearTimeout(waiting.get(id));
  // An emptied box is written at once: a sent text must not come back after a restart.
  if (!text) void write(id);
  else waiting.set(id, setTimeout(() => void write(id), SAVE_AFTER_MS));
}

/** When the app leaves the screen, Android may end it without another word. */
export async function saveDrafts(): Promise<void> {
  await Promise.all([...waiting.keys()].map(write));
}

export async function forgetDraft(id: string): Promise<void> {
  drafts.delete(id);
  await write(id);
}

export function __resetDraftsForTests(): void {
  for (const timer of waiting.values()) clearTimeout(timer);
  waiting.clear();
  drafts.clear();
}
