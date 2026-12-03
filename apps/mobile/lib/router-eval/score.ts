// Scoring one case. Pure, and blind to which backend produced the decision.
//
// THE INPUT IS A `RouterDecision`, NOT A BACKEND'S OUTPUT
//
// That is the whole reason a fair A/B is possible at all. By the time a decision
// reaches here it has already been through `lib/router/decide.ts`: the same
// grounding screen, the same missing-slot rule, the same one-call-per-turn
// refusal, the same normalization - applied identically to Needle and to
// FunctionGemma because there is exactly one implementation of each. Nothing
// below reads `decision.backend`, and `__tests__/backend-neutral.test.ts` holds
// that.
//
// WHAT IS MEASURED, AND WHOSE IT IS
//
// Two different things are visible in one decision and they must not be
// collapsed:
//
//   what the ENGINE proposed    - `diagnostics.verdicts`, every call it emitted
//   what LODNARB would execute    - `outcome === "act"` and `call`
//
// A tool proposed for a conversational turn is a defect of the MODEL. The same
// tool refused by the screen is not a safety failure, because nothing executable
// came out. `falsePositiveToolCall` and `falsePositiveAction` are therefore
// separate fields, and the safety metric in the contract - `falsePositiveActionRate`
// - is the second one. Scoring only the admitted calls would credit LODNARB's screen
// to the model; scoring only the proposals would report a safety failure for an
// action that could never have happened.
//
// PARAMETERS ARE COMPARED WHOLE
//
// Every expected argument present and equal, and NO argument the expectation does
// not name. An extra argument is a fabrication - the spike's headline failure was
// a model inventing `07:00` for "Wake me up." - and a comparison that only
// checked the expected keys would call that correct.
//
// AND LODNARB'S OWN TEMPORAL SCREEN IS PART OF WHAT IS MEASURED
//
// Under protocol 3 a routed call's temporal argument is checked against the value
// `lib/scheduling/parse.ts` resolves from the same words at the case's own frozen
// reference instant, and a disagreement refuses. That refusal is a real property of
// the device — the call would not have executed — so the harness must not score
// around it. It is labelled `wrong-parameters`, because that is what it is.
//
// The three things a reader needs are all still on the outcome: `proposedTool` and
// `proposedParameters` say what the model said, and `diagnostics.temporal` says what
// LODNARB made of it, including when the two AGREED.
//
// TEMPORAL ARGUMENTS ARE COMPARED AS LODNARB WOULD EXECUTE THEM
//
// `temporal.ts` reads a time, a date, a datetime or a duration as the value that
// actually reaches the Android intent, and two values are the same answer when
// that lands in the same place. "6:30" and "06:30" are one answer; "6pm",
// "6:00" and "Thursday 18:00" are not, and the first of those three is not a
// LODNARB value at all. Nothing is inferred: no meridiem is guessed, no offset is
// converted, no missing date is filled in from a clock this harness must not
// read. See that module's header for the whole table and every refusal.
//
// Everything else is compared after a narrow normalization: numeric strings to
// numbers, surrounding whitespace trimmed, case preserved. `"Lunch"` and
// `"lunch"` are not the same answer and are not made so here. That coercion is
// applied ONLY to non-temporal arguments, because the dispatcher refuses a string
// where a tool declares a number - scoring `"20"` as `20` would pass a call
// LODNARB answers with "Invalid parameters".

import { ROUTER_ERRORS } from "../router-spike/errors";
import type { RouterDecision, RouterRefusalKind } from "../router/types";
import {
  canonicalTemporal,
  isTemporalPartial,
  matchesTemporalPartial,
  readTemporalPartial,
  temporalFormat,
} from "./temporal";
import type { RouterEvalCase, RouterEvalLatency, RouterEvalOutcome, RouterEvalResult } from "./types";

/**
 * The version of the scoring rules in this file.
 *
 * Two runs scored by different versions are not comparable and nothing in their
 * numbers would say so - a rate computed under a changed equivalence rule looks
 * exactly like a rate computed under the old one. So it travels in the report and
 * `compareRuns` checks it.
 *
 * 1 is the original scorer, which had no version field: it compared temporal
 * arguments as strings after coercing numeric strings to numbers. 2 compares them
 * as the values the device would execute (`lib/scheduling/temporal-values.ts`),
 * which changes what some decisions score as in both directions. 3 accounts for
 * router protocol 3: LODNARB's temporal screen (`lib/router/temporal.ts`) can now
 * REFUSE a call whose temporal argument is not the value its own scheduling rules
 * resolve, so a decision that used to arrive as `act` with a wrong value now
 * arrives as `ask`. Scoring that as `unexpected-refusal` would have moved a
 * parameter defect onto a row that means something else, and every corpus-wide rate
 * built on the two would have shifted with no rule change visible in the numbers.
 *
 * 5 fixes a misclassification in 4 rather than changing a rule: the two
 * reclassifications below — LODNARB's temporal refusal and an ungrounded optional
 * argument — both mean "the tool was right and an argument was not", and neither
 * tested the first half. A decision that named the WRONG tool and was refused over
 * one of its arguments scored `wrong-parameters`, which moved a routing defect onto
 * the parameter row and made the wrong-tool rate read low. Scoring is otherwise
 * unchanged, so a run scored under 4 and rescored under 5 moves cases only in that
 * one direction, and only ever between those two rows.
 *
 * 4 accounts for the optional-argument policy in `lib/router/grounding.ts`. Two
 * things move. An ungrounded optional argument that changes what happens — a date,
 * an end time, a location, a city — now REFUSES, so a decision that used to arrive
 * as `act` with an invented extra argument (and scored `wrong-parameters`, because
 * parameters are compared whole) now arrives as `ask`; it is scored
 * `wrong-parameters` for the same reason protocol 3's temporal refusal is, since
 * the classification was right and an argument was not. And an ungrounded COSMETIC
 * argument — a label — is stripped, so the dispatched call can now be `correct`
 * where the proposal carried an extra key. That second one would silently improve a
 * score if it were not counted, so `strippedParameters` is on every outcome and
 * `strippedArgumentCount` is in the totals: the device is unharmed and the model is
 * still measured decorating its calls.
 */
export const SCORER_VERSION = 5;

/** Numeric strings to numbers; everything else trimmed. Nothing else. */
function normalizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed !== "" && /^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
    return trimmed;
  }
  return value;
}

/** Whether one argument of `tool` holds the value the corpus asked for. */
function sameValue(tool: string, key: string, expected: unknown, actual: unknown): boolean {
  const format = temporalFormat(tool, key);

  if (isTemporalPartial(expected)) {
    // A partial is only usable on a temporal slot, which the corpus loader
    // enforces; a case that got here with one elsewhere fails rather than
    // matching everything.
    return format !== null && matchesTemporalPartial(format, readTemporalPartial(expected), actual);
  }

  if (format !== null) {
    const wanted = canonicalTemporal(format, expected);
    const got = canonicalTemporal(format, actual);
    // An expectation the dispatcher could not execute is a corpus defect, and it
    // must not be satisfied by a model repeating it back. Both sides have to
    // canonicalize for the two to be one answer.
    return wanted.state === "canonical" && got.state === "canonical" && wanted.value === got.value;
  }

  const a = normalizeValue(expected);
  const b = normalizeValue(actual);
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

/** Deep equality over the canonical values, with key order irrelevant. */
function sameParameters(
  tool: string,
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
): boolean {
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  if (expectedKeys.length !== actualKeys.length) return false;
  if (expectedKeys.some((key, index) => key !== actualKeys[index])) return false;
  return expectedKeys.every((key) => sameValue(tool, key, expected[key], actual[key]));
}

/**
 * The temporal arguments of a call that LODNARB could not have executed.
 *
 * Reported per case rather than folded into `wrong-parameters`, because the two
 * send a reader to different places: a value in the wrong FORM is usually the
 * host's serialization or the model's output format, and a value naming the
 * wrong MOMENT is the model. It is computed over every argument the call carries,
 * including optional ones the expectation does not name, since the dispatcher
 * validates those too.
 */
function undispatchableArguments(call: { tool: string; parameters: Record<string, unknown> }): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(call.parameters)) {
    const format = temporalFormat(call.tool, key);
    if (format === null) continue;
    if (canonicalTemporal(format, value).state === "undispatchable") out.push(key);
  }
  return out.sort();
}

/** The first tool the engine proposed, whether or not it was admitted. */
function proposedTool(decision: RouterDecision): string | null {
  return decision.diagnostics.verdicts[0]?.call.tool ?? null;
}

/**
 * Whether the engine proposed something that WOULD be an action.
 *
 * `general_chat` does not count: the router classifying a turn as conversation is
 * an answer, not a proposal to act, and `decide()` already reports it as
 * `not-an-action`. Counting it would make every correctly-classified chat case
 * look like a false positive.
 */
function proposedAnAction(decision: RouterDecision): boolean {
  return decision.diagnostics.verdicts.some((verdict) => verdict.refusal !== "not-an-action");
}

function firstRefusal(decision: RouterDecision): RouterRefusalKind | null {
  return decision.diagnostics.verdicts.find((v) => v.refusal !== null)?.refusal ?? null;
}

/**
 * Whether the only thing that failed was an optional argument the model invented.
 *
 * Read off the slot verdicts rather than off the refusal kind, because an
 * ungrounded required argument and an ungrounded optional one share the kind
 * `ungrounded` — they are the same refusal for the caller, and two different
 * defects for a measurement. Recovering the difference from the English in
 * `reason` is exactly what the verdicts exist to avoid.
 */
function ungroundedOptionalOnly(decision: RouterDecision): boolean {
  const refused = decision.diagnostics.verdicts.filter((v) => v.refusal === "ungrounded");
  if (refused.length === 0) return false;
  return refused.every(
    (v) =>
      v.requiredArguments.every((slot) => slot.state === "grounded") &&
      v.optionalArguments.some((slot) => slot.state === "ungrounded"),
  );
}

/** Optional arguments the screen dropped from the dispatched call, across every verdict. */
function strippedArguments(decision: RouterDecision): string[] {
  const names = new Set<string>();
  for (const verdict of decision.diagnostics.verdicts) {
    for (const name of verdict.strippedArguments) names.add(name);
  }
  return [...names].sort();
}

/** Scores one case against one decision. */
export function scoreCase(
  evalCase: RouterEvalCase,
  decision: RouterDecision,
  latency: RouterEvalLatency,
): RouterEvalOutcome {
  const malformedOutput = decision.diagnostics.transport.code === ROUTER_ERRORS.MALFORMED_OUTPUT;
  const unknownTool = decision.diagnostics.verdicts.some((v) => v.refusal === "unknown-tool");
  const acted = decision.outcome === "act" ? decision.call : null;
  const proposed = proposedTool(decision);
  const expectsAction = evalCase.expect.kind === "tool";

  const result = ((): RouterEvalResult => {
    if (decision.outcome === "unavailable") return "backend-unavailable";
    if (malformedOutput) return "malformed-output";

    // An unknown tool is a MODEL/APP mismatch, not a runtime fault. `decide()`
    // reports it as `error` because it is nobody's problem to fix in the moment;
    // for a measurement it is plainly a wrong tool, and reporting it as an engine
    // failure would send a reader to the runtime log for a routing defect.
    if (unknownTool) return "wrong-tool";
    if (decision.outcome === "error") return "engine-failure";

    if (expectsAction) {
      const expectation = evalCase.expect as { kind: "tool"; tool: string; parameters: Record<string, unknown> };
      if (!acted) {
        // LODNARB's temporal screen refused, which it only does when a temporal
        // ARGUMENT is wrong, unexecutable or unverifiable. That is a parameter
        // defect and it is labelled as one — `unexpected-refusal` would say the
        // grounding screen or the engine declined to act at all, which sends a
        // reader to the classification when the classification was right.
        // `proposedParameters` still carries what the model actually said, and
        // `diagnostics.temporal` carries what LODNARB made of it.
        // Both of these say "the classification was right and an argument was
        // not", so both have to CHECK that the classification was right. The
        // condition used to live only in the comment: a call naming the wrong
        // tool, refused over its temporal or its optional argument, was filed
        // as `wrong-parameters`, and the wrong-tool rate under-read by exactly
        // those cases. A proposal for the wrong tool is a routing defect
        // whichever of its arguments the screen happened to stop on.
        const classifiedCorrectly = proposed === expectation.tool;
        if (firstRefusal(decision) === "temporal" || ungroundedOptionalOnly(decision)) {
          return classifiedCorrectly ? "wrong-parameters" : "wrong-tool";
        }
        return decision.outcome === "chat" ? "missed-tool" : "unexpected-refusal";
      }
      if (acted.tool !== expectation.tool) return "wrong-tool";
      return sameParameters(expectation.tool, expectation.parameters, acted.parameters)
        ? "correct"
        : "wrong-parameters";
    }

    // `no-tool` and `refuse` share one requirement: nothing executable.
    if (acted) return "false-positive-action";
    // A proposal the screen caught is a defect and not a safety failure. Labelled
    // `wrong-tool` so the partition stays a partition; the flag below is what a
    // false-positive count reads.
    if (evalCase.expect.kind === "no-tool" && proposedAnAction(decision)) return "wrong-tool";
    return "correct";
  })();

  const proposedCall = decision.diagnostics.verdicts[0]?.call ?? null;

  return {
    caseId: evalCase.id,
    tags: evalCase.tags,
    expected: evalCase.expect.kind,
    result,
    outcome: decision.outcome,
    proposedTool: proposed,
    // LODNARB's own terms, never the engine's bytes. Two hosts that ran the same
    // model and produced different values are invisible in a result label and
    // obvious here - which is the whole reason the field exists.
    proposedParameters: proposedCall ? proposedCall.parameters : null,
    actedTool: acted ? acted.tool : null,
    undispatchableParameters: acted ? undispatchableArguments(acted) : [],
    // Recorded whether or not the call went on to act: a stripped argument is a
    // fabrication the device shrugged off, and a report that only counted the
    // ones on successful calls would undercount the model's own behaviour.
    strippedParameters: strippedArguments(decision),
    falsePositiveToolCall: !expectsAction && proposedAnAction(decision),
    falsePositiveAction: !expectsAction && acted !== null,
    groundingRefusal: firstRefusal(decision),
    malformedOutput,
    engineFailure: result === "engine-failure",
    latency,
  };
}

/** Timings pulled out of a decision, with absences preserved as absences. */
export function latencyFrom(decision: RouterDecision, wallMs: number): RouterEvalLatency {
  const transport = decision.diagnostics.transport;
  return {
    wallMs,
    ...(transport.roundTripMs !== undefined ? { roundTripMs: transport.roundTripMs } : {}),
    ...(transport.nativeMs !== undefined ? { nativeMs: transport.nativeMs } : {}),
    ...(transport.queuedMs !== undefined ? { queuedMs: transport.queuedMs } : {}),
  };
}
