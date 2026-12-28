// What an action is called at each point of its life (G23, BUGS #123).
//
// One vocabulary for every surface that shows an action: thread chat (the card and the bubble it
// becomes), the assistant card, a conversation an assistant turn was transferred into, and the
// response-metadata line.
//
//   proposed               a tool call exists; nothing has been decided about it yet
//   awaiting_confirmation  shown to the user with Confirm / Cancel; nothing has run
//   dispatched             handed to Android or another app, which owns completion from there
//                          (a call placed, an SMS composer or calendar editor opened); LODNARB
//                          cannot attest that the user finished it
//   completed              the action itself succeeded (alarm, timer, reminder armed)
//   failed                 dispatched and did not complete
//   refused                LODNARB's guards (or the lock policy) stopped it before anything ran
//   cancelled              the user declined it, or the card was dropped unanswered
//
// THE RULE: completion is claimed only from an actual successful result. A proposal is worded as
// a question; a result is worded from the result. The sentence a user reads before approving an
// action is LODNARB's own, built here from the call's own arguments, never a model's prose
// (a model that writes "Done!" next to a proposal is describing something that has not happened).
//
// Pure: no device, no clock reads (the caller passes `now`), no storage.

import { addDays, localDateStr, pad2 } from "./date-utils";
import { toolDescription } from "../tools/tool-registry";
import type { Language, ToolCallResult } from "./types";

export type ActionLifecycle =
  | "proposed"
  | "awaiting_confirmation"
  | "dispatched"
  | "completed"
  | "failed"
  | "refused"
  | "cancelled";

/** The sentences one action needs. `completed` is used only for a successful result. */
export interface ActionWording {
  /** A question: what the user is asked to approve. */
  pending: string;
  /** Said only after a successful result. */
  completed: string;
  /** Dispatched and did not complete. The result's own reason is appended by `outcomeText`. */
  failed: string;
  /** Declined or dropped: nothing was done. */
  cancelled: string;
  /**
   * `dispatched` when a successful result means "handed to another app" rather than "done"
   * (calls, SMS, calendar editor, navigation). Then the result's own message is the receipt.
   */
  successState: "completed" | "dispatched";
}

/** The value written into a stored tool call so a later render needs no clock. */
export type StoredActionWording = Omit<ActionWording, "successState"> & {
  successState: ActionWording["successState"];
};

// ── Shared phrase pieces ──────────────────────────────────────────────────────

/** The day, relative to `now`, in the words the user just used. */
export function dayPhrase(target: Date, now: Date, lang: Language): string {
  const t = localDateStr(target);
  if (t === localDateStr(now)) return lang === "it" ? "oggi" : "today";
  if (t === localDateStr(addDays(now, 1))) return lang === "it" ? "domani" : "tomorrow";
  return t;
}

export function formatDuration(seconds: number, lang: Language): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const parts: string[] = [];
  const unit = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  if (lang === "it") {
    if (h) parts.push(unit(h, "ora", "ore"));
    if (m) parts.push(unit(m, "minuto", "minuti"));
    if (s) parts.push(unit(s, "secondo", "secondi"));
    return parts.join(" e ");
  }
  if (h) parts.push(unit(h, "hour", "hours"));
  if (m) parts.push(unit(m, "minute", "minutes"));
  if (s) parts.push(unit(s, "second", "seconds"));
  return parts.join(" ");
}

function hhmm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// Android's AlarmClock.ACTION_SET_ALARM cannot schedule a specific date: it always arms the next
// occurrence of the time. When the parsed date IS that next occurrence the alarm is exactly what
// the user asked for; when it isn't, say so rather than promising something Android won't do.
export function alarmCaveat(time: string, date: string | undefined, now: Date, lang: Language): string {
  if (!date) return "";
  const [h, m] = time.split(":").map(Number);
  const todayAt = new Date(now);
  todayAt.setHours(h, m, 0, 0);
  const next = todayAt.getTime() > now.getTime() ? todayAt : addDays(todayAt, 1);
  if (localDateStr(next) === date) return "";
  return lang === "it"
    ? ` (Android imposta la prossima occorrenza di questo orario, non il ${date}.)`
    : ` (Android arms the next occurrence of this time, not ${date}.)`;
}

/** "Cancelled: no alarm was set." The two phrases are the same fact in each language. */
function nothingDone(lang: Language, en: string, it: string): string {
  return lang === "it" ? `Annullato: ${it}.` : `Cancelled: ${en}.`;
}

// ── Per-action wording ────────────────────────────────────────────────────────

export function alarmWording(
  a: { time: string; date?: string; label?: string },
  now: Date,
  lang: Language,
): ActionWording {
  const when = a.date ? ` ${dayPhrase(new Date(`${a.date}T00:00:00`), now, lang)}` : "";
  // No label in the sentence, as before: the label is shown by the Clock app, and the parser's
  // label can still absorb opening words (BUGS #121).
  const label = "";
  const caveat = alarmCaveat(a.time, a.date, now, lang);
  return lang === "it"
    ? {
        pending: `Imposto una sveglia alle ${a.time}${when}${label}?${caveat}`,
        completed: `Sveglia alle ${a.time}${when}${label}${caveat}`,
        failed: `La sveglia delle ${a.time}${when} non è stata impostata.`,
        cancelled: nothingDone(lang, "no alarm was set", "nessuna sveglia impostata"),
        successState: "completed",
      }
    : {
        pending: `Set an alarm for ${a.time}${when}${label}?${caveat}`,
        completed: `Alarm set for ${a.time}${when}${label}${caveat}`,
        failed: `The alarm for ${a.time}${when} was not set.`,
        cancelled: nothingDone(lang, "no alarm was set", "nessuna sveglia impostata"),
        successState: "completed",
      };
}

export function timerWording(
  a: { seconds: number; label?: string; warningSeconds?: number },
  lang: Language,
): ActionWording {
  const pretty = formatDuration(a.seconds, lang);
  const label = a.label ? ` (${a.label})` : "";
  const warn = a.warningSeconds ? formatDuration(a.warningSeconds, lang) : null;
  if (lang === "it") {
    const w = warn ? `, con un avviso a ${warn}` : "";
    return {
      pending: `Imposto un timer di ${pretty}${label}${w}?`,
      completed: `Timer di ${pretty}${label}${w}`,
      failed: `Il timer di ${pretty} non è stato impostato.`,
      cancelled: nothingDone(lang, "no timer was set", "nessun timer impostato"),
      successState: "completed",
    };
  }
  const w = warn ? `, with a warning at ${warn}` : "";
  return {
    pending: `Set a timer for ${pretty}${label}${w}?`,
    completed: `Timer set for ${pretty}${label}${w}`,
    failed: `The timer for ${pretty} was not set.`,
    cancelled: nothingDone(lang, "no timer was set", "nessun timer impostato"),
    successState: "completed",
  };
}

export function reminderWording(a: { text: string; at: Date }, now: Date, lang: Language): ActionWording {
  const when = `${dayPhrase(a.at, now, lang)} ${hhmm(a.at)}`;
  return lang === "it"
    ? {
        pending: `Imposto un promemoria ${when}: ${a.text}?`,
        completed: `Promemoria ${when}: ${a.text}`,
        failed: `Il promemoria ${when} non è stato impostato.`,
        cancelled: nothingDone(lang, "no reminder was set", "nessun promemoria impostato"),
        successState: "completed",
      }
    : {
        pending: `Set a reminder ${when}: ${a.text}?`,
        completed: `Reminder ${when}: ${a.text}`,
        failed: `The reminder ${when} was not set.`,
        cancelled: nothingDone(lang, "no reminder was set", "nessun promemoria impostato"),
        successState: "completed",
      };
}

export function eventWording(a: { title: string; start: Date }, now: Date, lang: Language): ActionWording {
  const when = `${dayPhrase(a.start, now, lang)} ${hhmm(a.start)}`;
  // `completed` is the deterministic layer's existing receipt line. Success means the calendar
  // editor opened: the native result says so ("… confirm to save"), and that is what is shown.
  return lang === "it"
    ? {
        pending: `Creo l'evento "${a.title}" ${when}?`,
        completed: `Evento "${a.title}" ${when}`,
        failed: `L'evento "${a.title}" non è stato creato.`,
        cancelled: nothingDone(lang, "no event was created", "nessun evento creato"),
        successState: "dispatched",
      }
    : {
        pending: `Create the event "${a.title}" ${when}?`,
        completed: `Event "${a.title}" ${when}`,
        failed: `The event "${a.title}" was not created.`,
        cancelled: nothingDone(lang, "no event was created", "nessun evento creato"),
        successState: "dispatched",
      };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** "YYYY-MM-DDTHH:MM[:SS]" local, as the tool schemas specify. */
function localDate(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s.length === 16 ? `${s}:00` : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Tools that ARE device actions with their own wording here. Others (`general_chat`, read tools) are not. */
const WORDED_ACTIONS = new Set([
  "set_alarm",
  "set_timer",
  "set_reminder",
  "create_event",
  "make_call",
  "send_sms",
  "navigate_to",
]);

/**
 * What a successful result means for a tool: the action itself happened (`completed`), or it was
 * handed to another app that owns the rest (`dispatched`). Unknown tools are `dispatched`: the
 * stronger claim needs a reason.
 */
export function successStateOf(tool: string): "completed" | "dispatched" {
  return tool === "set_alarm" || tool === "set_timer" || tool === "set_reminder" ? "completed" : "dispatched";
}

/** Does this tool name a device action this module words? */
export function isWordedAction(tool: string): boolean {
  return WORDED_ACTIONS.has(tool);
}

/**
 * The wording for ANY tool call, from its own arguments. Used for model- and router-proposed
 * calls, which arrive as structure; the deterministic layer builds the same wording from its
 * intent (`lib/scheduling/intent-to-tool.ts`). Unknown or malformed arguments fall back to the
 * registry's own description, never to a guess.
 */
export function actionWording(
  tool: string,
  parameters: Record<string, unknown>,
  lang: Language,
  now: Date,
): ActionWording {
  switch (tool) {
    case "set_alarm": {
      const time = str(parameters.time);
      if (time) return alarmWording({ time, date: str(parameters.date), label: str(parameters.label) }, now, lang);
      break;
    }
    case "set_timer": {
      const minutes = typeof parameters.minutes === "number" ? parameters.minutes : Number(parameters.minutes);
      if (Number.isFinite(minutes) && minutes > 0) {
        return timerWording({ seconds: Math.round(minutes * 60), label: str(parameters.label) }, lang);
      }
      break;
    }
    case "set_reminder": {
      const text = str(parameters.text);
      const at = localDate(parameters.datetime);
      if (text && at) return reminderWording({ text, at }, now, lang);
      break;
    }
    case "create_event": {
      const title = str(parameters.title);
      const start = localDate(parameters.start);
      if (title && start) return eventWording({ title, start }, now, lang);
      break;
    }
    case "make_call": {
      const who = str(parameters.contact);
      if (who) {
        return lang === "it"
          ? { pending: `Chiamo ${who}?`, completed: `Chiamo ${who}`, failed: `La chiamata a ${who} non è partita.`, cancelled: nothingDone(lang, "no call was made", "nessuna chiamata"), successState: "dispatched" }
          : { pending: `Call ${who}?`, completed: `Calling ${who}`, failed: `The call to ${who} did not start.`, cancelled: nothingDone(lang, "no call was made", "nessuna chiamata"), successState: "dispatched" };
      }
      break;
    }
    case "send_sms": {
      const who = str(parameters.contact);
      const text = str(parameters.text);
      if (who) {
        const body = text ? `: “${text}”` : "";
        return lang === "it"
          ? { pending: `Scrivo un SMS a ${who}${body}?`, completed: `SMS per ${who} pronto da inviare`, failed: `L'SMS per ${who} non è stato preparato.`, cancelled: nothingDone(lang, "no SMS was sent", "nessun SMS"), successState: "dispatched" }
          : { pending: `Text ${who}${body}?`, completed: `SMS to ${who} ready to send`, failed: `The SMS to ${who} was not prepared.`, cancelled: nothingDone(lang, "no SMS was sent", "nessun SMS"), successState: "dispatched" };
      }
      break;
    }
    case "navigate_to": {
      const dest = str(parameters.destination);
      if (dest) {
        return lang === "it"
          ? { pending: `Avvio la navigazione verso ${dest}?`, completed: `Navigazione verso ${dest}`, failed: `La navigazione verso ${dest} non è partita.`, cancelled: nothingDone(lang, "navigation was not started", "nessuna navigazione"), successState: "dispatched" }
          : { pending: `Navigate to ${dest}?`, completed: `Navigating to ${dest}`, failed: `Navigation to ${dest} did not start.`, cancelled: nothingDone(lang, "navigation was not started", "nessuna navigazione"), successState: "dispatched" };
      }
      break;
    }
  }
  const desc = toolDescription(tool, lang) ?? tool.replace(/_/g, " ");
  return lang === "it"
    ? { pending: `Proposta: ${desc}. Confermi?`, completed: `Fatto: ${desc}`, failed: `Non completato: ${desc}.`, cancelled: `Annullato: ${desc}.`, successState: "dispatched" }
    : { pending: `Proposed: ${desc}. Confirm?`, completed: `Done: ${desc}`, failed: `Not completed: ${desc}.`, cancelled: `Cancelled: ${desc}.`, successState: "dispatched" };
}

// ── State and outcome ─────────────────────────────────────────────────────────

/** The result chat stores when the user declines a card (`chat-store` `resolveConfirmation`). */
export function isDeclinedResult(result: ToolCallResult | null | undefined): boolean {
  return !!result && !result.success && result.error === "declined";
}

/**
 * Where an action stands, from what is actually recorded about it.
 *
 * `awaiting` is whether a Confirm/Cancel card is live for it right now. With no result and no
 * live card, the proposal was never answered here: nothing ran, so it reads as cancelled.
 */
export function actionLifecycle(
  result: ToolCallResult | null | undefined,
  opts: { awaiting?: boolean; successState?: "completed" | "dispatched" } = {},
): ActionLifecycle {
  if (!result) return opts.awaiting ? "awaiting_confirmation" : "cancelled";
  if (result.lockEscalation) return "refused";
  if (isDeclinedResult(result)) return "cancelled";
  if (!result.success) return "failed";
  return opts.successState ?? "completed";
}

/**
 * The sentence for an action that has an outcome. Completion is worded only from a successful
 * result; a dispatched action shows the result's own receipt (it says what was handed over); a
 * failure keeps the result's reason.
 */
export function outcomeText(
  wording: Pick<ActionWording, "completed" | "failed" | "cancelled" | "successState">,
  result: ToolCallResult | null | undefined,
  lang: Language,
): string {
  const state = actionLifecycle(result, { successState: wording.successState });
  switch (state) {
    case "completed":
      return result?.notice ? `${wording.completed}. ${result.notice}` : wording.completed;
    case "dispatched":
      return result?.message?.trim() ? result.message : wording.completed;
    case "failed":
    case "refused": {
      const why = result?.message?.trim();
      return why ? `${wording.failed} ${why}` : wording.failed;
    }
    case "cancelled":
      return wording.cancelled;
    default:
      return lang === "it" ? "Nessun risultato registrato." : "No result recorded.";
  }
}

/** The lifecycle in words, for metadata lines. English: the metadata line is a debug surface. */
export const LIFECYCLE_LABELS: Record<ActionLifecycle, string> = {
  proposed: "proposed",
  awaiting_confirmation: "awaiting confirmation",
  dispatched: "dispatched (handed to the app)",
  completed: "completed",
  failed: "failed",
  refused: "refused by LODNARB",
  cancelled: "cancelled; nothing was done",
};
