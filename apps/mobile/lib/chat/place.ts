// Which chat was open and where in it, so that the app comes back there after Android ended it.

import { getConfig, setConfig } from "../storage/database";

const KEY = "chat_place";

export interface ChatPlace {
  conversationId: string;
  /** The uppermost message on screen. Null: at the end. */
  messageId: string | null;
}

let known: string | null = null;

export async function lastPlace(): Promise<ChatPlace | null> {
  try {
    const place = JSON.parse((await getConfig(KEY)) || "null") as Partial<ChatPlace> | null;
    if (typeof place?.conversationId !== "string") return null;
    return { conversationId: place.conversationId, messageId: typeof place.messageId === "string" ? place.messageId : null };
  } catch {
    return null;
  }
}

export function keepPlace(place: ChatPlace): void {
  const text = JSON.stringify(place);
  if (text === known) return;
  known = text;
  // Not worth a word to the user: the chat then opens at its end.
  void setConfig(KEY, text).catch(() => { known = null; });
}
