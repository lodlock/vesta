// Maps a resolved ScheduleIntent onto the EXISTING tool call, and writes the
// confirmation the user sees. Nothing here talks to the device: the call goes
// through the same tool-dispatcher → SystemActionsModule path as a model-routed
// call, so validation, the confirmation gate and the Android intents are
// unchanged. The parser only decides WHAT to ask for, never how it runs.

import { localDateStr, pad2, addDays } from "../orchestrator/date-utils";
import type { Language } from "../orchestrator/types";
import type { AmbiguityDetail, AmbiguityReason, ScheduleIntent } from "./parse";

export interface ResolvedToolCall {
  tool: string;
  parameters: Record<string, unknown>;
  message: string;
}

// "YYYY-MM-DDTHH:MM:SS" in LOCAL time — what the tool schemas specify and what
// the native side parses as a local datetime.
function localIso(d: Date): string {
  return `${localDateStr(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`;
}

function hhmm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatDuration(seconds: number, lang: Language): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const parts: string[] = [];
  const unit = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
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

// The day, relative to `now`, in words the user just used.
function dayPhrase(target: Date, now: Date, lang: Language): string {
  const t = localDateStr(target);
  if (t === localDateStr(now)) return lang === "it" ? "oggi" : "today";
  if (t === localDateStr(addDays(now, 1))) return lang === "it" ? "domani" : "tomorrow";
  return t;
}

// Android's AlarmClock.ACTION_SET_ALARM cannot schedule a specific date: it
// always arms the next occurrence of the time. When the parsed date IS that
// next occurrence the alarm is exactly what the user asked for; when it isn't,
// say so rather than confirming something Android won't do.
function alarmCaveat(time: string, date: string | undefined, now: Date, lang: Language): string {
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

/**
 * The tool calls an intent becomes, in the order they must run.
 *
 * Almost always one. A timer with a warning is two — Android's ACTION_SET_TIMER
 * takes one duration, so an earlier heads-up is simply a second, shorter timer.
 * The LAST call is the primary one: its message is the confirmation the user
 * sees, and it describes the whole request.
 */
export function intentToToolCalls(
  intent: ScheduleIntent,
  now: Date,
  lang: Language,
): ResolvedToolCall[] {
  if (intent.kind === "timerWithWarning") {
    const total = formatDuration(intent.durationSeconds, lang);
    const warn = formatDuration(intent.warningSeconds, lang);
    const warnLabel = intent.label
      ? `${intent.label} — ${lang === "it" ? "avviso" : "warning"}`
      : lang === "it"
        ? "Avviso"
        : "Warning";
    return [
      {
        tool: "set_timer",
        parameters: { minutes: intent.warningSeconds / 60, label: warnLabel },
        message:
          lang === "it"
            ? `Avviso a ${warn}`
            : `Warning at ${warn}`,
      },
      {
        tool: "set_timer",
        parameters: {
          minutes: intent.durationSeconds / 60,
          ...(intent.label ? { label: intent.label } : {}),
        },
        // The confirmation for the whole request: both timers, in the order the
        // user will meet them.
        message:
          lang === "it"
            ? `Timer di ${total}${intent.label ? ` (${intent.label})` : ""}, con un avviso a ${warn}`
            : `Timer set for ${total}${intent.label ? ` (${intent.label})` : ""}, with a warning at ${warn}`,
      },
    ];
  }
  return [intentToToolCall(intent, now, lang)];
}

export function intentToToolCall(
  intent: ScheduleIntent,
  now: Date,
  lang: Language,
): ResolvedToolCall {
  switch (intent.kind) {
    case "timerWithWarning": {
      // Unreachable: intentToToolCalls handles the pair. Kept so the switch
      // stays exhaustive if the type gains a case.
      return intentToToolCalls(intent, now, lang)[1];
    }
    case "timer": {
      const pretty = formatDuration(intent.durationSeconds, lang);
      return {
        tool: "set_timer",
        // set_timer's schema is in minutes; a sub-minute timer is a fraction,
        // which the native bridge converts back to whole seconds.
        parameters: {
          minutes: intent.durationSeconds / 60,
          ...(intent.label ? { label: intent.label } : {}),
        },
        message:
          lang === "it"
            ? `Timer di ${pretty}${intent.label ? ` (${intent.label})` : ""}`
            : `Timer set for ${pretty}${intent.label ? ` (${intent.label})` : ""}`,
      };
    }
    case "alarm": {
      const when = intent.date
        ? ` ${dayPhrase(new Date(`${intent.date}T00:00:00`), now, lang)}`
        : "";
      return {
        tool: "set_alarm",
        parameters: {
          time: intent.time,
          ...(intent.date ? { date: intent.date } : {}),
          ...(intent.label ? { label: intent.label } : {}),
        },
        message:
          (lang === "it"
            ? `Sveglia alle ${intent.time}${when}`
            : `Alarm set for ${intent.time}${when}`) +
          alarmCaveat(intent.time, intent.date, now, lang),
      };
    }
    case "reminder": {
      const when = `${dayPhrase(intent.dateTime, now, lang)} ${hhmm(intent.dateTime)}`;
      return {
        tool: "set_reminder",
        parameters: { text: intent.text, datetime: localIso(intent.dateTime) },
        message:
          lang === "it"
            ? `Promemoria ${when}: ${intent.text}`
            : `Reminder ${when}: ${intent.text}`,
      };
    }
    case "calendarEvent": {
      const when = `${dayPhrase(intent.start, now, lang)} ${hhmm(intent.start)}`;
      return {
        tool: "create_event",
        parameters: {
          title: intent.title,
          start: localIso(intent.start),
          ...(intent.end ? { end: localIso(intent.end) } : {}),
        },
        message:
          lang === "it"
            ? `Evento "${intent.title}" ${when}`
            : `Event "${intent.title}" ${when}`,
      };
    }
  }
}

// What to ask when the command was recognized but not safely resolvable. These
// are questions, never a best guess: the whole point of returning `ambiguous`
// is that arming the wrong time is worse than one more exchange.
export function clarificationFor(
  reason: AmbiguityReason,
  lang: Language,
  detail?: AmbiguityDetail,
): string {
  // The meridiem question names the hour it is asking about, because "AM or
  // PM?" on its own makes the user reconstruct what LODNARB heard. Twelve gets
  // its own wording: "12 AM" is the one form people reliably misread.
  const hour = detail?.hour12;
  const meridiemEn =
    hour === undefined || hour === 12
      ? "Do you mean 12 noon or 12 midnight?"
      : `Do you mean ${hour} AM or ${hour} PM?`;
  const meridiemIt =
    hour === undefined || hour === 12
      ? "Intendi mezzogiorno o mezzanotte?"
      : `Intendi le ${hour} del mattino o le ${hour + 12}?`;

  const en: Record<AmbiguityReason, string> = {
    "missing-duration": "How long should the timer be?",
    "missing-warning-time": "How long before the end should I warn you?",
    "missing-time": "What time should I set it for?",
    "missing-subject": "What should I remind you about?",
    "ambiguous-meridiem": meridiemEn,
    "compound-request":
      "That sounded like two things at once — which should I set first?",
    "out-of-range": "That duration doesn't look right — how long should it be?",
    "time-in-past": "That time has already passed — when should I set it for?",
    "unreadable-time": detail?.heard
      ? `I heard “${detail.heard}” but couldn't read it as a time. What time should I set it for? For example “7:01 PM” or “seven oh one PM”.`
      : "I couldn't read that as a time. What time should I set it for?",
  };
  const it: Record<AmbiguityReason, string> = {
    "missing-duration": "Di quanto deve essere il timer?",
    "missing-warning-time": "Quanto prima della fine devo avvisarti?",
    "missing-time": "A che ora lo imposto?",
    "missing-subject": "Cosa devo ricordarti?",
    "ambiguous-meridiem": meridiemIt,
    "compound-request":
      "Mi sembrano due cose insieme — quale imposto per prima?",
    "out-of-range": "Quella durata non torna — di quanto deve essere?",
    "time-in-past": "Quell'orario è già passato — per quando lo imposto?",
    "unreadable-time": detail?.heard
      ? `Ho sentito “${detail.heard}” ma non riesco a leggerlo come orario. A che ora lo imposto? Per esempio “19:01”.`
      : "Non riesco a leggerlo come orario. A che ora lo imposto?",
  };
  return lang === "it" ? it[reason] : en[reason];
}
