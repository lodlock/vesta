// What Home may say about where things run. Derived from the actual routing and server policy;
// there is no general "Local" claim, because no single fact supports one.

import type { ThreadRoutingState } from "../models/thread-routing";

/** Where the open conversation's replies are routed. */
export type ReplyLocation = "device" | "chatgpt_plan" | "unknown";

export function replyLocation(routing: ThreadRoutingState | undefined): ReplyLocation {
  // Not read yet, or unreadable: nothing is known, so nothing is claimed.
  if (!routing || routing.kind === "unreadable") return "unknown";
  return routing.kind === "chatgpt_plan" ? "chatgpt_plan" : "device";
}

/** Who the MCP server is configured to accept connections from. Null: the setting was not read. */
export type McpExposure = "off" | "device" | "network" | null;

export function mcpExposure(enabled: boolean, lan: boolean): Exclude<McpExposure, null> {
  if (!enabled) return "off";
  return lan ? "network" : "device";
}
