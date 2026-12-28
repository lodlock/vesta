// What to tell the runtime about reasoning for THIS turn.
//
// One small module because the question has three separable parts that are
// easy to answer in the wrong place:
//
//   WHICH MODEL is about to generate — the LOADED session's, never the
//     registry's `is_active` row. They come apart (a model can be selected
//     while a previous one is still loaded, or while nothing is), and reading
//     the registry's idea of "active" is how a preference belonging to one
//     model gets applied to another's prompt.
//   WHAT THE USER CHOSE for that model — a column on its row, read per turn
//     so a change in Settings or Models takes effect on the next message
//     without a reload and without a store subscription from the orchestrator.
//   WHETHER THIS SURFACE MAY THINK AT ALL — LODNARB's own policy, which wins:
//     the spoken assist surface and background memory extraction pass `false`
//     and must keep doing so whatever the model preference says.
//
// Failing to answer is not an error here. Every failure path returns
// `undefined`, which means "say nothing to the runtime and let the model's own
// template default stand" — exactly what LODNARB did before there was a
// preference at all.

import { loadedSession } from "./llm-engine";
import { thinkingRequest, type ThinkingChoice } from "./thinking-budget";
import { readThinkingPreference } from "../storage/thinking-preference-store";
import {
  enableThinkingForTurn,
  type ThinkingPreference,
} from "../models/thinking-capability";

/**
 * The stored preference for whichever model is loaded, or null.
 *
 * Exported for the diagnostics-free case of wanting the value without the
 * policy; `turnThinkingMode` is what a generation should call.
 */
export async function loadedModelThinkingPreference(): Promise<ThinkingPreference> {
  try {
    const session = loadedSession();
    if (!session?.modelId) return null;
    return await readThinkingPreference(session.modelId);
  } catch {
    // A model row that cannot be read says nothing about reasoning. It must
    // not stop a turn, and it must not invent a value either.
    return null;
  }
}

/**
 * `true`, `false`, or `undefined` for "leave the model's own default alone".
 *
 * `suppressed` is the caller's own policy and is applied even when the
 * preference could not be read, because an assist turn that fails to suppress
 * reasoning reads a reasoning block out loud.
 */
export async function turnThinkingMode(args: {
  suppressed: boolean;
  /** Set for this chat or for all chats. It is newer and nearer than the model's own setting. */
  choice?: ThinkingChoice;
}): Promise<boolean | undefined> {
  if (args.suppressed) return false;
  if (args.choice !== undefined) return thinkingRequest(args.choice).enable;
  return enableThinkingForTurn({
    preference: await loadedModelThinkingPreference(),
    suppressed: false,
  });
}
