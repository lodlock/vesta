// The normalized routing envelope — the one shape LODNARB reads back, whatever ran.
//
// THE POINT
//
// LODNARB must not contain a parser per engine. An engine's native output is its
// own business: a grammar-constrained JSON blob, a token stream with special
// markers, a protobuf, a function-call format that changes between model
// revisions. Teaching the app all of those means the app is rebuilt every time a
// runtime it does not own changes its mind, and it means the second engine's
// quirks leak into the first engine's code path.
//
// So the router HOST normalizes. It runs whatever engine was named, and it returns
// this: a decision block with calls in LODNARB's own `{tool, parameters}` terms. The
// app reads one schema.
//
// `docs/router-backends.md` is the authority on the wire format and is what the
// router runtime implements. This module is the reader, and it is the strict side
// of that contract.
//
// FAIL CLOSED, EVERY TIME
//
// Every malformation here becomes "no calls" plus a problem string, never a
// partially trusted call:
//
//   - a `decision` that is not an object → no calls;
//   - a `calls` value that is not an array → no calls;
//   - an entry with no string `tool` → that entry is dropped;
//   - an entry whose `parameters` is not an object → parameters become `{}`, so
//     the screen sees every required argument as MISSING and refuses.
//
// The last one is the one worth being deliberate about. Substituting `{}` looks
// lenient and is the opposite: an unreadable argument bag must not be allowed to
// resemble a call that happens to need no arguments. Three of LODNARB's tools
// genuinely have no required arguments, so "no parameters" is a legitimate shape —
// which is exactly why a BROKEN parameter bag has to arrive as one the screen
// rejects rather than as one it waves through.
//
// WHAT IS NOT IN THE SCHEMA
//
// No confidence. Not optional, not ignored — absent. A host that sends one is
// sending a field this reader has nowhere to put, and that is intentional: on
// device a fabricated 07:00 alarm time arrived at confidence 1.00 and was emitted.

import type { RouterToolCall } from "./types";

/** What a host's normalized decision block came to. */
export interface NormalizedRouterDecision {
  calls: RouterToolCall[];
  /** Calls the engine itself withheld. Recorded, never trusted. */
  withheldCalls: RouterToolCall[];
  /**
   * Everything wrong with the block, collected rather than thrown on the first.
   *
   * Empty means it was well formed. A non-empty list with an empty `calls` is the
   * normal refusal shape, and the strings are for a developer surface and a bug
   * report — they are not user-facing text.
   */
  problems: string[];
}

/**
 * Reads a host's `decision` block.
 *
 * Takes `unknown` because it arrives from a JSON envelope across a process
 * boundary: anything at all can be on the wire, including nothing.
 */
export function parseNormalizedDecision(value: unknown): NormalizedRouterDecision {
  const problems: string[] = [];

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {
      calls: [],
      withheldCalls: [],
      problems: [
        value === undefined
          ? "the host returned no decision block"
          : "the host's decision block is not an object",
      ],
    };
  }

  const record = value as Record<string, unknown>;
  return {
    calls: readCalls(record.calls, "calls", problems),
    withheldCalls: readCalls(record.withheldCalls, "withheldCalls", problems),
    problems,
  };
}

function readCalls(value: unknown, field: string, problems: string[]): RouterToolCall[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    problems.push(`${field} is not an array`);
    return [];
  }

  const out: RouterToolCall[] = [];
  value.forEach((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${field}[${index}] is not an object`);
      return;
    }
    const call = entry as Record<string, unknown>;
    if (typeof call.tool !== "string" || call.tool.trim().length === 0) {
      // Dropped outright. A call with no tool name cannot be screened, cannot be
      // dispatched, and cannot be reported as anything a user would recognise.
      problems.push(`${field}[${index}] has no tool name`);
      return;
    }

    const parameters = call.parameters;
    if (parameters !== undefined && (parameters === null || typeof parameters !== "object" || Array.isArray(parameters))) {
      problems.push(`${field}[${index}].parameters is not an object`);
      // See the header: `{}` here is the STRICT choice, not the lenient one.
      out.push({ tool: call.tool, parameters: {} });
      return;
    }

    out.push({
      tool: call.tool,
      parameters: (parameters as Record<string, unknown> | undefined) ?? {},
    });
  });

  return out;
}
