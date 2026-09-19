// What fits, and what to drop when it doesn't.
//
// QAIRT enforces ONE number: `max_cl`, the largest context length compiled into
// the bundle's graphs. Prefill is refused when `n_past + prompt > max_cl`, and
// decode stops when `n_past + 1 > max_cl`. Neither is configurable — the plugin
// rejects a caller-supplied n_ctx outright — so the only lever on this side is
// how much prompt we send.
//
// Resetting the session sets `n_past` to 0, which makes the prompt the whole
// budget. That is why reset-and-retry is not enough on its own: once a
// conversation's own history exceeds `max_cl`, a fresh session fits it no
// better than a stale one. Something has to be dropped, and this module decides
// what.

/** A message as the backends exchange them. Structural, to avoid a cycle. */
export interface BudgetMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/**
 * Gemma-4-E4B-it exports a single `cl4096` graph, confirmed on device
 * ("LLMModel initialized: 4 shards, 1 CL variants [4096]"). Used only when the
 * bundle could not be read — a declared number is a last resort here, not the
 * source of truth, because a bundle shipping 2048 against this default fails at
 * the runtime with nothing on screen to explain it.
 */
export const DEFAULT_QAIRT_CONTEXT_TOKENS = 4096;

// Mirrors llm-engine's estimator (~3 chars/token plus per-message template
// overhead). Duplicated rather than imported: llm-engine imports the backend
// registry, so a backend importing llm-engine would close a cycle. Precision is
// not the point — the retry only needs to land under a hard limit, and it
// errs high, which is the safe direction.
const TEMPLATE_TOKENS_PER_MESSAGE = 8;

export function estimateTokens(messages: BudgetMessage[]): number {
  return messages.reduce(
    (n, m) => n + Math.ceil(m.content.length / 3) + TEMPLATE_TOKENS_PER_MESSAGE,
    0,
  );
}

export interface TrimResult {
  messages: BudgetMessage[];
  /** True when anything was dropped. Surfaced in diagnostics, never silent. */
  trimmed: boolean;
  /** How many messages were dropped, for the diagnostics line. */
  dropped: number;
  /** The budget the trim aimed at, so a report can show the arithmetic. */
  budget: number;
}

/**
 * Drop the OLDEST conversational turns until the prompt fits, preserving:
 *   - the leading system message, whole — it carries the static prefix, the
 *     memories and the knowledge sections, and those are what make the
 *     assistant itself rather than a generic model
 *   - the newest turns, which are what the user is actually talking about
 *   - the final message, always, even if it alone blows the budget: refusing to
 *     send the user's own words would be a worse failure than a runtime error,
 *     and the caller surfaces the runtime's answer either way
 *
 * Output tokens are part of the same window, so the budget subtracts the
 * generation cap: a prompt that merely fits leaves no room to answer, and would
 * trade a refusal at prefill for a truncated reply mid-decode.
 */
export function trimHistoryToFit(
  messages: BudgetMessage[],
  contextTokens: number,
  maxOutputTokens: number,
): TrimResult {
  // Room for the answer, plus a margin for the difference between this
  // estimate and the tokenizer's real count.
  const margin = 64;
  const budget = Math.max(1, contextTokens - maxOutputTokens - margin);

  if (messages.length === 0) {
    return { messages, trimmed: false, dropped: 0, budget };
  }
  if (estimateTokens(messages) <= budget) {
    return { messages, trimmed: false, dropped: 0, budget };
  }

  const hasSystem = messages[0].role === "system";
  const head = hasSystem ? [messages[0]] : [];
  // Everything between the preserved head and the final message is droppable,
  // oldest first. The final message is never a candidate.
  const body = messages.slice(hasSystem ? 1 : 0, -1);
  const tail = messages.slice(-1);

  let start = 0;
  while (
    start < body.length &&
    estimateTokens([...head, ...body.slice(start), ...tail]) > budget
  ) {
    start++;
  }

  const kept = [...head, ...body.slice(start), ...tail];
  return { messages: kept, trimmed: start > 0, dropped: start, budget };
}
