// Address-book access via expo-contacts. Handles the READ_CONTACTS runtime
// permission and shapes results for the model. Fully on-device.

// expo-contacts 58 turned the root export into a new object API whose old
// functions are deprecated stubs that THROW at runtime. The legacy entry keeps
// the exact SDK 55 functions this module was written against.
import * as Contacts from "expo-contacts/legacy";
import type { ToolCallResult, Language } from "../orchestrator/types";
// A pure reading of the value, from the module that owns the name vocabulary the
// admission guard screens with. Restating "is this an either/or?" here would let
// the two halves of one rule drift apart.
import { contactDisjunction } from "../guards/utterance";

/**
 * What resolving one contact reference came to.
 *
 * `ambiguous` exists because the alternative is worse than a failure. The lookup
 * used to take the FIRST name that contained the query, so "call Anna" in an
 * address book holding Anna Rossi and Anna Bianchi dialled whichever one the
 * platform happened to return first — silently, with a confirmation naming only
 * "Anna". Picking a person for the user is not a thing LODNARB does, and it cannot
 * be undone by an apology afterwards.
 *
 * It carries the candidate names so the caller can ask about them rather than
 * saying only that something was unclear.
 */
export type ResolveResult =
  | { ok: true; name: string; number: string }
  | { ok: false; reason: "permission" | "not_found" }
  | { ok: false; reason: "ambiguous"; matches: string[] };

/**
 * What to tell the user about a lookup that did not resolve, and what to log.
 *
 * Lives here, beside `ResolveResult`, because the three failures are this
 * module's own vocabulary and more than one caller has to describe them: the
 * call/SMS launchers report them after the fact, and
 * `lib/orchestrator/contact-target.ts` reports the ambiguous one BEFORE a
 * confirmation card is built. Two copies of the wording would drift, and the
 * drift would show up as a confirmation card and a failure message disagreeing
 * about the same address book.
 *
 * Three failures, three different things to say, because they call for three
 * different things from the user:
 *
 *   permission  don't claim the contact is absent when we simply weren't allowed
 *               to look.
 *   ambiguous   the value could be more than one person. LODNARB does not choose
 *               between them and does not open anything — it names them and asks.
 *               Answering with the first match is how a call goes to the wrong
 *               Anna. TWO shapes reach here and the wording covers both: several
 *               address-book rows match one name, or the value is itself an
 *               either/or ("Irene or Tommaso") with no entry of its own, where
 *               nothing "matched" at all and saying so would be wrong.
 *   not_found   nothing matched.
 */
export function unresolvedContactMessage(
  failure: Extract<ResolveResult, { ok: false }>,
  contact: string,
  lang: Language,
): { message: string; error: string } {
  if (failure.reason === "permission") {
    return {
      message:
        lang === "it"
          ? "Mi servono i permessi per accedere ai contatti."
          : "I need permission to access your contacts.",
      error: "permission denied",
    };
  }
  if (failure.reason === "ambiguous") {
    const names = failure.matches.join(", ");
    return {
      message:
        lang === "it"
          ? `"${contact}" può essere più di un contatto (${names}). Quale?`
          : `"${contact}" could be more than one contact (${names}). Which one?`,
      error: `ambiguous contact: ${failure.matches.length} candidates`,
    };
  }
  return {
    message:
      lang === "it"
        ? `Non ho trovato un numero per "${contact}".`
        : `Couldn't find a number for "${contact}".`,
    error: "no matching contact",
  };
}

async function hasContactsPermission(): Promise<boolean> {
  const { status } = await Contacts.requestPermissionsAsync();
  return status === "granted";
}

// Returns contacts matching `query` (by name), each with their phone numbers,
// as ToolCallResult.data for the model to summarize in natural language.
// Only the failure messages are user-facing (success feeds a follow-up answer).
export async function searchContacts(
  query: string,
  lang: Language,
): Promise<ToolCallResult> {
  const q = query?.trim();
  if (!q) {
    return {
      success: false,
      message:
        lang === "it" ? "Manca il nome da cercare." : "Missing a name to search for.",
      error: "query is empty",
    };
  }

  if (!(await hasContactsPermission())) {
    return {
      success: false,
      message:
        lang === "it"
          ? "Mi servono i permessi per accedere ai contatti."
          : "I need permission to access your contacts.",
    };
  }

  try {
    const { data } = await Contacts.getContactsAsync({
      name: q,
      fields: [Contacts.Fields.Name, Contacts.Fields.PhoneNumbers],
    });
    // Filter client-side too: name matching in getContactsAsync is unreliable
    // across Android versions, so never trust it to have narrowed the list.
    const needle = q.toLowerCase();
    const matches = data
      .filter((c) => (c.name ?? "").toLowerCase().includes(needle))
      .slice(0, 10)
      .map((c) => ({
        name: c.name ?? "(no name)",
        numbers: (c.phoneNumbers ?? [])
          .map((p) => p.number)
          .filter((n): n is string => !!n),
      }));

    return {
      success: true,
      message: `Found ${matches.length} contact(s)`,
      data: JSON.stringify(matches),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message:
        lang === "it" ? "Ricerca contatti non riuscita." : "Failed to search contacts.",
      error: msg,
    };
  }
}

/**
 * Resolves a contact name, a raw number or a contact id to a dialable number.
 *
 * FOUR ANSWERS, NOT TWO, and the fourth one is the point. A missing permission, a
 * genuine no-match and a real hit were always distinguished; what was missing was
 * "more than one person matches", which used to resolve to whichever candidate
 * the platform listed first.
 *
 * The order below is narrowest first, because a broader rule must never decide
 * something a narrower one could have settled:
 *
 *   1. a phone number     the value IS the number; nothing to look up.
 *   2. an exact full name  "Anna Rossi" in a book holding Anna Rossi and Anna
 *                          Bianchi is not ambiguous — the user named one of them.
 *                          This is also the escape hatch for a real entry whose
 *                          name contains an ordinary word like "or".
 *   3. an either/or value → `ambiguous`. "Irene or Tommaso" with no entry of its
 *                          own is two people, and used to come back `not_found`,
 *                          which says the wrong thing: the lookup did not fail,
 *                          the request named two people. Below the exact match on
 *                          purpose — that is what keeps "Rock or Roll Pizzeria"
 *                          dialable.
 *   4. exactly one partial match.
 *   5. several            → `ambiguous`. Never the first of them.
 *
 * A contact id is tried only when the name search found nothing, which is both
 * cheaper and unambiguous: an id names exactly one row.
 */
export async function resolveContactNumber(input: string): Promise<ResolveResult> {
  const value = input?.trim();
  if (!value) return { ok: false, reason: "not_found" };

  // Already a phone number? Only FORMATTING is stripped — spaces, brackets,
  // hyphens, dots, slashes — and at least 3 digits must remain, so junk like
  // "+-+" falls through to the name lookup.
  //
  // Stripping every non-digit instead (which is what this used to do) made any
  // value with three digits in it a phone number: a contact id became the number
  // "329147", and a name with a digit in it would have gone the same way. What
  // separates a number from a name is that a number has no letters in it, and
  // that is now the test.
  const normalized = value.replace(/[\s()\-./]/g, "");
  if (/^\+?\d{3,}$/.test(normalized)) {
    return { ok: true, name: value, number: normalized };
  }

  if (!(await hasContactsPermission())) return { ok: false, reason: "permission" };

  const { data } = await Contacts.getContactsAsync({
    name: value,
    fields: [Contacts.Fields.Name, Contacts.Fields.PhoneNumbers],
  });

  // Client-side filtering, for the reason `searchContacts` gives: name matching
  // in `getContactsAsync` is unreliable across Android versions, so it is never
  // trusted to have narrowed anything. Only contacts with a number are
  // candidates — one without is not a person this can reach.
  const needle = collapse(value);
  const candidates = data.filter(
    (c) => collapse(c.name ?? "").includes(needle) && firstNumber(c) !== null,
  );

  // An exact full-name match settles it, even when other contacts also contain
  // the string. Several contacts sharing one exact name is genuinely ambiguous.
  const exact = candidates.filter((c) => collapse(c.name ?? "") === needle);
  if (exact.length === 1) return resolved(exact[0], value);

  // No entry carries this name, and the name is shaped like a choice between two
  // people. LODNARB names them and asks; it never takes a side, and it never calls
  // this a failed lookup — see step 3 of the doc comment above.
  if (exact.length === 0) {
    const alternatives = contactDisjunction(value);
    if (alternatives) return { ok: false, reason: "ambiguous", matches: alternatives };
  }

  if (candidates.length === 0) {
    const byId = await contactById(value);
    return byId ?? { ok: false, reason: "not_found" };
  }

  if (exact.length === 0 && candidates.length === 1) return resolved(candidates[0], value);

  const pool = exact.length > 1 ? exact : candidates;
  return {
    ok: false,
    reason: "ambiguous",
    matches: [...new Set(pool.map((c) => c.name ?? "(no name)"))].slice(0, 5),
  };
}

/** Lowercased with whitespace collapsed, so "Anna  Rossi" and "anna rossi" match. */
function collapse(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

/** The contact's first usable number, or null. */
function firstNumber(contact: Contacts.Contact): string | null {
  const number = (contact.phoneNumbers ?? []).map((p) => p.number).find((n) => !!n);
  return number ?? null;
}

function resolved(contact: Contacts.Contact, fallbackName: string): ResolveResult {
  const number = firstNumber(contact);
  if (number === null) return { ok: false, reason: "not_found" };
  return {
    ok: true,
    name: contact.name ?? fallbackName,
    number: number.replace(/[^\d+]/g, ""),
  };
}

/**
 * The contact with this id, when the value is one.
 *
 * Attempted only after a name search came back empty, and tolerant of a runtime
 * that has no such lookup: an id is a caller-supplied identifier (the MCP server
 * can hold one) and is never something the user spoke, so failing quietly back to
 * `not_found` is the honest outcome.
 */
async function contactById(value: string): Promise<ResolveResult | null> {
  if (/\s/.test(value) || value.length < 8) return null;
  try {
    const contact = await Contacts.getContactByIdAsync(value, [
      Contacts.Fields.Name,
      Contacts.Fields.PhoneNumbers,
    ]);
    if (!contact || firstNumber(contact) === null) return null;
    return resolved(contact, value);
  } catch {
    return null;
  }
}
