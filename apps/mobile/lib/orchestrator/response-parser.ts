// Parses LLM responses into structured tool calls or plain text.
// Ported from scripts/benchmark/run.ts — the same logic that was validated
// against real model outputs in Fase 0.
//
// `parseResponse` is still the authority on what a COMPLETE tool call is, and
// its three routes are unchanged. What a pass's bytes may be SHOWN as is a
// different question and lives in ./output-channels, which also owns
// `asToolCall` — the one normalization boundary all parse routes pass through.
// `__tests__/output-channels.test.ts` asserts the two never disagree about the
// same text.

import { asToolCall, classifyOutput } from "./output-channels";
import type { ParsedToolCall } from "./types";

/**
 * Strip reasoning blocks and orphan tags from LLM output.
 *
 * Three cases, and the third used to fall through untouched:
 *
 *   paired         `<think>…</think>` removed.
 *   orphan close   everything up to the last `</think>` removed — the open was
 *                  never captured.
 *   orphan OPEN    `<think>` with no close: the model is still reasoning, or
 *                  the runtime dropped the closing tag. Everything from the
 *                  opener is reasoning, so it all goes. Leaving it in is what
 *                  put a literal `<think>` into tool-call parsing and into the
 *                  chat bubble (`docs/BUGS.md` #6).
 *
 * Delegates to {@link classifyOutput} so that "where does reasoning end" has
 * exactly one answer in this codebase. It returns the `visible` channel —
 * reasoning removed and nothing else — because that is this function's
 * long-standing contract and because its callers are a tool-call parser and a
 * memory-extraction parser, both of which are looking for the structured
 * payload that `prose` deliberately withholds.
 */
export function stripThinkTags(text: string): string {
  return classifyOutput(text).visible;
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

/**
 * True when the output was an attempted tool call that did not parse.
 *
 * Reads the protocol channel rather than the first characters of the text. The
 * prefix test it replaces (`body.startsWith("{") && /"tool":/`) missed two real
 * shapes: a payload the model introduced with a sentence ("Sure, setting that:
 * \n{\"tool\":…" truncated), which then reached the user as raw partial JSON,
 * and a payload behind a fence that had prose above it.
 *
 * Requires `toolKeySeen`: an incomplete object that never got as far as naming
 * a tool is withheld from prose by the classifier, but it is not evidence that
 * a TOOL CALL was attempted, so it must not trigger the correction retry.
 */
export function looksLikeToolAttempt(raw: string): boolean {
  const protocol = classifyOutput(raw).protocol;
  return protocol !== null && protocol.call === null && protocol.toolKeySeen;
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
