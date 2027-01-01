// Pure helpers for shake-to-report: safe route naming (never params, titles or content),
// excluded screens, and mapping a screen to its event-log area.

import type { EventRecord } from "../diagnostics/event-log";

/**
 * Closed allowlist of every screen route under `app/`. Query strings, hashes, route params,
 * titles and content are never kept.
 */
export const APP_ROUTE_NAMES: Readonly<Record<string, string>> = {
  "/": "chat",
  "/index": "chat",
  "/home": "home",
  "/create": "create",
  "/library": "library",
  "/settings": "settings",
  "/bug-report": "bug-report",
  "/bug-report-preview": "bug-report-preview",
  "/bug-reports": "bug-reports",
  "/chatgpt-plan": "chatgpt-plan",
  "/diagnostics": "diagnostics",
  "/discover": "discover",
  "/documents": "documents",
  "/fallback-profile": "fallback-profile",
  "/frontier-providers": "frontier-providers",
  "/history": "history",
  "/limits": "limits",
  "/live-figures": "live-figures",
  "/mcp": "mcp",
  "/memories": "memories",
  "/models": "models",
  "/music": "music",
  "/modules": "modules",
  "/images": "images",
  "/prompt": "prompt",
  "/router-spike": "router-spike",
  "/sampling": "sampling",
};

const BUG_REPORT_ROUTES = new Set(["bug-report", "bug-report-preview", "bug-reports"]);

/** Converts an Expo Router pathname to its closed route name, stripping params, groups and hashes. */
export function routeNameOf(pathname: string | null | undefined): string {
  if (!pathname) return "unknown";
  const withoutQuery = pathname.split(/[?#]/, 1)[0] ?? "";
  // Drop route group segments such as `/(shell)`.
  const cleaned = withoutQuery.replace(/\/\([^/]+\)/g, "").replace(/\/+$/, "") || "/";
  return APP_ROUTE_NAMES[cleaned] ?? "unknown";
}

export function isBugReportRoute(pathnameOrRoute: string | null | undefined): boolean {
  const name = pathnameOrRoute && !pathnameOrRoute.includes("/")
    ? pathnameOrRoute
    : routeNameOf(pathnameOrRoute);
  return BUG_REPORT_ROUTES.has(name);
}

/** Whether shake detection should be active for the current app state. */
export function shouldListenForShake(state: {
  enabled: boolean;
  appActive: boolean;
  assistActive: boolean;
  route: string | null | undefined;
}): boolean {
  return state.enabled && state.appActive && !state.assistActive && !isBugReportRoute(state.route);
}

/** Selects event log entries belonging to the area of `route` (for appending area-specific context). */
export function eventMatchesRouteArea(
  event: Pick<EventRecord, "category" | "event">,
  route: string | null | undefined,
): boolean {
  const name = route ? routeNameOf(route) : "unknown";
  switch (name) {
    case "music":
      return event.event.startsWith("music.");
    case "modules":
      return event.event.startsWith("modules.");
    case "images":
      return event.event.startsWith("images.");
    case "chat":
    case "history":
    case "prompt":
    case "sampling":
      return event.category === "chat" || event.category === "assistant";
    case "models":
    case "fallback-profile":
    case "limits":
    case "live-figures":
      return event.category === "lifecycle" || event.event.startsWith("bigmoe_");
    case "diagnostics":
      return event.category === "diagnostics" || event.category === "lifecycle";
    case "home":
    case "create":
    case "library":
    case "settings":
    case "discover":
      return event.category === "navigation";
    case "chatgpt-plan":
    case "frontier-providers":
      return event.category === "action" && /provider|handoff|chatgpt|plan/i.test(event.event);
    default:
      return false;
  }
}
