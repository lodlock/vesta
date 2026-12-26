/** Per-conversation writing mode, read from and written to the conversation row. */

import { create } from "zustand";
import { getConversationWritingMode, setConversationWritingMode } from "../storage/database";
import { parseWritingMode, serializeWritingMode, type WritingMode } from "../orchestrator/writing-prompt";

interface WritingModeStoreState {
  /** Absent = not read yet; null = off. */
  byConversation: Record<string, WritingMode | null>;
  setMode: (conversationId: string, mode: WritingMode | null) => Promise<void>;
}

export const useWritingModeStore = create<WritingModeStoreState>((set) => ({
  byConversation: {},
  setMode: async (conversationId, mode) => {
    await setConversationWritingMode(conversationId, mode ? serializeWritingMode(mode) : null);
    set((s) => ({ byConversation: { ...s.byConversation, [conversationId]: mode } }));
  },
}));

/** A brand-new conversation with no row yet: off, no read. */
export function markWritingModeFresh(conversationId: string): void {
  useWritingModeStore.setState((s) => ({ byConversation: { ...s.byConversation, [conversationId]: null } }));
}

/** The conversation's mode, reading the row once. Rejects when storage cannot be read. */
export async function writingModeFor(conversationId: string): Promise<WritingMode | null> {
  const cached = useWritingModeStore.getState().byConversation[conversationId];
  if (cached !== undefined) return cached;
  const mode = parseWritingMode(await getConversationWritingMode(conversationId));
  const now = useWritingModeStore.getState().byConversation[conversationId];
  // A choice made while the row was being read wins.
  if (now !== undefined) return now;
  useWritingModeStore.setState((s) => ({ byConversation: { ...s.byConversation, [conversationId]: mode } }));
  return mode;
}
