/**
 * The chat composer's slash-command catalog, and the picker rule over it.
 *
 * Pure. No store, no native call, no arming, no side effect of any kind. It
 * answers two questions and nothing else: which commands exist in THIS build,
 * and — given what is currently in the composer — which rows the picker should
 * offer.
 *
 * ## Why a catalog exists at all
 *
 * `/fallback-inject <case>` has to be typed exactly, on a phone keyboard, in a
 * release APK, with no Metro log to explain a typo. The case names are long and
 * hyphenated (`cleanup-unconfirmed`), the composer's default
 * `autoCapitalize="sentences"` fights the leading slash, and the only feedback
 * for a mistyped case is a line in the error banner after the fact. So the
 * names are offered as tappable rows instead of recalled.
 *
 * ## What this is NOT
 *
 * - **It does not execute anything.** Tapping a row only rewrites the composer
 *   text. The user still presses Send, and the text then goes through
 *   `chat-store.submitUserInput` exactly as if it had been typed — which is
 *   what keeps `"user-typed-input"` a true statement at the one call site that
 *   makes it (see lib/llm/fallback-inject-command.ts). A picker that submitted
 *   on tap would be a second path into the injection seam, and there must be
 *   exactly one.
 * - **It is not the recognizer.** `parseFallbackInjectCommand` remains the only
 *   thing that decides what a line means. This module offers completions for a
 *   line a person is composing; if the two ever disagree, the recognizer is
 *   right and this is a display bug. The command NAME and the case list are
 *   imported from the recognizer's own module rather than retyped, so the one
 *   thing that must not drift cannot.
 * - **It grants no capability.** Every command offered here could already be
 *   typed by hand in exactly the same build. `devOnly` rows are filtered out of
 *   a release bundle because those commands do nothing there, not because
 *   hiding them protects anything.
 * - **A hidden argument is still a real argument.** The two `stall-*` cases
 *   are a hidden release test seam: offered here only in a `__DEV__` bundle,
 *   because an ordinary release user browsing `/` should not be invited to
 *   block their own runtime, and still honoured when typed exactly in a
 *   release APK, because that is where the stall-recovery path is physically
 *   validated. Hiding a row changes what is ADVERTISED, never what the
 *   recognizer accepts — the origin gate in `fallback-inject-command.ts` is
 *   the only gate, for these cases as for every other.
 */

import {
  FALLBACK_INJECTION_CASES,
  fallbackInjectionDescription,
  isStallInjectionCase,
  type FallbackInjectionCase,
} from "../llm/fallback-failure-injection";
import { FALLBACK_INJECT_COMMAND } from "../llm/fallback-inject-command";
import {
  FALLBACK_RETRY_PRIMARY_COMMAND,
  FALLBACK_RETRY_PRIMARY_SUMMARY,
} from "../llm/fallback-retry-primary";

/** One tappable argument row. */
export interface SlashCommandParameter {
  /** The exact token inserted into the composer. Never a display form. */
  value: string;
  /** One line under it. What this argument does. */
  description: string;
  /**
   * Offered only in a `__DEV__` bundle. Picker visibility and nothing else:
   * unlike {@link SlashCommandSpec.devOnly}, the argument still WORKS in a
   * release bundle when typed exactly — it is just not advertised there.
   */
  devOnly?: boolean;
}

export interface SlashCommandSpec {
  /** With the leading slash, exactly as it must be typed. */
  name: string;
  summary: string;
  /** Empty for a command that takes no argument. */
  parameters: readonly SlashCommandParameter[];
  /**
   * This command does nothing in a release bundle.
   *
   * `/benchmark-prefill` compares the frozen historical prompt builders under
   * `lib/dev/`, which are deliberately kept out of the release bundle, and
   * `/session-clear` is a cold-start measurement aid. Both are `__DEV__`-gated
   * in `submitUserInput`, so offering them on a device would offer a row that
   * silently sends an ordinary chat message.
   */
  devOnly: boolean;
}

/**
 * What each injected case exercises, in one line each.
 *
 * Two groups. The first four inject a SHAPE — a pre-classified eligible
 * failure, arranged so one of the executor's sequencing decisions is the only
 * thing under test. The `native-*` four inject EVIDENCE: the exact value a
 * real backend throws, classified by the production classifier, so the lines
 * describing them say what the classifier should conclude rather than what the
 * executor should do about it. Their text is read from the seam itself, so a
 * fixture and its description cannot drift apart.
 */
const INJECTION_CASE_DESCRIPTIONS: Record<FallbackInjectionCase, string> = {
  "fail-before-output":
    "Eligible zero-output failure — the success path: cleanup, consent, fresh checks, one fallback.",
  "fail-after-output":
    "One token, then the same failure. Output is partial, so the contract must REFUSE a fallback.",
  "cleanup-unconfirmed":
    "The eligible failure, then no teardown and no receipt. The fallback must be blocked.",
  "cancel-before-fallback":
    "The eligible failure, then the run's cancellation latch reads true at the next checkpoint.",
  "native-qairt-generate-failed":
    "Real native evidence: " +
    (fallbackInjectionDescription("native-qairt-generate-failed") ?? ""),
  "native-qairt-prompt-too-long":
    "Real native evidence: " +
    (fallbackInjectionDescription("native-qairt-prompt-too-long") ?? ""),
  "native-llama-context-full":
    "Real native evidence: " +
    (fallbackInjectionDescription("native-llama-context-full") ?? ""),
  "native-unrecognised-code":
    "Real native evidence: " +
    (fallbackInjectionDescription("native-unrecognised-code") ?? ""),
  "stall-fallback-before-output":
    "Primary fails, then the FALLBACK attempt stays silent: the real 180 s stall prompt " +
    "opens. Cancellation settles it — for testing A, B, C and D.",
  "stall-fallback-never-settles":
    "As above, but the silent call ignores cancellation: the 30 s grace runs out and the " +
    "runtime is blocked until the app is restarted.",
};

/**
 * The commands, in the order the picker offers them.
 *
 * `/fallback-inject`'s arguments are derived from
 * {@link FALLBACK_INJECTION_CASES} rather than listed here, so a case added to
 * the seam appears in the picker without a second edit — and a case removed
 * cannot linger as a row that the recognizer then rejects. `off` is appended
 * because it is a real argument the recognizer accepts and is not one of the
 * cases.
 */
export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  {
    name: FALLBACK_INJECT_COMMAND,
    summary:
      "Arm one synthetic primary-generation failure for the next turn. One-shot, " +
      "off by default, cleared by restarting the app. No fallback rule is relaxed.",
    parameters: [
      ...FALLBACK_INJECTION_CASES.map((value) => ({
        value,
        description: INJECTION_CASE_DESCRIPTIONS[value],
        // A hidden release test seam: typed by hand on a release device, never
        // offered to one. The established cases keep their release rows.
        ...(isStallInjectionCase(value) ? { devOnly: true } : {}),
      })),
      { value: "off", description: "Disarm. Nothing will be injected." },
    ],
    devOnly: false,
  },
  {
    // Ends a sticky fallback: the summary is imported from the command's own
    // module rather than retyped, so the picker and the command cannot
    // describe it differently. No arguments — the target is the selected
    // model, and offering a choice here would be a second way to select one.
    name: FALLBACK_RETRY_PRIMARY_COMMAND,
    summary: FALLBACK_RETRY_PRIMARY_SUMMARY,
    parameters: [],
    devOnly: false,
  },
  {
    name: "/benchmark-prefill",
    summary: "Compare the frozen historical prompt builders' prefill cost.",
    parameters: [],
    devOnly: true,
  },
  {
    name: "/session-clear",
    summary: "Delete the on-disk prefix KV session cache, to measure a cold start.",
    parameters: [],
    devOnly: true,
  },
];

/**
 * The commands, and the arguments, this build offers.
 *
 * In a release bundle a `devOnly` command is dropped (it does nothing there)
 * and a `devOnly` argument is dropped from its command's rows (it still works
 * when typed — see {@link SlashCommandParameter.devOnly}).
 */
export function availableSlashCommands(dev: boolean): readonly SlashCommandSpec[] {
  if (dev) return SLASH_COMMANDS;
  return SLASH_COMMANDS.filter((c) => !c.devOnly).map((c) =>
    c.parameters.some((p) => p.devOnly)
      ? { ...c, parameters: c.parameters.filter((p) => !p.devOnly) }
      : c,
  );
}

/**
 * What the picker should show for the text currently in the composer.
 *
 * `hidden` for everything that is not a command being composed, which is almost
 * all input. The two open states are deliberately different shapes rather than
 * one list with a mode flag: a parameter row completes a KNOWN command, and the
 * row needs that command in hand to build the text it inserts.
 */
export type SlashPickerState =
  | { kind: "hidden" }
  | { kind: "commands"; matches: readonly SlashCommandSpec[] }
  | {
      kind: "parameters";
      command: SlashCommandSpec;
      matches: readonly SlashCommandParameter[];
    };

const HIDDEN: SlashPickerState = { kind: "hidden" };

/**
 * The picker rule.
 *
 * Case-insensitive throughout, for the same reason the recognizer is: an
 * Android keyboard capitalizes the first letter after the slash by default, and
 * `/Fallback-inject` must offer the same rows as `/fallback-inject`.
 *
 * The leading slash must be the FIRST character of the message — not of some
 * later line. A slash mid-sentence is punctuation, and a composer holding a
 * paragraph is not composing a command.
 */
export function slashPickerState(text: string, dev: boolean): SlashPickerState {
  if (!text.startsWith("/")) return HIDDEN;
  // A newline means this is prose that happens to begin with a slash.
  if (/[\n\r]/.test(text)) return HIDDEN;

  const commands = availableSlashCommands(dev);
  const tokens = text.split(/\s+/).filter((t) => t.length > 0);
  const trailingSpace = /\s$/.test(text);
  const head = (tokens[0] ?? "").toLowerCase();

  // Still typing the name: offer every command it could become. A bare "/"
  // tokenizes to ["/"], which is a prefix of everything — which is exactly the
  // wanted behaviour for the first keystroke.
  if (tokens.length <= 1 && !trailingSpace) {
    const matches = commands.filter((c) => c.name.startsWith(head));
    return matches.length ? { kind: "commands", matches } : HIDDEN;
  }

  const command = commands.find((c) => c.name === head);
  // A complete name that is not a command of this build. Nothing to offer, and
  // nothing is guessed at: the text is the user's.
  if (!command) return HIDDEN;
  if (command.parameters.length === 0) return HIDDEN;
  // More than one argument is not a shape any command has, so there is nothing
  // to complete. The recognizer rejects it too — see parseFallbackInjectCommand.
  if (tokens.length > 2) return HIDDEN;

  const typed = (tokens[1] ?? "").toLowerCase();
  // An argument already typed in full stays shown as the single matching row,
  // so the picker confirms the choice instead of vanishing at the last letter.
  const matches = command.parameters.filter((p) => p.value.startsWith(typed));
  return matches.length ? { kind: "parameters", command, matches } : HIDDEN;
}

/**
 * The composer text after tapping a command row.
 *
 * A command with arguments gets a trailing space, which is what moves the
 * picker on to its parameters — the insertion and the next picker state are
 * the same string, so there is no second rule to keep in step.
 */
export function insertSlashCommand(command: SlashCommandSpec): string {
  return command.parameters.length ? `${command.name} ` : command.name;
}

/** The composer text after tapping a parameter row. Complete, and not sent. */
export function completeSlashParameter(
  command: SlashCommandSpec,
  parameter: SlashCommandParameter,
): string {
  return `${command.name} ${parameter.value}`;
}
