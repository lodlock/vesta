/**
 * A turn that produced no answer, as a structured fact plus the words to show
 * for it. Pure: no I/O, no store, no engine, no decision of any kind.
 *
 * ## The defect this exists for
 *
 * A terminal pre-answer failure used to leave the thread MID-TURN. The user's
 * message was persisted and shown; the orchestrator threw; the store set the
 * red banner and returned — so the conversation showed a question with no
 * answer under it and nothing in the thread saying why. On device, with an
 * injected `cleanup-unconfirmed`, the turn simply looked unfinished, which is
 * indistinguishable from a generation that is still running and from one that
 * was silently dropped.
 *
 * ## What it is NOT
 *
 * It is NOT model output, and nothing here fabricates any. The bubble it feeds
 * carries no `content` and no `GenerationMetadata`: there was no generation, so
 * there is nothing to attribute. The prose is LODNARB's own, in the user's
 * language, rendered from the structured record at display time — never a
 * sentence a model wrote, and never a sentence stored as if one had.
 *
 * Nor does it decide anything. Every field is copied out of the executor's own
 * `FallbackExecutionRecord`: the stage it stopped at, the terminal reason the
 * contract gave, the primary's failure class, and the verbatim error the turn
 * threw. Where the record says nothing, this says nothing — `null` is "not
 * reached", never a convenient default.
 *
 * ## Why the record has to be ATTRIBUTED, not just read
 *
 * `lastFallbackExecution()` is one process-local slot describing the LAST run,
 * and an error thrown by this turn is not evidence that the slot belongs to it:
 * a turn can throw in tool dispatch, after a generation that succeeded, with a
 * stale terminal record from two turns ago still in the slot. So the record is
 * accepted only when its own `userMessageId` is the one the turn is being built
 * for; otherwise the failure is reported as what it is — a turn that threw,
 * with no executor record that describes it.
 *
 * The same discipline covers the injection marker, via
 * {@link consumedInjectionRelation}: an injected case is claimed ONLY when the
 * run that consumed it is the run the record describes.
 */

import type {
  FallbackFailureClass,
  FallbackTerminalReason,
} from "../models/fallback-execution-contract";
import type { FallbackExecutionRecord, FallbackStage } from "./fallback-attempt-log";
import {
  injectionApplied,
  isStallInjectionCase,
  type FallbackInjectionCase,
} from "./fallback-failure-injection";
import type { Language } from "../orchestrator/types";

/**
 * Whether the injection a process consumed is the one a given run describes.
 *
 * Four answers, and the second-to-last is the whole reason this function
 * exists:
 *
 *   none          nothing has been consumed in this process.
 *   this-run      the consumed injection's run id is the record's run id. Only
 *                 here may a reader say "this run's primary failure was
 *                 injected".
 *   earlier-run   something was injected, and the run in hand is not it. The
 *                 fact is still worth printing — a tester needs to know a
 *                 synthetic failure happened in this process — but as a
 *                 different claim.
 *   unattributed  the injection was consumed by a run that never minted an id,
 *                 so it cannot be matched either way. Said plainly rather than
 *                 resolved by guessing, in both directions: claiming the run in
 *                 hand is innocent would be as wrong as claiming it is guilty.
 *
 * It lives here rather than in the diagnostics section that used to own it
 * because there are now two readers — that section and the chat's own failure
 * bubble — and this is the rule they must not disagree about. The parameter is
 * a structural shape rather than the diagnostics snapshot type, so neither
 * reader has to construct the other's.
 */
export type ConsumedInjectionRelation =
  | "none"
  | "this-run"
  | "earlier-run"
  | "unattributed";

export function consumedInjectionRelation(snapshot: {
  record: { runId: string } | null;
  consumedInjection: { runId: string | null } | null;
}): ConsumedInjectionRelation {
  const { record, consumedInjection } = snapshot;
  if (!consumedInjection) return "none";
  if (consumedInjection.runId === null) return "unattributed";
  if (!record) return "earlier-run";
  return consumedInjection.runId === record.runId ? "this-run" : "earlier-run";
}

/**
 * Why a turn produced no answer. Carried as a SIBLING of `Message.content`,
 * for the same structural reason `Message.generation` is one: every path that
 * turns messages into a prompt reads `content`, so this cannot be picked up and
 * replayed as something an assistant said.
 */
export interface TurnFailure {
  version: 1;
  /**
   * The user message this failure answers for, or null when the turn had no
   * message identity (the assist surface mints none).
   */
  userMessageId: string | null;
  /** The executor stage, or null when no executor record describes this turn. */
  stage: FallbackStage | null;
  /** The contract's terminal reason, or null when the turn threw outside it. */
  terminal: FallbackTerminalReason | "not-attempted" | null;
  /** The primary attempt's failure class, when the executor classified one. */
  failureClass: FallbackFailureClass | null;
  /** The error this turn actually threw, verbatim. Never prose LODNARB wrote. */
  reason: string;
  /** The executor's own terminal detail, verbatim, or null. */
  detail: string | null;
  /** Whether any fallback attempt ran a generation. */
  fallbackAttempted: boolean;
  /**
   * Whether the failed session's teardown was confirmed.
   *
   * Three values. `null` is "cleanup was never reached", which is a different
   * finding from "it was reached and could not be proved" — and neither may be
   * rendered as a receipt.
   */
  cleanupConfirmed: boolean | null;
  /** The injected case, and ONLY when this run is the one that consumed it. */
  injectedCase: FallbackInjectionCase | null;
}

/** Everything the builder reads. Supplied by the caller; nothing is fetched. */
export interface TurnFailureInput {
  /** The error the turn threw, already reduced to a message. */
  reason: string;
  /** The user message the turn belongs to, or null. */
  userMessageId: string | null;
  /** `lastFallbackExecution()`, whatever it currently holds. */
  record: FallbackExecutionRecord | null;
  /** `lastConsumedFallbackInjection()`, whatever it currently holds. */
  consumedInjection: {
    case: FallbackInjectionCase;
    runId: string | null;
    /** Set when the run spent the injection without applying it. */
    notApplicable?: unknown;
  } | null;
}

/**
 * Build the failure for a turn that threw.
 *
 * The record is used only when it describes THIS turn and actually stopped —
 * `terminal === null` means the run in the slot ended with an answer, so it
 * cannot be the explanation for a turn that did not.
 */
export function turnFailureFromExecution(input: TurnFailureInput): TurnFailure {
  const { record, userMessageId } = input;
  const attributed =
    record !== null &&
    record.terminal !== null &&
    userMessageId !== null &&
    record.userMessageId === userMessageId;

  if (!attributed || record === null || record.terminal === null) {
    return {
      version: 1,
      userMessageId,
      stage: null,
      terminal: null,
      failureClass: null,
      reason: input.reason,
      detail: null,
      fallbackAttempted: false,
      cleanupConfirmed: null,
      injectedCase: null,
    };
  }

  const relation = consumedInjectionRelation({
    record,
    consumedInjection: input.consumedInjection,
  });
  return {
    version: 1,
    userMessageId,
    stage: record.stage,
    terminal: record.terminal.reason,
    failureClass: record.primary?.failure?.kind ?? null,
    reason: input.reason,
    detail: record.terminal.detail,
    fallbackAttempted: record.fallback !== null,
    cleanupConfirmed:
      record.cleanup === null ? null : record.cleanup.status === "confirmed-clean",
    // A case spent as not applicable injected nothing: this failure is real.
    injectedCase:
      relation === "this-run" && input.consumedInjection && injectionApplied(input.consumedInjection)
        ? input.consumedInjection.case
        : null,
  };
}

/** The words for one failure, in the user's language. */
export interface TurnFailureCopy {
  /** One short line naming where the turn stopped. */
  title: string;
  /** What happened, and what LODNARB deliberately did NOT do about it. */
  body: string;
  /** Verbatim machine facts, each already labelled. Never prose. */
  details: string[];
  /** The test-injection marker, or null when the failure was a real one. */
  testInjection: string | null;
}

type Copy = { it: string; en: string };
const pick = (copy: Copy, lang: Language): string => (lang === "it" ? copy.it : copy.en);

type CopyKey = NonNullable<TurnFailure["terminal"]> | "unclassified";

const TITLES: Record<CopyKey, Copy> = {
  "cleanup-unconfirmed": {
    en: "No answer — the failed session could not be confirmed released",
    it: "Nessuna risposta — rilascio della sessione non confermato",
  },
  cancelled: {
    en: "No answer — the turn was stopped",
    it: "Nessuna risposta — turno interrotto",
  },
  "consent-declined": {
    en: "No answer — the fallback was declined",
    it: "Nessuna risposta — riserva rifiutata",
  },
  "ineligible-failure": {
    en: "No answer — this failure cannot be retried elsewhere",
    it: "Nessuna risposta — questo errore non è ritentabile altrove",
  },
  "partial-output": {
    en: "No answer — the model failed after it had begun",
    it: "Nessuna risposta — il modello è fallito dopo aver iniziato",
  },
  "fresh-check-refused": {
    en: "No answer — a check taken just before the fallback refused it",
    it: "Nessuna risposta — un controllo immediato ha rifiutato la riserva",
  },
  exhausted: {
    en: "No answer — no other model was eligible",
    it: "Nessuna risposta — nessun altro modello ammissibile",
  },
  "not-attempted": {
    en: "No answer — no fallback was attempted",
    it: "Nessuna risposta — nessuna riserva tentata",
  },
  unclassified: {
    en: "No answer — the turn failed",
    it: "Nessuna risposta — il turno è fallito",
  },
};

const BODIES: Record<CopyKey, Copy> = {
  // The one the physical retest was about, and the only one whose wording is
  // prescribed: it has to say that the teardown was not confirmed AND that the
  // refusal to continue follows from it, or a reader concludes the fallback
  // machinery is simply broken.
  "cleanup-unconfirmed": {
    en:
      "LODNARB could not confirm that the model session which just failed had been " +
      "released. Continuing would mean generating on a session nobody can account " +
      "for, so LODNARB refused to continue this turn and did not load a fallback " +
      "model. Nothing was generated.",
    it:
      "LODNARB non ha potuto confermare il rilascio della sessione del modello appena " +
      "fallita. Continuare significherebbe generare su una sessione di cui nessuno " +
      "può rendere conto, quindi LODNARB ha rifiutato di proseguire il turno e non ha " +
      "caricato un modello di riserva. Nulla è stato generato.",
  },
  cancelled: {
    en:
      "The turn was stopped before it produced an answer, and a stopped turn is not " +
      "restarted by anything downstream — so no fallback model was loaded.",
    it:
      "Il turno è stato interrotto prima di produrre una risposta, e un turno " +
      "interrotto non viene riavviato da nulla a valle — quindi nessun modello di " +
      "riserva è stato caricato.",
  },
  "consent-declined": {
    en: "The fallback model was offered and declined, so this turn ends here.",
    it:
      "Il modello di riserva è stato proposto e rifiutato, quindi il turno finisce qui.",
  },
  "ineligible-failure": {
    en:
      "The generation failed in a way that another model is not allowed to retry, so " +
      "LODNARB did not load one.",
    it:
      "La generazione è fallita in un modo che non consente a un altro modello di " +
      "ritentare, quindi LODNARB non ne ha caricato uno.",
  },
  "partial-output": {
    en:
      "The model had already emitted output when it failed. Retrying on another model " +
      "would answer one turn twice, so LODNARB did not load one.",
    it:
      "Il modello aveva già prodotto output quando è fallito. Ritentare su un altro " +
      "modello risponderebbe due volte allo stesso turno, quindi LODNARB non l'ha fatto.",
  },
  "fresh-check-refused": {
    en:
      "A check taken immediately before the fallback attempt refused it, so no second " +
      "model ran.",
    it:
      "Un controllo effettuato immediatamente prima del tentativo di riserva l'ha " +
      "rifiutato, quindi nessun secondo modello è stato eseguito.",
  },
  exhausted: {
    en: "No other installed model was eligible for this turn, so none was tried.",
    it: "Nessun altro modello installato era ammissibile per questo turno.",
  },
  "not-attempted": {
    en: "LODNARB did not reach the point of choosing a fallback model for this turn.",
    it: "LODNARB non è arrivato a scegliere un modello di riserva per questo turno.",
  },
  unclassified: {
    en:
      "This turn failed before an answer was produced. No fallback execution record " +
      "describes it, so the backend's own error below is all there is to report.",
    it:
      "Questo turno è fallito prima di produrre una risposta. Nessun record di " +
      "esecuzione lo descrive, quindi l'errore del backend qui sotto è tutto ciò che " +
      "si può riportare.",
  },
};

/**
 * Render one failure. Deterministic and total: every line it prints is either
 * copied verbatim from the record or chosen from the tables above by the
 * terminal reason, and an absent fact prints no line at all.
 */
export function describeTurnFailure(
  failure: TurnFailure,
  lang: Language,
): TurnFailureCopy {
  const key: CopyKey = failure.terminal ?? "unclassified";
  const details: string[] = [];
  if (failure.failureClass) {
    details.push(
      `${pick({ en: "Failure class", it: "Classe di errore" }, lang)}: ${failure.failureClass}`,
    );
  }
  details.push(
    `${pick({ en: "Backend error", it: "Errore del backend" }, lang)}: ${failure.reason}`,
  );
  if (failure.detail) {
    details.push(
      `${pick({ en: "Terminal detail", it: "Dettaglio terminale" }, lang)}: ${failure.detail}`,
    );
  }
  if (failure.stage) {
    details.push(`${pick({ en: "Stopped at", it: "Interrotto a" }, lang)}: ${failure.stage}`);
  }
  // Said only when cleanup was actually reached. `null` prints nothing, because
  // "not reached" must never render as a teardown that was attempted.
  if (failure.cleanupConfirmed !== null) {
    details.push(
      `${pick({ en: "Cleanup", it: "Pulizia" }, lang)}: ${
        failure.cleanupConfirmed
          ? pick({ en: "confirmed released", it: "rilascio confermato" }, lang)
          : pick({ en: "NOT confirmed", it: "NON confermata" }, lang)
      }`,
    );
  }
  details.push(
    failure.fallbackAttempted
      ? pick({ en: "Fallback model: attempted", it: "Modello di riserva: tentato" }, lang)
      : pick({ en: "Fallback model: not loaded", it: "Modello di riserva: non caricato" }, lang),
  );

  return {
    title: pick(TITLES[key], lang),
    body: pick(BODIES[key], lang),
    details,
    testInjection:
      failure.injectedCase === null
        ? null
        : pick(
            {
              en:
                "TEST INJECTION — this failure was injected by /fallback-inject " +
                `${failure.injectedCase}. No real backend error occurred, and no ` +
                "fallback rule was relaxed." +
                (isStallInjectionCase(failure.injectedCase)
                  ? " The fallback's silence was synthetic too: no backend hung."
                  : ""),
              it:
                "INIEZIONE DI TEST — questo errore è stato iniettato da /fallback-inject " +
                `${failure.injectedCase}. Nessun errore reale del backend, e nessuna ` +
                "regola di riserva è stata allentata." +
                (isStallInjectionCase(failure.injectedCase)
                  ? " Anche il silenzio della riserva era sintetico: nessun backend si è bloccato."
                  : ""),
            },
            lang,
          ),
  };
}
