/**
 * `/fallback-inject <case>` — the one way to arm the fallback failure seam.
 *
 * Split out of chat-store as a pure module for two reasons. It is the whole of
 * the recognition rule, so the rule can be tested exhaustively without loading
 * the store's native stack; and it is the only production caller of
 * {@link armFallbackFailureInjection}, so "where can injection be armed from"
 * is answered by one file rather than by reading a reducer.
 *
 * ## It works in a release APK, and the gate is origin, not build type
 *
 * The fallback path is validated against release builds, because that is where
 * QAIRT, GenieX, native teardown and model switching behave as they ship. A
 * `__DEV__` gate therefore gated the seam out of the only environment it was
 * needed in. See `fallback-failure-injection.ts` → *Availability*.
 *
 * What keeps it safe instead:
 *
 *   - OFF by default in every build, process-local, cleared by a restart.
 *   - Nothing happens unless a person types the command. There is no Settings
 *     control, no automatic enablement and no other call site.
 *   - {@link runFallbackInjectCommand} takes a
 *     {@link FallbackInjectionOrigin}, and the arming function refuses
 *     anything but `"user-typed-input"`. Model output, tool output, restored
 *     history and imported conversation content are `"replayed-content"` and
 *     cannot arm the seam even if such text is handed to this function
 *     verbatim.
 *   - It only produces the four existing failure SHAPES. No fallback rule is
 *     relaxed and nothing is overridden: eligibility, cleanup authorization,
 *     consent and the fresh checks all run as they do for a real failure.
 *   - One-shot, and `off` (or a bare `/fallback-inject`) disarms.
 *
 * ## What `"user-typed-input"` does and does not claim
 *
 * It claims the text was SUBMITTED from the composer by a person in this
 * session — not that every character was keyed in by hand. The widget's
 * `lodnarb://chat?voice_text=…` deep link is BROWSABLE, so another app or a web
 * page can PRE-FILL the composer; `app/(shell)/index.tsx` deliberately never
 * auto-sends such a link, so a person still has to read the line and press
 * send. That is the app's existing posture for all chat content, and the worst
 * a successful trick achieves here is one deliberately failed generation,
 * announced in the error banner and in Diagnostics, with every fallback rule
 * still enforced. It is recorded rather than defended against because
 * tightening it would mean distrusting the composer, which is the surface the
 * seam exists to be driven from.
 *
 * ## Why recognition is case-insensitive
 *
 * The chat composer is an ordinary `TextInput` with the platform default
 * `autoCapitalize="sentences"`, so an Android keyboard will often capitalize
 * the first letter after the slash. On a release device, where there is no
 * Metro log to explain why nothing happened, `/Fallback-inject` silently
 * becoming an ordinary chat message is indistinguishable from the seam being
 * broken. The command token and the case name are both matched without regard
 * to case; nothing else about the text is tolerated.
 */

import {
  armFallbackFailureInjection,
  FALLBACK_INJECTION_CASES,
  type FallbackInjectionCase,
  type FallbackInjectionOrigin,
} from "./fallback-failure-injection";

export const FALLBACK_INJECT_COMMAND = "/fallback-inject";

/** What the text asked for, before anything is armed. */
export type ParsedFallbackInjectCommand =
  /** `/fallback-inject <case>` */
  | { kind: "arm"; case: FallbackInjectionCase }
  /** `/fallback-inject off`, or the bare command. */
  | { kind: "disarm" }
  /** The command, with something that is not a case and not `off`. */
  | { kind: "unknown-case"; argument: string };

/**
 * Read the command out of a chat line, or return null if it is not one.
 *
 * Pure, and deliberately strict: the trimmed text must START with the command
 * as a whole token, and may carry at most one further token. `startsWith` on
 * the bare string (the previous rule) accepted `/fallback-injectfoo`, and
 * anything after the case name was silently ignored — so a typo'd second
 * argument read as a successful arm.
 */
export function parseFallbackInjectCommand(
  text: string,
): ParsedFallbackInjectCommand | null {
  const tokens = text.trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  if (tokens[0].toLowerCase() !== FALLBACK_INJECT_COMMAND) return null;

  const rest = tokens.slice(1);
  if (rest.length === 0) return { kind: "disarm" };
  if (rest.length > 1) return { kind: "unknown-case", argument: rest.join(" ") };

  const argument = rest[0].toLowerCase();
  if (argument === "off") return { kind: "disarm" };
  const match = FALLBACK_INJECTION_CASES.find((known) => known === argument);
  return match ? { kind: "arm", case: match } : { kind: "unknown-case", argument: rest[0] };
}

/** What happened, and the line to show for it. */
export interface FallbackInjectCommandOutcome {
  status: "armed" | "disarmed" | "unknown-case" | "refused";
  /** The case now armed, or null. */
  armed: FallbackInjectionCase | null;
  /** Shown to whoever typed the command. Always non-empty. */
  message: string;
}

/**
 * Recognize and apply the command. Returns null when `text` is not it.
 *
 * `origin` is the caller's own statement about where the text came from, and is
 * the gate that replaced the build-type gate — a caller handling anything other
 * than freshly typed composer input passes `"replayed-content"` and gets a
 * refusal rather than an arm.
 *
 * An unrecognized case leaves the armed slot exactly as it was: a typo must not
 * be able to disarm an injection a tester has just set up, and must not look
 * like one either.
 */
export function runFallbackInjectCommand(
  text: string,
  origin: FallbackInjectionOrigin,
): FallbackInjectCommandOutcome | null {
  const parsed = parseFallbackInjectCommand(text);
  if (!parsed) return null;

  if (parsed.kind === "unknown-case") {
    return {
      status: "unknown-case",
      armed: null,
      message:
        `Unknown injection case "${parsed.argument}". One of: ` +
        `${FALLBACK_INJECTION_CASES.join(", ")}, or "off". Nothing was changed.`,
    };
  }

  const requested = parsed.kind === "arm" ? parsed.case : null;
  const outcome = armFallbackFailureInjection(requested, origin);
  if (outcome.refused) {
    return { status: "refused", armed: null, message: outcome.refused };
  }
  return outcome.armed
    ? {
        status: "armed",
        armed: outcome.armed,
        message:
          `Fallback failure injection armed: ${outcome.armed}. It applies to the next ` +
          "generation only, and is cleared by restarting the app." +
          (outcome.armed === "stall-fallback-before-output"
            ? " Its primary fails before output, and its fallback attempt is then held " +
              "with zero output, so the stall-recovery prompt opens after 3 minutes. " +
              "Cancelling settles the held call."
            : outcome.armed === "stall-fallback-never-settles"
              ? " Its primary fails before output, and its fallback attempt is then held " +
                "with zero output and IGNORES cancellation, so Stop, Stop + unload and Try " +
                "next fallback end with the runtime blocked. Only restarting the app clears it."
              : ""),
      }
    : {
        status: "disarmed",
        armed: null,
        message: "Fallback failure injection disarmed.",
      };
}
