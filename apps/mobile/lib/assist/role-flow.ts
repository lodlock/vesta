// What Settings says around "Set LODNARB as assistant" (docs/BUGS.md #100).
//
// The choice is made in a system screen that returns no result, so the outcome is
// learned by re-checking the role when LODNARB comes back to the foreground. A
// cancelled chooser, choosing another app and choosing "None" are
// indistinguishable from here, and they get the same truthful answer: not selected,
// nothing changed. Nothing in this flow changes the role itself.

import type { AssistantRoleOutcome } from "../native/assist";

/** The note shown right after the button is pressed. */
export function assistantRequestNote(outcome: AssistantRoleOutcome | string): string {
  switch (outcome) {
    case "held":
      return "LODNARB is already your digital assistant.";
    case "settings":
      return "Choose LODNARB as the digital assistant app, then come back.";
    case "no-activity":
      return "Open LODNARB and try again.";
    case "unavailable":
      return "This device has no digital assistant setting LODNARB can open.";
    default:
      // An outcome this build does not know (a newer or older native side). Saying
      // nothing was exactly the defect; say something true instead.
      return "Couldn't open the assistant setting.";
  }
}

/**
 * The note after returning from the system chooser. `heldNow` is the re-checked
 * role; null means it could not be read, which is not "not selected".
 */
export function assistantReturnNote(heldNow: boolean | null): string {
  if (heldNow === true) return "LODNARB is now your digital assistant.";
  if (heldNow === false) return "LODNARB wasn't selected. Your assistant setting is unchanged.";
  return "Couldn't check the assistant setting.";
}
