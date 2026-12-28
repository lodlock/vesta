// Whether the chat moves with an answer while it is written: the user's choice.

import { create } from "zustand";
import { getConfig, setConfig } from "../storage/database";

const KEY = "follow_answer";
/** `until`: until the user scrolls up, and again from the button or the end of the chat. */
export const FOLLOW = ["until", "always", "never"] as const;
export type Follow = (typeof FOLLOW)[number];

export const useFollow = create<{ follow: Follow; /** The chat on screen is not at its end. */ away: boolean }>(() => ({ follow: "until", away: false }));

export async function loadFollow(): Promise<void> {
  const saved = await getConfig(KEY);
  useFollow.setState({ follow: FOLLOW.find((f) => f === saved) ?? "until" });
}
export async function saveFollow(follow: Follow): Promise<void> {
  await setConfig(KEY, follow);
  useFollow.setState({ follow });
}

/** So close to the end counts as being there. */
const AT_END = 80;
/** A finger that moved the text back by less than this did not mean to. */
const UP = 10;

/**
 * Whether the list is at its end after a scroll. `from`: where the finger began, or null when the app
 * scrolled. During an answer even a small way up counts, or the next words would pull the text back.
 */
export function atEndAfter({ offset, height, content, from, writing }: {
  offset: number; height: number; content: number; from: number | null; writing: boolean;
}): boolean {
  if (writing && from !== null && offset < from - UP) return false;
  // Without a finger the end may have grown away under the app's own scroll. A page up, as TalkBack does it, is farther.
  return content - height - offset < (from === null ? Math.max(AT_END, height / 2) : AT_END);
}

/** Whether new words move the list. */
export const movesWith = (follow: Follow, atEnd: boolean): boolean => follow === "always" || (follow === "until" && atEnd);
