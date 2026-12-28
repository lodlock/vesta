// The figures for lib/context/room.ts, from the model and the chat as they are now.

import { countTextTokens, getContextSize, isLoaded } from "../llm/llm-engine";
import { getActiveModel } from "../models/model-registry";
import { getKnowledgeForPrompt } from "../orchestrator/knowledge-manager";
import { historyToSend } from "../chat/history-start";
import { getMemoriesForPrompt } from "../orchestrator/memory-manager";
import { historyWindowStart } from "../orchestrator/orchestrator";
import { buildStablePrefix } from "../orchestrator/prompt-builder";
import { buildWritingPrompt } from "../orchestrator/writing-prompt";
import { useChatStore } from "../store/chat-store";
import { threadRoutingFor } from "../store/thread-routing-store";
import { writingModeFor } from "../store/writing-mode-store";
import { estimateTextTokens, roomLeft, type Room } from "./room";

/** The app's prompt and its size, so that it is counted once and not at every pause in typing. */
let counted: { text: string; tokens: number } | null = null;

/** Null: there is no limit to name (another service answers this chat, or no model is chosen). */
export async function measureRoom(message: string): Promise<Room | null> {
  const { conversationId, messages, language } = useChatStore.getState();
  if ((await threadRoutingFor(conversationId)).kind === "chatgpt_plan") return null;
  const capacity = isLoaded() ? getContextSize() : (await getActiveModel())?.contextSize;
  if (!capacity) return null;

  const writing = await writingModeFor(conversationId);
  const app = writing
    ? buildWritingPrompt(language)
    : buildStablePrefix(language, await getMemoriesForPrompt(), await getKnowledgeForPrompt());
  if (counted?.text !== app) {
    const tokens = await countTextTokens(app);
    counted = tokens === null ? null : { text: app, tokens };
  }
  const older = await historyToSend(conversationId, messages);
  const own = await countTextTokens(message);
  return roomLeft({
    capacity,
    app: counted?.tokens ?? estimateTextTokens(app),
    // Many short texts: the estimate is good enough, and errs on the safe side.
    history: older.slice(historyWindowStart(older.length)).reduce((n, m) => n + estimateTextTokens(m.content) + 8, 0),
    message: own ?? estimateTextTokens(message),
    exact: own !== null,
  });
}
