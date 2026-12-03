// Where the right to schedule something comes from on the model route.
//
// Conversation history is CONTEXT, never AUTHORITY. A model's tool proposal,
// assistant prose, a tool result and a refused call all sit in the transcript,
// and none of them is the user asking for anything — so the transcript is not
// read here at all. What may authorize a model-proposed scheduling call is a
// fact LODNARB's own deterministic parser established about the USER's words:
//
//   new-request    THIS utterance is a scheduling request the parser recognized
//                  and deliberately left to the model to finish
//                  (`ScheduleParse.deferred` — today a calendar event it cannot
//                  title or time).
//   continuation   this utterance is a validated answer to a clarification the
//                  parser asked in THIS conversation (`answerClarification`),
//                  and the completed request is such a hand-off.
//
// Everything else is no authority: a question about alarms, a negation, "now",
// a reply to an assistant's offer, another model's hallucinated set_alarm. In
// practice almost every scheduling request is answered by the parser before
// any model runs, which is the point — the model route rarely needs one.
//
// Built from a parse only. The brand means a caller cannot assemble one from a
// string it found somewhere; it has to have a parse that says so.

import type { Family } from "./triggers";
import type { ScheduleParse } from "./parse";

declare const issuedByParser: unique symbol;

/** The user's deterministically recognized request for one scheduling family. */
export interface SchedulingAuthority {
  readonly basis: "new-request" | "continuation";
  readonly family: Family;
  readonly [issuedByParser]: true;
}

/** The authority a parse grants a model-proposed call, or null for none. */
export function schedulingAuthorityFrom(
  parsed: ScheduleParse,
  basis: SchedulingAuthority["basis"],
): SchedulingAuthority | null {
  if (parsed.status !== "none" || !parsed.deferred) return null;
  return { basis, family: parsed.deferred } as SchedulingAuthority;
}

/** The family each scheduling tool arms. Exact: authority for one is not another. */
export const TOOL_FAMILY: Readonly<Record<string, Family>> = {
  set_alarm: "alarm",
  set_timer: "timer",
  set_reminder: "reminder",
  create_event: "calendar",
};
