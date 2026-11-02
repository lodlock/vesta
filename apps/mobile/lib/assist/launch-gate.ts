// The launch gate of a newly mounted React root: is this Activity an assistant invocation, an
// ordinary launch, or neither?
//
// The pending invocation is read first. If there is none, the native contract says what this
// Activity is for (`adopt` is the assist store's adoptLaunch). A `pending` answer means the
// Activity is bound to a live invocation whose transcript is still unread in the bridge: the
// root reads it itself instead of falling through to the app. The read is exactly-once, so if
// the event path got there first this read is empty, that path is already handling it, and the
// launch is asked once more. A second `pending` is a newer invocation the event path will read.
// Bounded: at most two reads of each.

import type { AssistLaunch, AssistRequest } from "../native/assist";
import type { LaunchAdoption } from "../store/assist-store";

export interface LaunchGateDeps {
  consume: () => Promise<AssistRequest | null>;
  getLaunch: () => Promise<AssistLaunch | null>;
  adopt: (launch: AssistLaunch | null) => LaunchAdoption;
}

export interface LaunchGateResult {
  /** The invocation this root is to handle, if it read one. */
  assist: AssistRequest | null;
  /** What adoptLaunch decided; null when the root read an invocation instead. */
  adopted: LaunchAdoption | null;
}

export async function resolveAssistLaunch(deps: LaunchGateDeps): Promise<LaunchGateResult> {
  let assist = await deps.consume();
  if (assist) return { assist, adopted: null };
  let adopted = deps.adopt(await deps.getLaunch());
  if (adopted !== "pending") return { assist: null, adopted };
  assist = await deps.consume();
  if (assist) return { assist, adopted: null };
  adopted = deps.adopt(await deps.getLaunch());
  return { assist: null, adopted };
}
