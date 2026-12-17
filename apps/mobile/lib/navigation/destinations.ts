// The shell's destinations: what they are and where they go, independent of which layout shows
// them. Screens, bars and lists read this; none of them names a destination on its own.
//
// Ids are stable and namespaced. `core.*` is reserved for destinations compiled into the app;
// a future module registry contributes its own namespace through `workspaceDestinations` below
// (PLANNED, Phase 3). Nothing here knows about any specific module or provider.

import type { Href } from "expo-router";

/** The two navigation presets. They share every route and all state. */
export type ShellLayout = "assistant" | "workspace";

/** Absent or unrecognised preference: today's behaviour, the chat first. */
export const DEFAULT_SHELL_LAYOUT: ShellLayout = "assistant";

/** A route file inside app/(shell)/. */
export type ShellRoute = "index" | "home" | "create" | "library" | "settings";

export type CoreDestinationId =
  | "core.home"
  | "core.assistant"
  | "core.create"
  | "core.library"
  | "core.manage"
  | "core.conversations"
  | "core.documents"
  | "core.memory"
  | "core.models"
  | "core.discover";

export interface Destination {
  readonly id: CoreDestinationId;
  readonly href: Href;
  /** Set only for the destinations that live in the shell's own navigator. */
  readonly route?: ShellRoute;
}

export const DESTINATIONS: Readonly<Record<CoreDestinationId, Destination>> = {
  "core.home": { id: "core.home", href: "/home", route: "home" },
  "core.assistant": { id: "core.assistant", href: "/", route: "index" },
  "core.create": { id: "core.create", href: "/create", route: "create" },
  "core.library": { id: "core.library", href: "/library", route: "library" },
  "core.manage": { id: "core.manage", href: "/settings", route: "settings" },
  "core.conversations": { id: "core.conversations", href: "/history" },
  "core.documents": { id: "core.documents", href: "/documents" },
  "core.memory": { id: "core.memory", href: "/memories" },
  "core.models": { id: "core.models", href: "/models" },
  "core.discover": { id: "core.discover", href: "/discover" },
};

/** The bottom bar, per layout. The first entry is the layout's start screen. */
export const BAR: Readonly<Record<ShellLayout, readonly CoreDestinationId[]>> = {
  assistant: ["core.assistant", "core.create", "core.library", "core.manage"],
  workspace: ["core.home", "core.assistant", "core.create", "core.manage"],
};

/**
 * Every shell route, the layout's start screen first. The navigator's back behaviour is
 * "go to the first route, then leave", so this order is what makes Back return to the chosen
 * start screen and exit from there.
 */
export function shellRouteOrder(layout: ShellLayout): readonly ShellRoute[] {
  return layout === "workspace"
    ? ["home", "index", "create", "library", "settings"]
    : ["index", "home", "create", "library", "settings"];
}

/** A workspace an enabled optional module offers. */
export interface WorkspaceDestination {
  /** Namespaced module id, e.g. a reverse-domain name. Never `core.*`. */
  readonly id: string;
  readonly href: Href;
  readonly title: string;
}

/**
 * Workspaces contributed by optional modules. Always empty: there is no module system in this
 * build. This is the single seam Create, Home and Discover read, so that a future registry does
 * not need a shell edit.
 */
export function workspaceDestinations(): readonly WorkspaceDestination[] {
  return [];
}
