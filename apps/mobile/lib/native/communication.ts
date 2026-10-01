// Phone call / SMS launchers. Resolves a contact name (or raw number) to a
// number, then opens the dialer / messaging app via RN Linking. Opening the
// dialer (not auto-calling) needs no CALL_PHONE permission and keeps the user
// in control — they place the call / send the message themselves.

import { Linking } from "react-native";
import type { ToolCallResult, Language } from "../orchestrator/types";
import {
  resolveContactNumber,
  unresolvedContactMessage,
  type ResolveResult,
} from "./contacts";

// Localized message for a contact that couldn't be resolved.
//
// The wording itself belongs to `contacts.ts`, beside the result type it
// describes, because the ambiguous case is now also reported BEFORE a
// confirmation card is built (`lib/orchestrator/contact-target.ts`). One copy of
// the sentence means a card that is withheld and a launch that fails cannot
// describe the same address book differently.
function unresolvedResult(
  failure: Extract<ResolveResult, { ok: false }>,
  contact: string,
  lang: Language,
): ToolCallResult {
  return { success: false, ...unresolvedContactMessage(failure, contact, lang) };
}

export async function makeCall(
  contact: string,
  lang: Language,
): Promise<ToolCallResult> {
  const resolved = await resolveContactNumber(contact);
  if (!resolved.ok) return unresolvedResult(resolved, contact, lang);

  try {
    await Linking.openURL(`tel:${resolved.number}`);
    return {
      success: true,
      message: lang === "it" ? `Chiamo ${resolved.name}` : `Calling ${resolved.name}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: lang === "it" ? "Chiamata non riuscita." : "Failed to start call.",
      error: msg,
    };
  }
}

export async function sendSms(
  contact: string,
  text: string,
  lang: Language,
): Promise<ToolCallResult> {
  const resolved = await resolveContactNumber(contact);
  if (!resolved.ok) return unresolvedResult(resolved, contact, lang);

  // sms:<number>?body=<text> opens the messaging app with the message
  // pre-filled; the user taps send.
  const url = `sms:${resolved.number}?body=${encodeURIComponent(text ?? "")}`;
  try {
    await Linking.openURL(url);
    return {
      success: true,
      message:
        lang === "it"
          ? `Messaggio per ${resolved.name} pronto da inviare`
          : `Message to ${resolved.name} ready to send`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message:
        lang === "it"
          ? "Impossibile aprire l'app messaggi."
          : "Failed to open the messaging app.",
      error: msg,
    };
  }
}
