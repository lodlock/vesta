// Tool Dispatcher — routes parsed tool calls to native module actions.
// In Fase 1, tools map to Android Intents via SystemActionsModule.

import type { ToolCallResult, Language } from "./types";
import { MVP_TOOLS } from "../tools/tool-registry";
import {
  ungroundedTemporalValue,
  groundingRefusal,
  type Grounding,
} from "../scheduling/grounding";
import { admissionRefusal } from "../guards/admission";
import { lockAdmission, lockRefusalMessage, type LockGate } from "../lockscreen/policy";
import { setAlarm, createEvent, setTimer, navigateTo } from "../native/system-actions";
import { scheduleReminder } from "../native/reminders";
import { searchContacts } from "../native/contacts";
import { makeCall, sendSms } from "../native/communication";
import { getCalendarEvents } from "../native/calendar";
import { queryDocuments } from "./document-retriever";
import { answerTimeQuestion, deviceZone, type TimeQuestionKind } from "../time/world-time";
import { isValidYMD, localDateStr } from "./date-utils";

const FORMAT_VALIDATORS: Record<string, (value: string) => string | null> = {
  "HH:MM": (v) => {
    if (!/^\d{1,2}:\d{2}$/.test(v)) return `Expected HH:MM, got "${v}"`;
    const [h, m] = v.split(":").map(Number);
    if (h < 0 || h > 23) return `Hours must be 0-23, got ${h}`;
    if (m < 0 || m > 59) return `Minutes must be 0-59, got ${m}`;
    return null;
  },
  "YYYY-MM-DD": (v) => {
    // Strict: rejects impossible days like 2026-02-30 (new Date() would roll over).
    if (!isValidYMD(v)) return `Expected a valid YYYY-MM-DD date, got "${v}"`;
    return null;
  },
  ISO8601: (v) => {
    // Accept common ISO 8601 variants: with/without seconds, with/without timezone
    const d = new Date(v);
    if (isNaN(d.getTime())) return `Invalid ISO 8601 datetime: "${v}"`;
    return null;
  },
};

// Models sometimes emit a full ISO datetime where a bare date is expected —
// e.g. get_calendar_events date: "2026-07-02T00:00:00", following the prompt's
// general "YYYY-MM-DDTHH:MM:SS" date-format rule instead of the tool schema.
// The datetime carries strictly more information than the parameter needs, so
// truncate to the date part rather than reject the whole call. Exported for
// unit tests.
export function normalizeToolParams(
  tool: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const def = MVP_TOOLS.find((t) => t.name === tool);
  if (!def) return params;
  const out = { ...params };

  // "What's on my calendar?" names no day, and means today. The model is not
  // asked to know that: a turn with no temporal words in it carries no time
  // context (see prompt-builder), so it has no current date to work from and
  // anything it produced here would be invented. Resolve it from the device
  // clock instead. Only an ABSENT date — a date the model did supply is left
  // alone, right or wrong, so a misread "Friday" surfaces rather than being
  // quietly replaced by today.
  if (tool === "get_calendar_events" && out.date === undefined) {
    out.date = localDateStr(new Date());
  }

  for (const [key, prop] of Object.entries(def.parameters.properties)) {
    const value = out[key];
    if (
      prop.format === "YYYY-MM-DD" &&
      typeof value === "string" &&
      value.length > 10 &&
      value[10] === "T" &&
      isValidYMD(value.slice(0, 10))
    ) {
      out[key] = value.slice(0, 10);
    }
  }
  return out;
}

// Exported for the same reason `normalizeToolParams` is: it is the definition of
// what LODNARB will execute, and `lib/router-eval/temporal.ts` has to be held to
// it. `lib/router-eval/__tests__/dispatch-agreement.test.ts` runs both over the
// same probe values and fails if the evaluator ever admits a value the
// dispatcher refuses, or refuses one it admits.
export function validateParams(
  tool: string,
  params: Record<string, unknown>,
): string | null {
  const def = MVP_TOOLS.find((t) => t.name === tool);
  if (!def) return `Unknown tool: ${tool}`;

  // Validate required params exist and have correct type
  for (const req of def.parameters.required) {
    if (params[req] === undefined || params[req] === null) {
      return `Missing required parameter: ${req}`;
    }
    const prop = def.parameters.properties[req];
    if (prop?.type === "string" && typeof params[req] !== "string") {
      return `Parameter "${req}" must be a string, got ${typeof params[req]}`;
    }
    if (prop?.type === "number" && typeof params[req] !== "number") {
      return `Parameter "${req}" must be a number, got ${typeof params[req]}`;
    }
  }

  // Validate format constraints on all provided string params
  for (const [key, prop] of Object.entries(def.parameters.properties)) {
    const value = params[key];
    if (value === undefined || value === null || typeof value !== "string") continue;
    if (prop.format && FORMAT_VALIDATORS[prop.format]) {
      const formatError = FORMAT_VALIDATORS[prop.format](value);
      if (formatError) return `Parameter "${key}": ${formatError}`;
    }
  }

  return null;
}

export async function dispatchToolCall(
  tool: string,
  rawParameters: Record<string, unknown>,
  lang: Language = "en",
  grounding?: Grounding,
  // Present only on a lock-screen turn. Asked FIRST, before anything else: a tool whose lock
  // policy does not let it run while the keyguard shows is refused with nothing executed, and
  // the escalation says what it needs instead. Every route — deterministic, router, model,
  // confirmation — reaches the device through here, so no route can skip it.
  lock?: LockGate | null,
): Promise<ToolCallResult> {
  if (lock) {
    const admission = lockAdmission(tool, lock);
    if (!admission.executable) {
      console.warn(`[ToolDispatcher] lock policy holds ${tool}: ${admission.escalation.policy}`);
      return {
        success: false,
        message: lockRefusalMessage(lang),
        error: `lock_policy:${admission.escalation.policy}`,
        errorCode: "lock_policy",
        lockEscalation: admission.escalation,
      };
    }
  }

  const parameters = normalizeToolParams(tool, rawParameters);
  const validationError = validateParams(tool, parameters);
  if (validationError) {
    return { success: false, message: "Invalid parameters", error: validationError, errorCode: "invalid_parameters" };
  }

  // The last gate before something is armed at a time. Schema validation only
  // asks whether a required field is PRESENT — which is exactly the pressure
  // that makes a sampled model invent one. This asks where the value came
  // from, and refuses when the answer is "nowhere the user said".
  const ungrounded = ungroundedTemporalValue(tool, parameters, grounding);
  if (ungrounded) {
    console.warn(`[ToolDispatcher] refusing ungrounded ${tool}: ${ungrounded}`);
    return {
      success: false,
      message: groundingRefusal(lang),
      error: ungrounded,
      errorCode: "ungrounded",
    };
  }

  // The second question: is this the action the user asked for, aimed at the
  // thing they named? Grounding above checks every value against the request one
  // at a time, and a call can pass it while being wrong about the whole request —
  // an alarm for another person's handset, a call to one of two people the user
  // offered, an action the same sentence withdrew, a message body assembled out
  // of the command. See `lib/guards/admission.ts`.
  //
  // Runs only when the caller says what the user said. An `api` grounding has no
  // utterance because its parameters ARE the input, which is the same answer the
  // temporal guard gives it.
  const inadmissible = admissionRefusal(tool, parameters, grounding?.utterance, lang);
  if (inadmissible) {
    console.warn(`[ToolDispatcher] refusing ${tool} (${inadmissible.rule}): ${inadmissible.reason}`);
    return {
      success: false,
      message: inadmissible.message,
      error: inadmissible.reason,
      errorCode: "inadmissible",
    };
  }

  try {
    switch (tool) {
      case "set_alarm":
        return await setAlarm(
          parameters.time as string,
          parameters.date as string | undefined,
          parameters.label as string | undefined,
        );

      case "create_event":
        return await createEvent(
          parameters.title as string,
          parameters.start as string,
          parameters.end as string | undefined,
          parameters.location as string | undefined,
        );

      case "set_reminder":
        // Schedules a real local notification (offline), not a calendar insert.
        return await scheduleReminder(
          parameters.text as string,
          parameters.datetime as string,
          // Never open the exact-alarm settings screen over the keyguard.
          { mayAskExactAlarm: !lock },
        );

      case "set_timer":
        return await setTimer(
          parameters.minutes as number,
          parameters.label as string | undefined,
        );

      case "navigate_to":
        return await navigateTo(parameters.destination as string);

      case "search_contacts":
        return await searchContacts(parameters.query as string, lang);

      case "make_call":
        return await makeCall(parameters.contact as string, lang);

      case "send_sms":
        return await sendSms(
          parameters.contact as string,
          parameters.text as string,
          lang,
        );

      case "get_calendar_events":
        return await getCalendarEvents(parameters.date as string, lang);

      case "query_document":
        return await queryDocuments(parameters.query as string, lang);

      case "get_time": {
        // No network, no model arithmetic: the device clock and ICU's copy of
        // the IANA database, which is where DST correctness comes from.
        const kind = (parameters.kind as TimeQuestionKind) ?? "time";
        const answer = answerTimeQuestion(
          {
            kind: ["time", "date", "zone", "difference"].includes(kind)
              ? kind
              : "time",
            place: (parameters.place as string | undefined) ?? null,
            other: (parameters.other as string | undefined) ?? null,
          },
          new Date(),
          deviceZone(),
          lang,
        );
        // An ambiguous place is a real answer, not a failure: the model should
        // relay the question rather than pick a zone on the user's behalf.
        return { success: true, message: answer.status === "resolved" ? answer.text : answer.question };
      }

      case "general_chat":
        return { success: true, message: "OK" };

      default:
        return {
          success: false,
          message: `Unknown tool: ${tool}`,
          error: `Tool "${tool}" is not registered`,
          errorCode: "unknown_tool",
        };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, message: "Action failed", error: message, errorCode: "action_failed" };
  }
}
