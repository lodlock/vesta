// Maps a resolved ScheduleIntent onto the EXISTING tool call, and writes the
// confirmation the user sees. Nothing here talks to the device: the call goes
// through the same tool-dispatcher → SystemActionsModule path as a model-routed
// call, so validation, the confirmation gate and the Android intents are
// unchanged. The parser only decides WHAT to ask for, never how it runs.

import { localDateStr, pad2 } from "../orchestrator/date-utils";
import {
  alarmWording,
  eventWording,
  formatDuration,
  reminderWording,
  timerWording,
  type ActionWording,
} from "../orchestrator/action-wording";
import type { Language } from "../orchestrator/types";
import type { AmbiguityDetail, AmbiguityReason, ScheduleIntent } from "./parse";

// Re-exported: callers have always imported it from here.
export { formatDuration };

export interface ResolvedToolCall {
  tool: string;
  parameters: Record<string, unknown>;
  /**
   * The COMPLETED receipt line ("Alarm set for 20:00 today"). Said only after a successful
   * dispatch; a card awaiting confirmation shows `wording.pending` instead (BUGS #123).
   */
  message: string;
  /** Every sentence this action needs across its lifecycle (`lib/orchestrator/action-wording`). */
  wording: ActionWording;
}

// "YYYY-MM-DDTHH:MM:SS" in LOCAL time — what the tool schemas specify and what
// the native side parses as a local datetime.
function localIso(d: Date): string {
  return `${localDateStr(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`;
}

function call(tool: string, parameters: Record<string, unknown>, wording: ActionWording): ResolvedToolCall {
  return { tool, parameters, message: wording.completed, wording };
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
    const warn = formatDuration(intent.warningSeconds, lang);
    const warnLabel = intent.label
      ? `${intent.label} — ${lang === "it" ? "avviso" : "warning"}`
      : lang === "it"
        ? "Avviso"
        : "Warning";
    const warning: ActionWording = {
      ...timerWording({ seconds: intent.warningSeconds, label: warnLabel }, lang),
      completed: lang === "it" ? `Avviso a ${warn}` : `Warning at ${warn}`,
    };
    return [
      call("set_timer", { minutes: intent.warningSeconds / 60, label: warnLabel }, warning),
      // The confirmation for the whole request: both timers, in the order the user will meet them.
      call(
        "set_timer",
        { minutes: intent.durationSeconds / 60, ...(intent.label ? { label: intent.label } : {}) },
        timerWording({ seconds: intent.durationSeconds, label: intent.label, warningSeconds: intent.warningSeconds }, lang),
      ),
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
    case "timer":
      return call(
        "set_timer",
        // set_timer's schema is in minutes; a sub-minute timer is a fraction,
        // which the native bridge converts back to whole seconds.
        { minutes: intent.durationSeconds / 60, ...(intent.label ? { label: intent.label } : {}) },
        timerWording({ seconds: intent.durationSeconds, label: intent.label }, lang),
      );
    case "alarm":
      return call(
        "set_alarm",
        {
          time: intent.time,
          ...(intent.date ? { date: intent.date } : {}),
          ...(intent.label ? { label: intent.label } : {}),
        },
        alarmWording({ time: intent.time, date: intent.date, label: intent.label }, now, lang),
      );
    case "reminder":
      return call(
        "set_reminder",
        { text: intent.text, datetime: localIso(intent.dateTime) },
        reminderWording({ text: intent.text, at: intent.dateTime }, now, lang),
      );
    case "calendarEvent":
      return call(
        "create_event",
        {
          title: intent.title,
          start: localIso(intent.start),
          ...(intent.end ? { end: localIso(intent.end) } : {}),
        },
        eventWording({ title: intent.title, start: intent.start }, now, lang),
      );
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
