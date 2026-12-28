// From which message on a chat is sent to the model. Set when the user sends a long message
// "without older messages"; the chat itself stays complete on screen.

import type { Message } from "../orchestrator/types";
import { deleteConfig, getConfig, setConfig } from "../storage/database";

const KEY = "history_from:";
const starts = new Map<string, string | null>();

export async function startHistoryAt(conversationId: string, messageId: string): Promise<void> {
  starts.set(conversationId, messageId);
  // Unsaved, it still holds until the app ends.
  await setConfig(KEY + conversationId, messageId).catch(() => {});
}

/** The messages before `current` that still belong to the prompt. */
export async function historyToSend(conversationId: string, history: Message[], current?: string): Promise<Message[]> {
  let start = starts.get(conversationId);
  if (start === undefined) {
    try {
      start = await getConfig(KEY + conversationId);
      starts.set(conversationId, start);
    } catch {
      start = null;
    }
  }
  if (!start) return history;
  if (start === current) return [];
  const at = history.findIndex((m) => m.id === start);
  return at < 0 ? history : history.slice(at);
}

export async function forgetHistoryStart(conversationId: string): Promise<void> {
  starts.delete(conversationId);
  await deleteConfig(KEY + conversationId);
}
