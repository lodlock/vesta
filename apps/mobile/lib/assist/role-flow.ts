// What Settings says around the digital-assistant setting (docs/BUGS.md #100,
// G01 round 2).
//
// Two separate things, never merged into one button:
//   - STATUS: whether LODNARB holds the assistant role, read from the system
//     (`isDefaultAssistant`) on mount and whenever LODNARB returns to the
//     foreground, so a change made in Android settings shows up on return.
//   - ACTION: the button opens Android's assistant setting, always. It does not
//     report a status instead of opening, and it never sets the role.
//
// The choice is made in a system screen that returns no result, so the outcome
// is learned by re-checking the role on return. A cancelled chooser, choosing
// another app and choosing "None" are indistinguishable from here, and they get
// the same truthful answer.

import type { AssistantSettingsOutcome } from "../native/assist";

/** Status line. null = the role could not be read, which is not "not selected". */
export function assistantStatusText(held: boolean | null): string {
  if (held === true) return "Status: LODNARB is your digital assistant.";
  if (held === false) return "Status: LODNARB is not your digital assistant.";
  return "Status: couldn't check the digital assistant setting.";
}

/** The button opens settings in both states; only its wording follows the status. */
export function assistantButtonLabel(held: boolean | null): string {
  return held === true ? "Open assistant settings" : "Set LODNARB as assistant";
}

/**
 * How to get there, because Android does not show a chooser directly: the
 * button opens a settings screen, and the setting is one level further in.
 * Names differ by Android version and manufacturer, so the alternatives are
 * spelled out.
 */
export const ASSISTANT_SETUP_STEPS =
  "The button opens Android's assistant settings. Tap “Digital assistant app” " +
  "(it shows the current one), choose LODNARB, confirm, " +
  "then come back here. On some phones it is under Settings › Apps › Default apps " +
  "› Digital assistant app, or “Assistant & voice input”; search Settings for " +
  "“digital assistant” if you can't find it.";

/** The note shown right after the button is pressed. */
export function assistantRequestNote(outcome: AssistantSettingsOutcome | string): string {
  switch (outcome) {
    case "settings":
      return "Android's assistant settings are open. Choose LODNARB under Digital assistant app, then come back.";
    case "no-activity":
      return "Open LODNARB and try again.";
    case "unavailable":
      return "This device has no digital assistant setting LODNARB can open. Search Settings for “digital assistant”.";
    default:
      // An outcome this build does not know (a newer or older native side). Saying
      // nothing was exactly the defect; say something true instead.
      return "Couldn't open the assistant setting.";
  }
}

/**
 * The note after returning from the system setting: the role before the button
 * was pressed against the role re-checked now. null means it could not be read.
 */
export function assistantReturnNote(heldBefore: boolean | null, heldNow: boolean | null): string {
  if (heldNow === null) return "Couldn't check the assistant setting.";
  if (heldNow) {
    return heldBefore === true
      ? "LODNARB is still your digital assistant."
      : "LODNARB is now your digital assistant.";
  }
  return heldBefore === true
    ? "LODNARB is no longer your digital assistant."
    : "LODNARB wasn't selected. Your assistant setting is unchanged.";
}
