/** The user's sampling: defaults for all chats, own presets, and the values of single chats. */

import { create } from "zustand";
import { getConfig, getConversationSampling, setConfig, setConversationSampling } from "../storage/database";
import {
  chosenSampling, parsePresets, parseSampling, serializeSampling,
  type ChatSampling, type OwnPreset,
} from "../llm/chat-sampling";

const DEFAULTS_KEY = "chat_sampling";
const PRESETS_KEY = "chat_sampling_presets";

interface SamplingState {
  /** Null = not read yet. */
  user: ChatSampling | null;
  presets: OwnPreset[] | null;
  /** Absent = not read yet. */
  byConversation: Record<string, ChatSampling>;
  setUser: (values: ChatSampling) => Promise<void>;
  setPresets: (presets: OwnPreset[]) => Promise<void>;
  setChat: (conversationId: string, values: ChatSampling) => Promise<void>;
}

// Each change is on screen at once and then written, in order. The caller shows a failed write.
export const useSamplingStore = create<SamplingState>((set) => ({
  user: null,
  presets: null,
  byConversation: {},
  setUser: async (user) => {
    set({ user });
    await setConfig(DEFAULTS_KEY, serializeSampling(user) ?? "");
  },
  setPresets: async (presets) => {
    set({ presets });
    await setConfig(PRESETS_KEY, JSON.stringify(presets));
  },
  setChat: async (conversationId, values) => {
    set((s) => ({ byConversation: { ...s.byConversation, [conversationId]: values } }));
    await setConversationSampling(conversationId, serializeSampling(values));
  },
}));

/** Reads what is not read yet. A choice made meanwhile wins. Rejects when storage cannot be read. */
export async function loadSampling(conversationId: string | null): Promise<void> {
  const have = useSamplingStore.getState();
  if (have.user === null) {
    const user = parseSampling(await getConfig(DEFAULTS_KEY));
    useSamplingStore.setState((s) => (s.user === null ? { user } : {}));
  }
  if (have.presets === null) {
    const presets = parsePresets(await getConfig(PRESETS_KEY));
    useSamplingStore.setState((s) => (s.presets === null ? { presets } : {}));
  }
  if (conversationId !== null && have.byConversation[conversationId] === undefined) {
    const values = parseSampling(await getConversationSampling(conversationId));
    useSamplingStore.setState((s) => ({ byConversation: { [conversationId]: values, ...s.byConversation } }));
  }
}

/** The user's values for the next answer of this chat, or undefined when none are set. */
export async function samplingFor(
  conversationId: string, writing: { temperature: number } | null,
): Promise<ChatSampling | undefined> {
  await loadSampling(conversationId);
  const { user, byConversation } = useSamplingStore.getState();
  return chosenSampling({
    user: user ?? {}, chat: byConversation[conversationId] ?? {}, writingTemperature: writing?.temperature,
  });
}
