/** The user's own instructions: for all chats, as presets, and for single chats. */

import { create } from "zustand";
import { getConfig, getConversationPrompt, setConfig, setConversationPrompt } from "../storage/database";
import {
  parsePromptEdits, parsePromptPresets, serializePromptEdits,
  type PromptEdit, type PromptEdits, type PromptKind, type PromptPreset,
} from "../orchestrator/prompt-edits";

const ALL_KEY = "prompt_edits";
const PRESETS_KEY = "prompt_presets";

interface PromptState {
  /** Null = not read yet. */
  all: PromptEdits | null;
  presets: PromptPreset[] | null;
  /** Absent = not read yet. */
  byConversation: Record<string, PromptEdits>;
  setAll: (edits: PromptEdits) => Promise<void>;
  setPresets: (presets: PromptPreset[]) => Promise<void>;
  setChat: (conversationId: string, edits: PromptEdits) => Promise<void>;
}

// Like the sampling store: on screen at once, then written. The caller shows a failed write.
export const usePromptStore = create<PromptState>((set) => ({
  all: null,
  presets: null,
  byConversation: {},
  setAll: async (all) => {
    set({ all });
    await setConfig(ALL_KEY, serializePromptEdits(all) ?? "");
  },
  setPresets: async (presets) => {
    set({ presets });
    await setConfig(PRESETS_KEY, JSON.stringify(presets));
  },
  setChat: async (conversationId, edits) => {
    set((s) => ({ byConversation: { ...s.byConversation, [conversationId]: edits } }));
    await setConversationPrompt(conversationId, serializePromptEdits(edits));
  },
}));

/** Reads what is not read yet. A choice made meanwhile wins. Rejects when storage cannot be read. */
export async function loadPrompts(conversationId: string | null): Promise<void> {
  const have = usePromptStore.getState();
  if (have.all === null) {
    const all = parsePromptEdits(await getConfig(ALL_KEY));
    usePromptStore.setState((s) => (s.all === null ? { all } : {}));
  }
  if (have.presets === null) {
    const presets = parsePromptPresets(await getConfig(PRESETS_KEY));
    usePromptStore.setState((s) => (s.presets === null ? { presets } : {}));
  }
  if (conversationId !== null && have.byConversation[conversationId] === undefined) {
    const edits = parsePromptEdits(await getConversationPrompt(conversationId));
    usePromptStore.setState((s) => ({ byConversation: { [conversationId]: edits, ...s.byConversation } }));
  }
}

/** The chat's own version, or the one for all chats, or null for the default. */
export async function promptEditFor(conversationId: string | null, kind: PromptKind): Promise<PromptEdit | null> {
  await loadPrompts(conversationId);
  const { all, byConversation } = usePromptStore.getState();
  return (conversationId === null ? undefined : byConversation[conversationId]?.[kind]) ?? all?.[kind] ?? null;
}
