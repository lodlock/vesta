// Turning a proposal into a decision. The rules, with no transport attached.
//
// Pure: it imports the registry and the screen and nothing else, so it needs no
// native module, no database and no device. `route.ts` is the part that has to
// reach a host, and keeping the two apart means the outcome rules test in
// milliseconds — which is where a routing bug would actually live.
//
// WHAT THIS DECIDES, AND WHAT IT REFUSES TO
//
// It turns proposals into outcomes and it applies the screen. It does NOT
// normalize units, resolve relative dates, check permissions or dispatch
// anything: those belong to the deterministic layer and the tool dispatcher, which
// already do them for the model path and must not acquire a second implementation
// here. An `act` decision is a call that PASSED the screen, not a call that has
// been executed.
//
// A grounded call can still be wrong. "Set a timer for two hours." answered with
// `minutes: 2` is grounded — the user did say a duration — and wrong by a factor
// of 60. The screen admits it, the dispatcher's normalization is where that is
// caught, and the eval corpus is where it is measured. Fixing it here would
// convert a measurable defect into a hidden one.
//
// ONE CALL, NOT A BATCH
//
// `act` carries exactly one call. An engine that proposes several has proposed a
// multi-action turn, which LODNARB has no execution semantics for — no ordering, no
// partial-failure story, no single confirmation to show. That is refused rather
// than silently reduced to the first call, because picking one of several actions
// the user did not see is the kind of quiet arithmetic this project does not do.
//
// WHICH OUTCOME A REFUSAL BECOMES, AND WHY IT IS THE REFUSAL KIND THAT DECIDES
//
// The four refusal kinds belong to different people, so they cannot all produce
// the same outcome:
//
//   `not-an-action`  the router classified the turn as conversation. That is a
//                    `chat` ANSWER, not a failure.
//   `missing-slot`   the user owes an argument → `ask`.
//   `ungrounded`     the model invented an argument → `ask`. LODNARB refused to act;
//                    whether the user is told, or the turn simply escalates to the
//                    chat model, is the caller's decision and not this function's.
//   `unknown-tool`   the router named a tool this build cannot dispatch. Nothing
//                    is wrong with the request, so reporting it as a question the
//                    user must answer would blame them for a model/app mismatch.
//                    It is an `error`.
//
//   `temporal`       the router read the time differently from LODNARB, or read one
//                    LODNARB cannot check → `ask`. Same treatment as `ungrounded`,
//                    for the same reason: LODNARB refused to act, and whether the
//                    user is told or the turn simply escalates is the caller's
//                    decision.
//
//   `unsafe`         every argument is grounded and the call is STILL not the
//                    action the request asked for → `ask`. Same treatment again,
//                    and for the same reason.
//
// That last one is why `refusal` is a value on the verdict rather than a sentence
// inside `reason`. Recovering it by matching English out of an error string is how
// a guard acquires a dependency on its own prose.
//
// TWO SCREENS, AND THE SECOND ONE ASKS A DIFFERENT QUESTION
//
// The grounding screen asks whether every required argument has EVIDENCE in the
// user's own words. It is deliberately not a correctness check — "Set a timer for
// two hours" answered with `minutes: 2` is grounded and wrong by a factor of sixty.
//
// Under protocol 3 a second question becomes answerable, because the request now
// carries a frozen reference instant: is this the value LODNARB's own scheduling rules
// resolve from the same words? `temporal.ts` answers it by calling
// `lib/scheduling/parse.ts`, and a disagreement refuses. That is what makes "LODNARB
// owns scheduling semantics" a property of the code rather than a sentence in a
// document — and it is why the factor-of-sixty example above is now caught here
// rather than only by the eval corpus.
//
// It runs on the ADMITTED call only, and after the grounding screen, because a call
// with a fabricated argument has already been refused for a more basic reason and
// reporting the weaker finding about it would bury the stronger one.
//
// AND A THIRD, WHICH ASKS ABOUT THE WHOLE REQUEST RATHER THAN AN ARGUMENT
//
// Both screens above are per-argument, and a call can pass both while being wrong
// about what was asked. "Call Irene or Tommaso." answered `make_call(contact:
// "Irene")` is grounded — the name is right there — and it is LODNARB choosing
// between two people. "Text Noemi that I set an alarm for 6." answered
// `set_alarm(time: "18:00")` is grounded and temporally correct, and the request
// was for a message. `lib/guards/admission.ts` asks the remaining question — is
// this the action the user asked for, aimed at the thing they named — and it runs
// last, on the admitted call, for the same ordering reason the temporal screen
// does.
//
// It is engine-blind by construction: it is handed a tool name, arguments, the
// user's words and a language, and there is nowhere to pass a backend id. A rule
// that could see which engine produced a call is a rule a second engine can
// arrive exempt from.

import { routerBackendLabel } from "./registry";
import { screenToolCalls, type RouterCallScreen } from "./screen";
import { refusesDispatch, screenRoutedTemporal, type RoutedTemporalVerdict } from "./temporal";
import { admissionRefusal } from "../guards/admission";
import type { Language } from "../orchestrator/types";
import type {
  RouterCallVerdict,
  RouterDecision,
  RouterDecisionDiagnostics,
  RouterProposal,
  RouterTemporalContext,
} from "./types";

/**
 * Turns a proposal into a decision.
 *
 * Exported and pure, so the interesting half of routing is testable without a
 * device, a native module or a database. Every behaviour worth asserting —
 * ungrounded calls refused, a missing slot becoming `ask` rather than `chat`,
 * multiple calls refused, the backend surviving into diagnostics — is a property
 * of this function.
 */
export function decide(
  proposal: RouterProposal,
  text: string,
  lang: Language = "en",
  screen?: RouterCallScreen,
  /**
   * The request's frozen temporal context, which enables the second screen.
   *
   * Optional only so that the outcome rules can be tested without one. Every
   * production path has it: `RouterRequest.temporal` is required, `routeRequest`
   * refuses a malformed context before any IPC, and it passes it straight through.
   * Absent here means "no temporal screen ran", which `diagnostics.temporal: null`
   * reports rather than hides.
   */
  temporal?: RouterTemporalContext,
): RouterDecision {
  const screened = screenToolCalls(proposal.calls, text, lang, screen);

  // The temporal screen sees the one call that survived grounding, if there is
  // exactly one. A multi-call proposal is refused below on its own grounds, and
  // screening calls that will not run would put findings in a report about
  // something that never happened.
  const soleAdmitted = onlyAdmitted(screened);
  const temporalVerdict: RoutedTemporalVerdict | null =
    soleAdmitted && temporal
      ? // The call as it would be DISPATCHED, so the two screens are looking at the
        // same object. Stripping only ever removes a cosmetic argument, so this is
        // the same temporal reading either way — and it is the same object on
        // purpose, rather than by coincidence.
        screenRoutedTemporal(soleAdmitted.admittedCall ?? soleAdmitted.call, text, temporal, lang)
      : null;

  const temporalRefuses = Boolean(temporalVerdict && refusesDispatch(temporalVerdict));

  // The admission screen. Only on a call the first two screens admitted, and only
  // when the temporal screen did not already refuse it — a call refused there is
  // not dispatched, and a second finding about it would be a report about
  // something that never happened.
  const admissionCall = soleAdmitted
    ? (soleAdmitted.admittedCall ?? soleAdmitted.call)
    : null;
  const inadmissible =
    admissionCall && !temporalRefuses
      ? admissionRefusal(admissionCall.tool, admissionCall.parameters, text, lang)
      : null;

  const refuseSole = (refusal: "temporal" | "unsafe", reason: string) =>
    screened.map((verdict) =>
      verdict === soleAdmitted
        ? {
            ...verdict,
            admitted: false,
            refusal,
            reason,
            // Nothing is dispatched from a refused verdict.
            admittedCall: null,
          }
        : verdict,
    );

  const verdicts =
    temporalVerdict && temporalRefuses
      ? refuseSole("temporal", temporalRefusalReason(temporalVerdict))
      : inadmissible
        ? refuseSole("unsafe", inadmissible.reason)
        : screened;

  const diagnostics: RouterDecisionDiagnostics = {
    backend: proposal.backend,
    backendLabel: routerBackendLabel(proposal.backend),
    // The engine the HOST said produced the output — not the engine the caller
    // selected. They agree on a correct host, and the difference is exactly what
    // a diagnostics row needs to be able to show.
    engine: proposal.transport.engine,
    transport: proposal.transport,
    verdicts,
    withheldCalls: proposal.withheldCalls,
    temporal: temporalVerdict,
    raw: proposal.raw,
  };

  const base = { backend: proposal.backend, diagnostics };

  if (proposal.status === "unavailable") {
    return { ...base, outcome: "unavailable", call: null, reason: proposal.reason };
  }
  if (proposal.status === "error") {
    return { ...base, outcome: "error", call: null, reason: proposal.reason };
  }
  if (proposal.status === "no-call" || verdicts.length === 0) {
    // No call proposed is a routing ANSWER, not a failure: the request was
    // conversation. `chat` carries no reason because there is nothing wrong.
    return { ...base, outcome: "chat", call: null, reason: null };
  }

  const admitted = verdicts.filter((verdict) => verdict.admitted);

  if (admitted.length === 1) {
    // `admittedCall`, not `call`: the screen may have dropped an ungrounded
    // cosmetic argument, and what LODNARB dispatches is the call without it. The
    // proposal stays on the verdict for anything that reports what the model said.
    return { ...base, outcome: "act", call: admitted[0].admittedCall ?? admitted[0].call, reason: null };
  }

  if (admitted.length > 1) {
    return {
      ...base,
      outcome: "ask",
      call: null,
      reason: `the router proposed ${admitted.length} actions at once (${admitted
        .map((verdict) => verdict.call.tool)
        .join(", ")}); LODNARB executes one action per turn`,
    };
  }

  // Nothing admitted. Which outcome depends on whose problem it is — see the
  // header. Ordered from "not a problem" to "not the user's problem".
  if (verdicts.every((verdict) => verdict.refusal === "not-an-action")) {
    return { ...base, outcome: "chat", call: null, reason: null };
  }

  const userFacing = verdicts.filter(
    (verdict) =>
      verdict.refusal === "missing-slot" ||
      verdict.refusal === "ungrounded" ||
      verdict.refusal === "temporal" ||
      verdict.refusal === "unsafe",
  );
  if (userFacing.length > 0) {
    // Every reason, not just the first: a two-call proposal can fail for two
    // different reasons, and reporting one of them is a partial account.
    return {
      ...base,
      outcome: "ask",
      call: null,
      reason: userFacing.map((verdict) => verdict.reason).filter(Boolean).join("; ") || null,
    };
  }

  return {
    ...base,
    outcome: "error",
    call: null,
    reason: verdicts.map((verdict) => verdict.reason).filter(Boolean).join("; ") || null,
  };
}

/** The single admitted verdict, or null when there are none or several. */
function onlyAdmitted(verdicts: RouterCallVerdict[]): RouterCallVerdict | null {
  const admitted = verdicts.filter((verdict) => verdict.admitted);
  return admitted.length === 1 ? admitted[0] : null;
}

/**
 * One line for a temporal refusal.
 *
 * Deliberately not the user-facing question. For a `clarify` verdict the question
 * belongs to `lib/scheduling/intent-to-tool.ts`'s `clarificationFor`, which is the
 * one place LODNARB phrases a scheduling clarification in either language; a second
 * wording here would be a second product voice.
 */
function temporalRefusalReason(verdict: RoutedTemporalVerdict): string {
  if (verdict.state === "clarify") return verdict.note;
  if (verdict.state === "unverifiable") return verdict.note;
  if (verdict.state === "disagreed") {
    return `${verdict.argument}: ${verdict.note}`;
  }
  return "";
}
