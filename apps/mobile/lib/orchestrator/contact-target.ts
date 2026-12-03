// The question asked of a contact-targeting action before its confirmation card
// is built:
//
//     does this value name ONE person in this address book?
//
// WHY A SCREEN BEFORE THE CARD AND NOT JUST AT LAUNCH
//
// `resolveContactNumber` has always refused an ambiguous target, so nothing was
// ever dialled for one. But it runs inside `makeCall` / `sendSms`, which is
// AFTER the confirm gate, so "Call Irene or Tommaso" produced a Confirm/Cancel
// card reading "Start a phone call to a contact or number" for a target that
// could not be dialled at all. The user taps Confirm on that description — and
// only then is told the request named two people. Two facts about one turn,
// delivered in the wrong order:
//
//     card    "I am about to call someone."     (executable, apparently)
//     launch  "Which of the two did you mean?"  (after the approval)
//
// A confirmation card is a statement that an action is ready to run. Offering
// one for a target LODNARB already knows it cannot resolve is the same defect
// `lib/guards/admission.ts` is placed before the gate to avoid, and this is the
// same placement for the half of that rule the guards cannot answer.
//
// WHY IT IS NOT IN `lib/guards/`
//
// It needs the address book. Every rule in `lib/guards/` is a pure reading of
// the user's words — no I/O, no platform, synchronous — and `contactAlternative`
// says so explicitly where it returns null for a value that SPANS an
// alternation: "Irene or Tommaso" may be the real name of a real entry, and the
// only thing that can settle it is exact contact resolution. This is that
// resolution, consulted one step earlier than it used to be.
//
// THERE IS NO SECOND PARSER HERE
//
// Nothing in this file reads the value. It calls `resolveContactNumber` and
// reports what that returns, so the narrowest-first order stays in one place:
// a phone number, then an EXACT whole-string name — which is what keeps a real
// "Rock or Roll Pizzeria" dialable — then a syntactic either/or, then a single
// partial match, then several. Restating any part of that ladder here is how
// the card and the launch would come to disagree about one address book.
//
// IT ONLY WITHHOLDS, AND ONLY FOR AMBIGUITY
//
// `ambiguous` is the one failure that must be answered before approval, because
// it is the one where LODNARB would otherwise be asking the user to approve a
// CHOICE it has not made. `permission` and `not_found` keep their existing
// timing: they are reported by the launch, they name no candidates, and a
// confirmation card for them is wrong only about whether the action will
// succeed, not about who it is aimed at. Widening this screen to cover them
// would also mean refusing an action because the user had not yet granted
// READ_CONTACTS, which is a different turn's problem.
//
// Dispatch still screens the same thing afterwards, as `lib/guards/admission.ts`
// is checked at both the gate and the dispatcher: this is the earlier of the
// two, and the one that keeps an unresolvable target off the screen.

import { resolveContactNumber, unresolvedContactMessage } from "../native/contacts";
import type { Language } from "./types";

/** Tools whose target is a person in the address book. */
const CONTACT_TOOLS = new Set(["make_call", "send_sms"]);

export interface UnresolvedContactTarget {
  /** One structural line, in English, for diagnostics and logs. */
  reason: string;
  /** What the user is told, in their language — the launch's own wording. */
  message: string;
}

/**
 * Why this call must not be offered for confirmation, or null when it may be.
 *
 * Null for every tool that does not target a contact, for a missing or empty
 * `contact`, and for a value that resolves to exactly one person. Null as well
 * when the lookup itself throws: a screen that cannot reach the address book has
 * learned nothing, and turning that into a refusal would make an expo-contacts
 * failure look like an ambiguous request. The launch remains the backstop.
 */
export async function unresolvedContactTarget(
  tool: string,
  parameters: Record<string, unknown>,
  lang: Language,
): Promise<UnresolvedContactTarget | null> {
  if (!CONTACT_TOOLS.has(tool)) return null;
  const contact = parameters.contact;
  if (typeof contact !== "string" || contact.trim().length === 0) return null;
  const value = contact.trim();

  let resolved;
  try {
    resolved = await resolveContactNumber(value);
  } catch {
    return null;
  }

  if (resolved.ok || resolved.reason !== "ambiguous") return null;

  const { message, error } = unresolvedContactMessage(resolved, value, lang);
  return {
    reason: `${tool} was given contact "${value}", and ${error} — LODNARB does not choose between them`,
    message,
  };
}
