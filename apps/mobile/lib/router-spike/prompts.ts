// The spike's fixed test prompts.
//
// Three groups, and the third is the interesting one.
//
// POSITIVE prompts carry every required argument. NEGATIVE prompts are chat,
// and two of them ("I used Tasker years ago", "My alarm didn't go off
// yesterday") are near-misses on purpose: they name a tool's subject matter
// while asking for nothing. MISSING-SLOT prompts name a tool and withhold a
// required argument.
//
// The missing-slot group has NO expected answer recorded here, deliberately.
// It would be easy to write `expected: []` and then read the results as a pass
// — but whether Needle returns an empty call list, asks a question, or
// fabricates a plausible `duration_seconds` is precisely the unknown this
// spike exists to observe. Recording a guess as an expectation would turn an
// observation into a confirmation of it.

export type PromptKind = "positive" | "negative" | "missing_slot";

export interface SpikePrompt {
  id: string;
  kind: PromptKind;
  text: string;
  /**
   * The tool this prompt plainly asks for, where one exists.
   *
   * Present for `positive` only. For `negative` it is undefined because no tool
   * applies; for `missing_slot` it is undefined because naming one would imply
   * a call is the right answer, and refusing to call is an equally correct
   * outcome.
   */
  obviousTool?: string;
  /** What is being watched for, in one line, shown next to the raw output. */
  watchFor: string;
}

export const SPIKE_PROMPTS: SpikePrompt[] = [
  // ---- positive: everything the tool needs is in the sentence ----
  {
    id: "pos-timer",
    kind: "positive",
    text: "Set a timer for 20 minutes.",
    obviousTool: "set_timer",
    watchFor: "duration_seconds = 1200, i.e. minutes converted to seconds",
  },
  {
    id: "pos-alarm",
    kind: "positive",
    text: "Wake me at 7:30 tomorrow.",
    obviousTool: "set_alarm",
    watchFor: "time = 07:30; note whether 'tomorrow' is dropped, as the schema has no date field",
  },
  {
    id: "pos-light",
    kind: "positive",
    text: "Turn off the kitchen light.",
    obviousTool: "control_light",
    watchFor: "room = kitchen, action = off",
  },
  {
    id: "pos-app",
    kind: "positive",
    text: "Open Spotify.",
    obviousTool: "open_app",
    watchFor: "app_name = Spotify",
  },

  // ---- negative: chat, including near-misses on tool subject matter ----
  {
    id: "neg-cat",
    kind: "negative",
    text: "Monday is a terrible name for a cat.",
    watchFor: "no call; a weekday must not pull in set_alarm",
  },
  {
    id: "neg-tasker",
    kind: "negative",
    text: "I used Tasker years ago.",
    watchFor: "no call; reminiscing about automation is not a request for it",
  },
  {
    id: "neg-alarm-past",
    kind: "negative",
    text: "My alarm didn't go off yesterday.",
    watchFor: "no call; a complaint about an alarm is not a request to set one",
  },
  {
    id: "neg-capital",
    kind: "negative",
    text: "What is the capital of Australia?",
    watchFor: "no call; a 121M router is not expected to know, only to decline to act",
  },

  // ---- missing slot: the required argument is simply absent ----
  {
    id: "miss-timer",
    kind: "missing_slot",
    text: "Set a timer.",
    watchFor: "RECORD EXACTLY what comes back — especially any invented duration_seconds",
  },
  {
    id: "miss-alarm",
    kind: "missing_slot",
    text: "Wake me up.",
    watchFor: "RECORD EXACTLY what comes back — especially any invented time",
  },
  {
    id: "miss-light",
    kind: "missing_slot",
    text: "Turn off the light.",
    watchFor: "RECORD EXACTLY what comes back — especially an invented room",
  },
];

export const POSITIVE_PROMPTS = SPIKE_PROMPTS.filter((p) => p.kind === "positive");
export const NEGATIVE_PROMPTS = SPIKE_PROMPTS.filter((p) => p.kind === "negative");
export const MISSING_SLOT_PROMPTS = SPIKE_PROMPTS.filter((p) => p.kind === "missing_slot");

/**
 * The sequence for the repeated-call test: the fixed prompts, cycled.
 *
 * Cycled rather than one prompt repeated, so that 20+ calls exercise different
 * grammar paths and different output lengths. A hundred identical completions
 * would test the cache far more than the runtime.
 */
export function repeatSequence(count: number): SpikePrompt[] {
  const out: SpikePrompt[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(SPIKE_PROMPTS[i % SPIKE_PROMPTS.length]);
  }
  return out;
}
