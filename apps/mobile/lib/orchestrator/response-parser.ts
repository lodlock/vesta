// Parses LLM responses into structured tool calls or plain text.
// Ported from scripts/benchmark/run.ts — the same logic that was validated
// against real model outputs in Fase 0.

import type { ParsedToolCall } from "./types";

/** Strip <think>...</think> blocks and orphan tags from LLM output. */
export function stripThinkTags(text: string): string {
  // Remove paired <think>...</think> blocks
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  // Handle orphan </think> (model started thinking before output capture)
  const thinkEnd = cleaned.lastIndexOf("</think>");
  if (thinkEnd !== -1) {
    cleaned = cleaned.substring(thinkEnd + "</think>".length).trim();
  }
  return cleaned;
}

/**
 * Extract the first balanced JSON object containing a "tool" key.
 * Tracks brace depth so nested objects are handled correctly.
 */
function extractBalancedJson(text: string): string | null {
  let start = -1;
  let depth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        const candidate = text.substring(start, i + 1);
        if (/"tool"\s*:/.test(candidate)) {
          return candidate;
        }
        // Reset — this object didn't contain "tool", keep scanning
        start = -1;
      }
    } else if (ch === '"') {
      // Skip string contents to avoid counting braces inside strings
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++; // skip escaped char
        i++;
      }
    }
  }
  return null;
}

// True when the (think-stripped) text is clearly an attempted-but-unparseable
// tool call — e.g. a JSON object that was truncated by the token limit. Used to
// avoid dumping raw partial JSON like `{"tool":"set_alarm","parameters":{...`
// into the chat as if it were a normal reply.
export function looksLikeToolAttempt(raw: string): boolean {
  const cleaned = stripThinkTags(raw).trimStart();
  // Strip a leading ```json fence if present.
  const body = cleaned.replace(/^```(?:json)?\s*/i, "");
  return body.startsWith("{") && /"tool"\s*:/.test(body);
}

/**
 * A parsed JSON value as a `ParsedToolCall`, or null when it is not one.
 *
 * The cast this replaces was `parsed as ParsedToolCall` guarded only by
 * `typeof parsed.tool === "string"`. So `{"tool":"general_chat"}` — which a
 * model can and does emit, since the prompt's example shows `parameters` but
 * nothing refuses a reply without one — became a `ParsedToolCall` whose
 * `parameters` was `undefined` while the type declares it required. Readers
 * then took fields off it: `turn-trace.noteTurnParse` calls
 * `Object.keys(parameters)` and threw, and the orchestrator's catch turned
 * that into a terminal `{ type: "error" }` turn. A reply the dispatcher would
 * have reported as "Invalid parameters" was reported as a failed turn instead.
 *
 * So `parameters` is normalized HERE, at the one boundary all three parse
 * routes pass through, rather than defended against at each reader. An absent
 * or non-object value becomes `{}`, which is the honest reading: the model
 * named a tool and supplied no arguments. `validateParams` then names the
 * missing required field, which is what a caller can act on.
 *
 * Nothing is invented and nothing is dropped: a well-formed call comes back
 * with the same tool, the same parameters and the same message.
 */
function asToolCall(parsed: unknown): ParsedToolCall | null {
  if (!parsed || typeof parsed !== "object") return null;
  const value = parsed as {
    tool?: unknown;
    parameters?: unknown;
    message?: unknown;
  };
  if (typeof value.tool !== "string") return null;
  const parameters =
    value.parameters && typeof value.parameters === "object"
      ? (value.parameters as Record<string, unknown>)
      : {};
  return {
    tool: value.tool,
    parameters,
    ...(typeof value.message === "string" ? { message: value.message } : {}),
  };
}

export function parseResponse(raw: string): ParsedToolCall | null {
  const cleaned = stripThinkTags(raw);

  // Try direct JSON parse
  try {
    const call = asToolCall(JSON.parse(cleaned));
    if (call) return call;
  } catch {
    // not pure JSON
  }

  // Try to extract JSON from markdown code blocks
  const jsonMatch = cleaned.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (jsonMatch) {
    try {
      const call = asToolCall(JSON.parse(jsonMatch[1]));
      if (call) return call;
    } catch {
      // failed
    }
  }

  // Try to find a balanced JSON object containing "tool" key in the response.
  // Uses depth-tracking instead of greedy regex to avoid matching from the
  // first '{' to the last '}' when multiple JSON objects are present.
  const toolObj = extractBalancedJson(cleaned);
  if (toolObj) {
    try {
      const call = asToolCall(JSON.parse(toolObj));
      if (call) return call;
    } catch {
      // failed
    }
  }

  return null;
}
