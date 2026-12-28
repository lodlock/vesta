// Which memories a chat's prompt carries: those its first message has to do with, then the ones
// that rank highest, up to a small limit. Chosen once per chat. A choice made again on every turn
// would change the first part of the prompt, and the engine would read the whole chat again.

import type { Memory } from "../storage/database";

export const MAX_MEMORIES = 8;
export const MAX_MEMORY_CHARS = 900;

/** Short words carry no topic. Endings are cut, so that "dogs" finds "dog". */
function topics(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  return new Set(words.map((w) => w.slice(0, 5)));
}

/** `ranked`: best first. The result is in the same order as given, best matches first. */
export function selectMemories<T extends Pick<Memory, "content">>(ranked: readonly T[], firstMessage: string): T[] {
  const about = topics(firstMessage);
  const shared = (m: T) => [...topics(m.content)].filter((w) => about.has(w)).length;
  const order = ranked.map((memory, rank) => ({ memory, rank, shared: shared(memory) }))
    .sort((a, b) => b.shared - a.shared || a.rank - b.rank);
  const out: T[] = [];
  let chars = 0;
  for (const { memory } of order) {
    if (out.length === MAX_MEMORIES) break;
    if (chars + memory.content.length > MAX_MEMORY_CHARS && out.length > 0) continue;
    out.push(memory);
    chars += memory.content.length;
  }
  return out;
}

const chosen = new Map<string, string[]>();

/** The chat's memories, the same ones on every turn. One that was deleted is gone at once. */
export function memoriesOfChat<T extends Pick<Memory, "content" | "id">>(
  conversationId: string | null, ranked: readonly T[], firstMessage: string,
): T[] {
  const ids = conversationId === null ? undefined : chosen.get(conversationId);
  if (ids) return ranked.filter((m) => ids.includes(m.id));
  const picked = selectMemories(ranked, firstMessage);
  if (conversationId !== null) chosen.set(conversationId, picked.map((m) => m.id));
  return picked;
}
