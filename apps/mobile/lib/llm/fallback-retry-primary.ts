/**
 * `/fallback-retry-primary` — the one way to end a sticky fallback on purpose.
 *
 * ## Why it exists
 *
 * The stickiness policy (`lib/llm/fallback-stickiness.ts`) says a successful
 * fallback keeps answering and the selected primary is never retried
 * automatically. That is the right default for the reasons recorded there, and
 * it is only defensible if leaving it is one gesture: without an explicit
 * retry the user's own choice could not be restored at all except by
 * restarting the app or by re-activating the model from Manage Models — which
 * works, but is a screen away, reads as "selecting a model you have already
 * selected", and says nothing about the fallback it is ending.
 *
 * ## What it does, in order
 *
 *   1. Read the claim. No claim → a deterministic, informative no-op. Nothing
 *      is released, nothing is loaded, and the sentence says which model is
 *      live, so "nothing to retry" is never indistinguishable from a command
 *      that silently failed.
 *   2. Read the SELECTED row. The target is the selection, not the claim's
 *      recorded primary: the user's current choice is what they want restored,
 *      and the two can only differ in a state the policy already flags
 *      (`superseded-selection`). No selection → a no-op with that sentence.
 *   3. Release the fallback session, and require the release to be CONFIRMED.
 *      An unconfirmed teardown stops the command: loading over a native
 *      session that did not let go is the leak `docs/BUGS.md` #48 is about,
 *      and `llm-engine.releaseForLoad` would refuse the load anyway — refusing
 *      here means the user is told why instead of seeing a load error.
 *   4. Drop the claim. The session it described is gone either way; calling
 *      `clearFallbackSession` makes the success and the failure below end in
 *      one state rather than relying on a serial comparison in one of them.
 *   5. Load the selection, with its own compute preference and its own prefix
 *      KV cache — the same two things an ordinary activation does.
 *
 * ## What it deliberately does NOT do
 *
 * - **It does not generate.** It loads, and the user's next message runs on
 *   what it loaded, through the ordinary pipeline. So it cannot itself trigger
 *   a fallback, and "do not recurse during the retry" is a property of the
 *   control flow rather than a flag: there is no call to
 *   `generateWithFallback` here. A later turn that fails on the restored
 *   primary gets the ordinary one-hop treatment, which is correct — it is a
 *   new turn, not a continuation of the retry.
 * - **It does not change the selection.** `setActiveModel` is not called and
 *   must not be: the selection was never the fallback's, and a retry of a
 *   choice is not a new choice.
 * - **It does not retry on failure.** A primary that still will not load is
 *   reported in its own lane's words, with nothing loaded, and the next
 *   message takes the ordinary path from there.
 * - **It takes no engine claim.** It is a model operation, not a turn, and
 *   `llm-engine.withLock` already serializes it against anything generating —
 *   the same arrangement as Manage Models' Activate (see
 *   `docs/model-execution-planner.md` → *Engine replacement rules*). Its one
 *   entry point is the chat composer, which is inert while a turn is in
 *   flight.
 */

import type { Language } from "../orchestrator/types";
import type { InstalledModel } from "../models/types";
import type { LoadedSessionIdentity } from "./cleanup-receipt";
import type { FallbackSessionClaim } from "./fallback-session";

export const FALLBACK_RETRY_PRIMARY_COMMAND = "/fallback-retry-primary";

/** The autocomplete line. Also the picker's summary — one wording, one place. */
export const FALLBACK_RETRY_PRIMARY_SUMMARY =
  "Unload the active fallback session and try the selected primary again.";

/** What the text asked for, before anything is released or loaded. */
export type ParsedFallbackRetryPrimaryCommand =
  | { kind: "retry" }
  /** The command with something after it. Nothing is done. */
  | { kind: "unexpected-argument"; argument: string };

/**
 * Read the command out of a chat line, or return null if it is not one.
 *
 * Case-insensitive and whole-token, for the same two reasons
 * `parseFallbackInjectCommand` is: an Android keyboard capitalizes after the
 * slash by default, and on a release device a command that silently became an
 * ordinary chat message is indistinguishable from a broken one.
 *
 * It takes no argument, so an argument is refused rather than ignored. Ignoring
 * it would make `/fallback-retry-primary off` — a thing a reader of the other
 * command would plausibly type — perform the retry.
 */
export function parseFallbackRetryPrimaryCommand(
  text: string,
): ParsedFallbackRetryPrimaryCommand | null {
  const tokens = text.trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  if (tokens[0].toLowerCase() !== FALLBACK_RETRY_PRIMARY_COMMAND) return null;
  const rest = tokens.slice(1);
  return rest.length === 0 ? { kind: "retry" } : { kind: "unexpected-argument", argument: rest.join(" ") };
}

/** Everything the command touches. Supplied, so the sequence is testable. */
export interface FallbackRetryPrimaryPorts {
  /** The claim on the live session, already serial-checked. */
  claim(): FallbackSessionClaim | null;
  /** The registry's selected row. Never the claim's recorded primary. */
  selected(): Promise<InstalledModel | null>;
  /** The engine's live session. */
  loadedSession(): LoadedSessionIdentity | null;
  /**
   * Release everything, and say whether the session this was about let go.
   *
   * `confirmed` is the caller's reading of the teardown receipts for that
   * exact serial — not "the newest receipt" and not "the call returned".
   */
  release(required: LoadedSessionIdentity): Promise<{ confirmed: boolean; reason: string }>;
  /** Drop the sticky claim. Called whether the load then succeeds or not. */
  clearClaim(): void;
  /** Load this row, exactly as the activation path would. Throws its words. */
  load(model: InstalledModel): Promise<void>;
}

export type FallbackRetryPrimaryStatus =
  /** The selection is loaded and the claim is gone. */
  | "restored"
  /** No sticky fallback was active. Nothing was touched. */
  | "no-fallback"
  /** No model is selected, so there is nothing to restore to. */
  | "no-selection"
  /** The fallback session did not confirm its release. Nothing was loaded. */
  | "release-refused"
  /** The session was released and the selection would not load. */
  | "load-failed"
  /** The command carried an argument. Nothing was touched. */
  | "unexpected-argument";

export interface FallbackRetryPrimaryOutcome {
  status: FallbackRetryPrimaryStatus;
  /** Shown to whoever typed the command. Always non-empty, in their language. */
  message: string;
  /** True where the message belongs in the red banner rather than the amber one. */
  failed: boolean;
}

const say = (lang: Language, en: string, it: string): string => (lang === "it" ? it : en);

/**
 * Recognize and run the command. Returns null when `text` is not it.
 *
 * Every outcome is a sentence — including the three that change nothing —
 * because this command's whole purpose is to be the user's answer to a state
 * they cannot otherwise see, and "nothing happened" is the one reply that
 * would leave them where they started.
 */
export async function runFallbackRetryPrimaryCommand(
  text: string,
  lang: Language,
  ports: FallbackRetryPrimaryPorts,
): Promise<FallbackRetryPrimaryOutcome | null> {
  const parsed = parseFallbackRetryPrimaryCommand(text);
  if (!parsed) return null;
  if (parsed.kind === "unexpected-argument") {
    return {
      status: "unexpected-argument",
      failed: false,
      message: say(
        lang,
        `${FALLBACK_RETRY_PRIMARY_COMMAND} takes no argument, so "${parsed.argument}" was not ` +
          "understood. Nothing was changed.",
        `${FALLBACK_RETRY_PRIMARY_COMMAND} non accetta argomenti, quindi "${parsed.argument}" ` +
          "non è stato interpretato. Niente è stato modificato.",
      ),
    };
  }

  const claim = ports.claim();
  if (!claim) {
    const live = ports.loadedSession();
    const where = live
      ? say(lang, `the live session is serial ${live.serial} on ${live.backend}`,
            `la sessione attiva è la serial ${live.serial} su ${live.backend}`)
      : say(lang, "nothing is loaded", "non c'è nessun modello caricato");
    return {
      status: "no-fallback",
      failed: false,
      message: say(
        lang,
        `No fallback session is active (${where}), so there is nothing to retry. The next ` +
          "message runs on the selected model.",
        `Nessuna sessione di fallback attiva (${where}): non c'è niente da riprovare. Il ` +
          "prossimo messaggio usa il modello selezionato.",
      ),
    };
  }

  const selected = await ports.selected().catch(() => null);
  if (!selected) {
    return {
      status: "no-selection",
      failed: false,
      message: say(
        lang,
        `A fallback session is active (it replaced ${claim.primaryModelName}), but no model is ` +
          "selected, so there is nothing to restore. Choose one in Manage Models. Nothing was " +
          "changed.",
        `È attiva una sessione di fallback (ha sostituito ${claim.primaryModelName}), ma nessun ` +
          "modello è selezionato: non c'è niente da ripristinare. Scegline uno in Gestione " +
          "modelli. Niente è stato modificato.",
      ),
    };
  }

  // Read again, immediately before the release: the claim was serial-checked
  // when it was read, and this is the identity the teardown has to attest to.
  const live = ports.loadedSession();
  if (!live || live.serial !== claim.sessionSerial) {
    return {
      status: "no-fallback",
      failed: false,
      message: say(
        lang,
        "The fallback session ended while this command was running, so there is nothing to " +
          `release. ${selected.displayName} will be loaded by the next message.`,
        "La sessione di fallback è terminata mentre il comando era in corso: non c'è niente da " +
          `rilasciare. ${selected.displayName} verrà caricato al prossimo messaggio.`,
      ),
    };
  }

  const released = await ports
    .release(live)
    .catch((err: unknown) => ({
      confirmed: false,
      reason: err instanceof Error ? err.message : String(err),
    }));
  if (!released.confirmed) {
    // The claim is deliberately LEFT in place. The session it describes is
    // still there — that is what an unconfirmed release means — so retracting
    // the claim would hide a live fallback session behind a cleared record.
    return {
      status: "release-refused",
      failed: true,
      message: say(
        lang,
        `The fallback session did not confirm its release, so ${selected.displayName} was not ` +
          `loaded over it: ${released.reason}`,
        `La sessione di fallback non ha confermato il rilascio, quindi ${selected.displayName} ` +
          `non è stato caricato al suo posto: ${released.reason}`,
      ),
    };
  }

  ports.clearClaim();
  try {
    await ports.load(selected);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      status: "load-failed",
      failed: true,
      message: say(
        lang,
        `The fallback session was released and ${selected.displayName} did not load: ${reason} ` +
          "Nothing is loaded now. Send a message to try it again, or pick another model in " +
          "Manage Models.",
        `La sessione di fallback è stata rilasciata e ${selected.displayName} non si è caricato: ` +
          `${reason} Ora non c'è nessun modello caricato. Invia un messaggio per riprovare, o ` +
          "scegline un altro in Gestione modelli.",
      ),
    };
  }
  return {
    status: "restored",
    failed: false,
    message: say(
      lang,
      `${selected.displayName} is loaded again, replacing the fallback session that answered ` +
        `after it failed (${claim.failureClass}). The selection was never changed.`,
      `${selected.displayName} è di nuovo caricato, al posto della sessione di fallback che ` +
        `aveva risposto dopo il suo errore (${claim.failureClass}). La selezione non è mai ` +
        "stata modificata.",
    ),
  };
}
