// Open chat on the assistant overlay: show the conversation THIS invocation was written to.
//
// The store writes the turn and hands over its id; this selects it in the chat store and
// proves the selection took. Only then does the overlay leave — so a conversation that could
// not be loaded never turns into "the app, on whatever chat was open before the assistant was
// invoked". `loadConversation` does not reject on an unknown id (it selects an empty thread),
// which is why the result is checked rather than trusted.

/** The chat store calls Open chat needs. */
export interface AssistChatSelector {
  loadConversation(conversationId: string, title: null): Promise<unknown>;
  ensureModelLoaded(): Promise<unknown>;
}

/** What else Open chat hands the app with the conversation (G23). */
export interface OpenChatExtras {
  /** One line over the chat, saying what was (or was not) carried over. */
  notice?: string;
  /** A proposal whose card confirmation was invalidated; it waits for a fresh one (D-A2). */
  proposal?: { messageId: string; tool: string; parameters: Record<string, unknown>; grounding: import("../scheduling/grounding").Grounding };
}

/** The chat store calls an Open chat with extras needs. */
export interface AssistChatTarget extends AssistChatSelector {
  clearConversation(): void;
  showNotice(text: string): void;
  armTransferredProposal(conversationId: string, proposal: NonNullable<OpenChatExtras["proposal"]>): boolean;
}

/**
 * Open chat's whole app-side step. `conversationId` null means nothing of this request could be
 * carried over safely: a NEW empty chat is shown (no row exists until its first message — the
 * conversation-row lifecycle), never whichever chat was open before. Throws when the exact
 * conversation could not be shown, or a carried proposal could not be armed on it.
 */
export async function openAssistChat(
  chat: AssistChatTarget,
  current: () => SelectedChat,
  conversationId: string | null,
  extras: OpenChatExtras = {},
): Promise<void> {
  if (conversationId === null) {
    chat.clearConversation();
    if (extras.notice) chat.showNotice(extras.notice);
    chat.ensureModelLoaded().catch(() => {});
    return;
  }
  await selectAssistConversation(chat, current, conversationId);
  if (extras.proposal && !chat.armTransferredProposal(conversationId, extras.proposal)) {
    throw new Error("Open chat: the carried proposal could not be armed");
  }
  if (extras.notice) chat.showNotice(extras.notice);
}

/** What the chat store shows after the load. */
export interface SelectedChat {
  conversationId: string;
  messageCount: number;
}

export async function selectAssistConversation(
  chat: AssistChatSelector,
  current: () => SelectedChat,
  conversationId: string,
): Promise<void> {
  await chat.loadConversation(conversationId, null);
  const shown = current();
  if (shown.conversationId !== conversationId) {
    throw new Error("Open chat: a different conversation is selected");
  }
  // The conversation was just written with the request and its result; empty means the
  // write did not land, and an empty thread is not this invocation's conversation.
  if (shown.messageCount === 0) {
    throw new Error("Open chat: the conversation has no messages");
  }
  // The chat is useless without a model; loading it is not part of the selection.
  chat.ensureModelLoaded().catch(() => {});
}
