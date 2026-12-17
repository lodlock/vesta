// What the shell needs to know before it draws: the saved layout, and whether something has
// explicitly asked for the chat.
//
// Precedence: an explicit request (assistant Open chat, lock-screen continuation, widget or voice
// link) always beats the saved layout. The layout decides only what an ORDINARY launch shows.

import { create } from "zustand";
import { getConfig, setConfig } from "../storage/database";
import { DEFAULT_SHELL_LAYOUT, type ShellLayout } from "./destinations";
import type { WidgetLink } from "./widget-link";

/** `config` key. Absent means the default layout, so an upgrade changes nothing. */
export const SHELL_PREFERENCE_KEY = "ui_navigation_v1";

/** A stored value, or the default for anything this build does not recognise. */
export function parseShellLayout(raw: string | null | undefined): ShellLayout {
  if (!raw) return DEFAULT_SHELL_LAYOUT;
  try {
    const layout = (JSON.parse(raw) as { layout?: unknown } | null)?.layout;
    return layout === "assistant" || layout === "workspace" ? layout : DEFAULT_SHELL_LAYOUT;
  } catch {
    return DEFAULT_SHELL_LAYOUT;
  }
}

interface ShellState {
  layout: ShellLayout;
  /** Something explicitly asked for the chat screen, and it has not been shown yet. */
  chatRequested: boolean;
  /** A URL opened this launch, so it, not the saved layout, says where to start. */
  openedByUrl: boolean;
  /** A widget or voice link waiting for the chat screen to read it. */
  widgetLink: WidgetLink | null;
  /** Reads the saved layout. Never throws: an unreadable preference is the default. */
  hydrate(): Promise<void>;
  /** Saves, then applies. Rejects, with the layout unchanged, when it could not be saved. */
  setLayout(layout: ShellLayout): Promise<void>;
  requestChat(): void;
  chatShown(): void;
  /** The launch's start screen has been chosen: nothing about it applies to a later one. */
  launchHandled(): void;
  /** A widget link is always also a request for the chat. */
  deliverWidgetLink(link: WidgetLink): void;
  /** Taken once, so a remounted chat screen does not prefill the same words again. */
  takeWidgetLink(): WidgetLink | null;
}

export const useShellStore = create<ShellState>((set, get) => ({
  layout: DEFAULT_SHELL_LAYOUT,
  chatRequested: false,
  openedByUrl: false,
  widgetLink: null,

  hydrate: async () => {
    try {
      set({ layout: parseShellLayout(await getConfig(SHELL_PREFERENCE_KEY)) });
    } catch (err) {
      console.warn("[shell] could not read the layout preference:", err);
    }
  },

  setLayout: async (layout) => {
    await setConfig(SHELL_PREFERENCE_KEY, JSON.stringify({ layout }));
    set({ layout });
  },

  requestChat: () => set({ chatRequested: true }),
  chatShown: () => set({ chatRequested: false }),
  launchHandled: () => set({ chatRequested: false, openedByUrl: false }),

  deliverWidgetLink: (link) => set({ widgetLink: link, chatRequested: true }),
  takeWidgetLink: () => {
    const link = get().widgetLink;
    if (link) set({ widgetLink: null });
    return link;
  },
}));
