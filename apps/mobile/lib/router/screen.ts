// LODNARB's screen on a proposed tool call. Shared by every backend.
//
// THE RULE
//
//   A tool call may be admitted only when every REQUIRED argument has evidence
//   in the user's own words.
//
// It is the generalization of the one `lib/scheduling/grounding.ts` already
// enforces — a model-produced time is refused when the utterance contains nothing
// temporal — extended from "temporal values" to "every required argument",
// because a fabricated room is not better than a fabricated hour.
//
// WHY IT LIVES HERE AND NOT IN A BACKEND
//
// This is the whole reason `RouterBackend.propose` returns a proposal rather than
// a decision. If a backend could admit its own calls, a second backend would
// arrive with a second copy of this rule, they would drift, and the difference
// between them would be invisible — the engine with the weaker copy would simply
// act more often. One screen, applied identically to every backend's output, is
// what makes "the router proposes, LODNARB decides" a property of the code instead
// of a sentence in a document.
//
// It is also why nothing here can see a confidence score. On device a fabricated
// 07:00 arrived at 1.00 and was emitted.
//
// WHICH TOOL SURFACE THIS SCREENS
//
// **Tool schema v2** — the tools LODNARB actually dispatches, read from
// `lib/tools/tool-registry.ts`. The table is `lib/router/grounding.ts`.
//
// This module is now a thin seam over that table rather than an implementation,
// and the seam is worth keeping for two reasons. It is where the screen is
// injected, so `decide()` can be tested against a stub without a tool registry;
// and it is the single place a v3 surface would arrive, so the tool-surface
// version is one import rather than a search.
//
// v1 — the Needle spike's four toy tools — stays in `lib/router-spike/grounding.ts`
// and is no longer reachable from here. It could screen nothing LODNARB dispatches:
// two of its tools exist in no dispatcher and its `set_timer` takes
// `duration_seconds`, which LODNARB's does not have.

import { screenToolCallV2 } from "./grounding";
import type { Language } from "../orchestrator/types";
import type { RouterCallVerdict, RouterToolCall } from "./types";

/**
 * A screen: one proposed call, the user's own words, and the language, in; one
 * verdict out.
 *
 * Note the parameters. None of them is a score the model chose, and there is
 * deliberately nowhere for a fourth.
 */
export type RouterCallScreen = (
  call: RouterToolCall,
  text: string,
  lang: Language,
) => RouterCallVerdict;

/** The screen in use: tool schema v2. */
export const screenToolCall: RouterCallScreen = screenToolCallV2;

/** Every proposed call, screened. Order is preserved so a log lines up with it. */
export function screenToolCalls(
  calls: readonly RouterToolCall[],
  text: string,
  lang: Language = "en",
  screen: RouterCallScreen = screenToolCall,
): RouterCallVerdict[] {
  return calls.map((call) => screen(call, text, lang));
}
