// Session warmer — orchestrator-side glue for the cold-start prefix cache.
//
// The cache itself (lib/llm/session-cache.ts) knows nothing about how LODNARB's
// prompt is assembled. This module owns that: it builds the same stable prefix
// the orchestrator sends (language + memories + knowledge) and hands it to the
// cache for restore (at app start) and persist (after a clean turn).

import { estimatePromptTokens, getContextSize } from "../llm/llm-engine";
import type { CompletionMessage } from "../llm/llm-engine";
import {
  persistPrefixSession,
  restorePrefixSession,
} from "../llm/session-cache";
import { promptSections } from "./prompt-builder";
import { joinSections, withEdit } from "./prompt-edits";
import { promptEditFor } from "../store/prompt-store";
import { getMemoriesForPrompt } from "./memory-manager";
import { getKnowledgeForPrompt } from "./knowledge-manager";
import { getConfig } from "../storage/database";
import { languageFromConfig } from "./types";

// Probes for locating the reusable token boundary: two first-user-messages
// that differ at their very FIRST character, so the longest common token
// prefix of the two rendered prompts is exactly the static system prompt plus
// whatever opening tokens the chat template puts before any user content.
// That is the region every real turn shares, whatever the user types.
//
// They used to be the same text rendered at two different dates, because the
// old layout put a [Contesto temporale: ...] line in front of every user
// message and the boundary could safely run into its invariant head. It can't
// now: a message carries that line only when the user said something temporal
// (see prompt-builder), so the first token after the user-role header is the
// first token of the user's own text. The probes are never sent to a model —
// only their tokenizations are compared.
const PROBE_USER_A = ".";
const PROBE_USER_B = "!";

// If the whole turn (prompt + generated tokens) came near n_ctx, ctx_shift may
// have rolled the prefix out of the KV cache — persisting then would snapshot
// garbage. Same margin philosophy as memory extraction's budget guard.
const PERSIST_SAFETY_MARGIN = 256;

/**
 * Restore the persisted prefix KV state, if any. Call once at app start,
 * after the model loads and BEFORE the first completion. Failures are
 * non-fatal: the first turn just prefills cold, as it does today.
 */
// Wall-clock of the most recent warm, so the assistant's turn trace can say
// whether a slow invocation went on loading weights or on restoring the KV
// prefix. -1 until one has run in this process.
let lastWarmMs = -1;

/** Milliseconds the last prefix restore took, or -1 if none has run. */
export function getLastWarmMs(): number {
  return lastWarmMs;
}

export async function warmSessionCache(): Promise<void> {
  const startedAt = Date.now();
  try {
    const [lang, memoriesBlock, knowledgeBlock] = await Promise.all([
      getConfig("language"),
      getMemoriesForPrompt(),
      getKnowledgeForPrompt(),
    ]);
    // As a new chat starts: with no actions, and with the memories that rank highest.
    // Same rule as the chat store, or the warmed prefix is for the other language.
    const language = languageFromConfig(lang);
    const sections = withEdit(
      promptSections(language, memoriesBlock, knowledgeBlock, []), await promptEditFor(null, "assistant").catch(() => null), language);
    const stablePrefix = joinSections("assistant", sections);
    if (stablePrefix) await restorePrefixSession(stablePrefix);
  } catch (err) {
    console.warn("[SessionWarmer] warm failed (starting cold):", err);
  } finally {
    lastWarmMs = Date.now() - startedAt;
  }
}

/**
 * Fire-and-forget after a clean user turn: persist the prefix KV state if the
 * on-disk cache is missing or stale. `turnMessages` is the message list the
 * turn was generated from; `tokensPredicted` its generated-token count — both
 * feed the ctx_shift guard.
 */
export function schedulePrefixPersist(
  stablePrefix: string,
  turnMessages: CompletionMessage[],
  tokensPredicted: number,
): void {
  const estimatedState = estimatePromptTokens(turnMessages) + tokensPredicted;
  if (estimatedState > getContextSize() - PERSIST_SAFETY_MARGIN) {
    return; // ctx_shift may have evicted the prefix — skip, retry next turn
  }
  persistPrefixSession(stablePrefix, PROBE_USER_A, PROBE_USER_B).catch((err) => {
    console.warn("[SessionWarmer] persist failed:", err);
  });
}
