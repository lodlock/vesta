// A required argument the user never gave may not become an action.
//
// WHAT WENT WRONG ON DEVICE
//
// Three under-specified prompts were sent with Needle's turn state reset before
// each:
//
//   "Set a timer."        → engine proposed duration_seconds = 600, withheld it
//   "Turn off the light." → engine proposed room = "living room", withheld it
//   "Wake me up."         → engine proposed time = "07:00", AND EMITTED IT
//
// The first two looked like a guardrail working. They were not: the withholding
// was Needle's own internal gate, and the third shows what that gate is worth as
// a safety boundary — the same class of invention, the same emptiness of
// evidence, a different outcome. All three arrived with confidence 1.00.
//
// Nothing on LODNARB's side suppressed anything, because nothing on LODNARB's side
// was empowered to. The screen had `argumentsNotInInput`, which correctly
// printed "not in the prompt: time" next to a call it then displayed as a call.
// A note is not a gate.
//
// THE RULE
//
//   The deterministic layer is authoritative. A tool call may be admitted only
//   when every REQUIRED argument has evidence in the user's own words. The
//   model's confidence is not consulted, is not a parameter of any function
//   here, and cannot be — a fabricated 07:00 arrived at 1.00.
//
// This is the same rule as lib/scheduling/grounding.ts, which refuses a
// model-produced time when the utterance contains nothing temporal, generalized
// from "temporal values" to "every required argument" because a fabricated room
// is not better than a fabricated hour.
//
// WHAT THIS IS NOT
//
// It is not a correctness check. "Set a timer for 20 minutes." answered with
// duration_seconds = 20 (instead of 1200) is ADMITTED here and should be: the
// user did say a duration, so the value is grounded. That it is the wrong value
// is a separate, recorded failure, and normalizing units here would hide a
// benchmark result behind a patch.
//
// It is also not wired to anything. The spike dispatches no tool; a suppressed
// call and an admitted one are both only displayed.

import type { NeedleCall } from "./envelope";
import { SPIKE_TOOLS } from "./tools";

/** What became of one required argument. */
export type ArgumentState =
  /** Present, and the user's words support it. */
  | "grounded"
  /** Present, but nothing in the input could have supplied it. */
  | "ungrounded"
  /** Not in the call at all. */
  | "missing";

export interface ArgumentVerdict {
  name: string;
  state: ArgumentState;
  /** The text in the input that grounded it, when something did. */
  evidence: string | null;
}

export interface CallVerdict {
  call: NeedleCall;
  /** Whether a dispatcher would be allowed to run this call. */
  admitted: boolean;
  /** Why not, in one line. Null when admitted. */
  reason: string | null;
  /** One entry per REQUIRED argument of the tool, in schema order. */
  requiredArguments: ArgumentVerdict[];
}

/**
 * Finds the text in `input` that supports `value` for this slot, or null.
 *
 * Returning the matched text rather than a boolean is deliberate: a guardrail
 * that refuses has to be able to say what it was looking for, and a guardrail
 * that admits has to be able to show what convinced it.
 */
type Evidence = (input: string, value: unknown) => string | null;

// ── evidence kinds ──────────────────────────────────────────────────────────

const DURATION_PATTERNS: RegExp[] = [
  /\b\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|day|days|week|weeks)\b/,
  /\b(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|forty-five|sixty|ninety)\s+(?:second|minute|hour|day|week)s?\b/,
  /\b(?:half|quarter)\s+(?:an?\s+)?(?:hour|minute)\b/,
];

const CLOCK_PATTERNS: RegExp[] = [
  /\b\d{1,2}\s*[:.]\s*\d{2}\b/,
  /\b\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?)\b/,
  /\bo'?clock\b/,
  /\b(?:noon|midday|midnight)\b/,
  /\b(?:at|by|before|after|around)\s+\d{1,2}\b/,
];

function firstMatch(input: string, patterns: RegExp[]): string | null {
  for (const pattern of patterns) {
    const hit = pattern.exec(input);
    if (hit) return hit[0].trim();
  }
  return null;
}

/** A duration the user stated: "20 minutes", "half an hour", "5 mins". */
const durationEvidence: Evidence = (input) => firstMatch(input, DURATION_PATTERNS);

/**
 * A clock time the user stated.
 *
 * A duration counts too — "wake me in twenty minutes" names a moment as surely
 * as "wake me at 7:30" does, and refusing it would be the false negative this
 * check is least entitled to.
 */
const clockEvidence: Evidence = (input) =>
  firstMatch(input, CLOCK_PATTERNS) ?? firstMatch(input, DURATION_PATTERNS);

/**
 * The value itself, word-bounded, in the user's text.
 *
 * The right test for a slot the model should be COPYING rather than deriving: a
 * room, an app name, on/off. Word-bounded because "on" sits inside "Monday",
 * and a guard that grounds an invented `action: "on"` on the word "London" is
 * not a guard.
 */
const verbatimEvidence: Evidence = (input, value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  if (text.length === 0) return null;
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const leading = /^\w/.test(text) ? "\\b" : "";
  const trailing = /\w$/.test(text) ? "\\b" : "";
  return new RegExp(`${leading}${escaped}${trailing}`).test(input) ? text : null;
};

/**
 * The evidence rule for every required argument of every spike tool.
 *
 * Exhaustive by test, not by hope: `grounding.test.ts` walks SPIKE_TOOLS and
 * fails if any required argument has no rule here. A required argument with no
 * rule is treated as UNGROUNDED at runtime as well, so the failure mode of
 * forgetting one is a refusal, never a silent admission.
 */
const REQUIRED_EVIDENCE: Record<string, Record<string, Evidence>> = {
  // The value is a unit conversion, so it never appears verbatim: what has to
  // be in the input is a duration, not the number 1200.
  set_timer: { duration_seconds: durationEvidence },
  // Likewise "07:30" for "half past seven": the slot needs a stated time, not
  // this exact string.
  set_alarm: { time: clockEvidence },
  control_light: { room: verbatimEvidence, action: verbatimEvidence },
  open_app: { app_name: verbatimEvidence },
};

const TOOLS_BY_NAME = new Map(SPIKE_TOOLS.map((tool) => [tool.name, tool]));

/** The required argument names for a spike tool, in schema order. */
export function requiredArguments(tool: string): string[] {
  return TOOLS_BY_NAME.get(tool)?.parameters.required ?? [];
}

/** Whether an evidence rule exists for this tool's argument. Used by the exhaustiveness test. */
export function hasEvidenceRule(tool: string, argument: string): boolean {
  return Boolean(REQUIRED_EVIDENCE[tool]?.[argument]);
}

/**
 * Screens one call.
 *
 * Note the parameters: a call and the user's text. There is deliberately
 * nowhere to pass a confidence score.
 */
export function screenCall(call: NeedleCall, input: string): CallVerdict {
  const schema = TOOLS_BY_NAME.get(call.name);
  if (!schema) {
    return {
      call,
      admitted: false,
      reason: `unknown tool "${call.name}"`,
      requiredArguments: [],
    };
  }

  const haystack = input.toLowerCase().replace(/\s+/g, " ");
  const rules = REQUIRED_EVIDENCE[call.name] ?? {};
  const verdicts: ArgumentVerdict[] = [];

  for (const name of requiredArguments(call.name)) {
    const value = call.arguments[name];
    if (value === null || value === undefined || String(value).trim().length === 0) {
      verdicts.push({ name, state: "missing", evidence: null });
      continue;
    }
    const rule = rules[name];
    if (!rule) {
      // Fail closed. An argument nobody wrote a rule for is not thereby safe.
      verdicts.push({ name, state: "ungrounded", evidence: null });
      continue;
    }
    const evidence = rule(haystack, value);
    verdicts.push({ name, state: evidence === null ? "ungrounded" : "grounded", evidence });
  }

  const missing = verdicts.filter((v) => v.state === "missing").map((v) => v.name);
  const ungrounded = verdicts.filter((v) => v.state === "ungrounded").map((v) => v.name);

  let reason: string | null = null;
  if (missing.length > 0) {
    reason = `${call.name} is missing required ${missing.join(", ")}`;
  } else if (ungrounded.length > 0) {
    reason =
      `${call.name} was given ${ungrounded.join(", ")}, and the request contains ` +
      "nothing it could have come from";
  }

  return { call, admitted: reason === null, reason, requiredArguments: verdicts };
}

export function screenCalls(calls: readonly NeedleCall[], input: string): CallVerdict[] {
  return calls.map((call) => screenCall(call, input));
}

/** What the user would be told. Present so the refusal has a voice, as production's does. */
export function suppressionNotice(verdicts: readonly CallVerdict[]): string | null {
  const suppressed = verdicts.filter((v) => !v.admitted);
  if (suppressed.length === 0) return null;
  return suppressed.map((v) => v.reason).join("; ");
}
