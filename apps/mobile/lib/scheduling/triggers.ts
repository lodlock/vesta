// The scheduling families and the words that name them.
//
// A module of its own, and not part of `parse.ts`, because two layers need the
// same vocabulary and neither may own it:
//
//   `parse.ts`              detects which family an utterance asks for.
//   `lib/guards/utterance.ts`  detects which action a request LEADS with, so it
//                           can refuse an action that was only mentioned inside
//                           another one's content.
//
// Having the guards import the table from `parse.ts` would make the two files
// circular; restating it there would let the two drift, and the drift would be a
// family the parser recognizes and the guards do not — a guard that stops
// applying without failing a test. One table, imported twice, is neither.

import type { Language } from "../orchestrator/types";

/**
 * The four shapes of scheduling command the parser recognizes.
 *
 * Named by `lib/router/temporal.ts` as well: a routed call has already been
 * classified by a router model, and the reconciliation screen reads the utterance
 * AS that family in order to re-derive the temporal value LODNARB itself would have
 * produced.
 */
export type Family = "timer" | "alarm" | "reminder" | "calendar";

/** The words that name each scheduling family, per language. */
export const SCHEDULING_TRIGGERS: Record<Language, Record<Family, string[]>> = {
  en: {
    timer: ["timer", "timers", "countdown", "time me"],
    alarm: ["alarm", "wake me", "wake up", "set an alarm"],
    reminder: ["remind me", "reminder", "remind"],
    calendar: ["schedule", "appointment", "meeting", "calendar", "book"],
  },
  it: {
    timer: ["timer", "conto alla rovescia"],
    alarm: ["sveglia", "svegliami", "sveglie"],
    reminder: ["ricordami", "promemoria", "ricordamelo"],
    calendar: ["appuntamento", "evento", "agenda", "calendario", "fissa"],
  },
};
