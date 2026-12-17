// Which screen the app opens on, and how the chat is brought to the front. The navigator is
// passed in, so the decisions are testable without one.

import type { ShellLayout } from "./destinations";

export interface ShellNavigator {
  canDismiss(): boolean;
  dismissTo(href: "/"): void;
  navigate(href: "/"): void;
}

/**
 * Puts the chat in front from anywhere. Two cases, because neither call covers both: screens
 * pushed above the shell are popped by `dismissTo`, which does nothing when the shell itself is
 * in front on another tab; `navigate` switches the tab.
 */
export function showChat(nav: ShellNavigator): void {
  if (nav.canDismiss()) nav.dismissTo("/");
  else nav.navigate("/");
}

/**
 * The screen to put in place of the navigator's own default (the chat) as it mounts, or null to
 * leave what is there.
 *
 *   an explicit request for the chat  → the chat
 *   opened by a URL                   → wherever that URL goes
 *   an ordinary launch                → the saved layout's start screen
 */
export function startScreen(input: {
  chatRequested: boolean;
  openedByUrl: boolean;
  layout: ShellLayout;
}): "/" | "/home" | null {
  if (input.chatRequested) return "/";
  if (input.openedByUrl) return null;
  return input.layout === "workspace" ? "/home" : null;
}

/** `promise`, or null if it has not settled in `ms`. A launch must not hang on an intent read. */
export async function within<T>(ms: number, promise: Promise<T | null>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
