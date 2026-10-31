/**
 * A finished plan turn → the orchestrator response chat files. Pure.
 *
 *   completed                 text answer + remote metadata
 *   stream opened, not done   text (possibly empty) + remote metadata + `planFailure`;
 *                             chat persists non-empty partial text marked incomplete, and shows
 *                             an empty one as a failure bubble
 *   no stream                 `error` + `planFailure` (no generation: nothing reached a model)
 */

import { generationMetadataFromRemote } from "../llm/generation-metadata";
import type { ChatGptPlanThreadTarget } from "../models/thread-routing";
import type { Language, OrchestratorResponse } from "../orchestrator/types";
import { describePlanFailure } from "./plan-failure";
import type { PlanTurnResult } from "./plan-turn";

export function planTurnResponse(
  r: PlanTurnResult,
  _target: ChatGptPlanThreadTarget,
  language: Language,
): OrchestratorResponse {
  // No `threadRouting` line: the model line already reads "ChatGPT plan · <model>".
  const generation = r.remote ? generationMetadataFromRemote(r.remote, { generatedChars: r.text.length }) : undefined;
  if (r.completed || !r.failure) {
    return { type: "text", content: r.text, ...(generation ? { generation } : {}) };
  }
  if (generation) return { type: "text", content: r.text, generation, planFailure: r.failure };
  return { type: "error", error: describePlanFailure(r.failure, language), planFailure: r.failure };
}
