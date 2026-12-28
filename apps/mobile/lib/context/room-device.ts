// The figures for lib/context/room.ts, from the model and the chat as they are now.

import { countTextTokens, getContextSize, isLoaded } from "../llm/llm-engine";
import { getActiveModel } from "../models/model-registry";
import { getKnowledgeForPrompt } from "../orchestrator/knowledge-manager";
import { historyToSend } from "../chat/history-start";
import { getMemoriesForPrompt } from "../orchestrator/memory-manager";
import { historyWindowStart, withoutThinking } from "../orchestrator/orchestrator";
import { actionGroupsFor } from "../orchestrator/prompt-actions";
import { promptSections } from "../orchestrator/prompt-builder";
import { joinSections, withEdit } from "../orchestrator/prompt-edits";
import { writingSections } from "../orchestrator/writing-prompt";
import { useChatStore } from "../store/chat-store";
import { promptEditFor } from "../store/prompt-store";
import { threadRoutingFor } from "../store/thread-routing-store";
import { writingModeFor } from "../store/writing-mode-store";
import { fileBytes, freeMemory } from "./device";
import { contextForLoad } from "./store";
import { modelParts } from "../bigmoe/parts";
import { estimateTextTokens, roomLeft, type Room } from "./room";

/** The app's prompt and its size, so that it is counted once and not at every pause in typing. */
let counted: { text: string; tokens: number } | null = null;

/** The context the chosen model will get when the next message loads it. */
async function nextContext(): Promise<number | null> {
  const model = await getActiveModel();
  return model && contextForLoad(model, { free: freeMemory, modelBytes: () => fileBytes(modelParts(model.filePath)) });
}

/** Null: there is no limit to name (another service answers this chat, or no model is chosen). */
export async function measureRoom(message: string): Promise<Room | null> {
  const { conversationId, messages, language } = useChatStore.getState();
  if ((await threadRoutingFor(conversationId)).kind === "chatgpt_plan") return null;
  const capacity = isLoaded() ? getContextSize() : await nextContext();
  if (!capacity) return null;

  const writing = await writingModeFor(conversationId);
  const older = await historyToSend(conversationId, messages);
  // Built as the orchestrator builds it, with the user's own wording.
  const said = older.filter((m) => m.role === "user").map((m) => m.content);
  const kind = writing ? writing.kind ?? "mixed" : "assistant";
  const sections = writing
    ? writingSections(language, writing.kind)
    : promptSections(language, await getMemoriesForPrompt({ conversationId, firstMessage: said[0] ?? message }),
      await getKnowledgeForPrompt(), actionGroupsFor([...said, message], language));
  const app = joinSections(kind, withEdit(sections, await promptEditFor(conversationId, kind), language));
  if (counted?.text !== app) {
    const tokens = await countTextTokens(app);
    counted = tokens === null ? null : { text: app, tokens };
  }
  const own = await countTextTokens(message);
  return roomLeft({
    capacity,
    app: counted?.tokens ?? estimateTextTokens(app),
    // Many short texts: the estimate is good enough, and errs on the safe side.
    history: older.slice(historyWindowStart(older.length))
      .reduce((n, m) => n + estimateTextTokens(m.role === "assistant" ? withoutThinking(m.content) : m.content) + 8, 0),
    message: own ?? estimateTextTokens(message),
    exact: own !== null,
  });
}
