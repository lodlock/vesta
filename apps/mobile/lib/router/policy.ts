// The one instruction every LODNARB router model is given, whichever engine runs it.
//
// WHY THIS IS IN LODNARB AND NOT IN THE TRAINING REPOSITORY
//
// `docs/router-temporal-rules.md` §7 used to say the wording was "the
// `vesta-router` side's to write". That was the wrong home for it. What the text
// says is not a training preference — it is LODNARB's grounding contract, stated to
// the model in advance:
//
//     an argument must come from the user's request; the context line is not the
//     user's request.
//
// `lib/router/grounding.ts` enforces exactly that, and refuses a call that
// breaks it. A model told something different is being trained to fail a screen
// it was never shown. So the text lives beside the screen, versioned, and the
// training repository consumes it rather than restating it — the same
// arrangement, and for the same reason, as the tool surface
// (`docs/router-model/tool-surface/`).
//
// WHAT IT IS NOT
//
// It is not a whole system prompt, and this module supplies no default one.
// `deviceRouterEngineLoader` still REQUIRES the caller to pass `systemPrompt`,
// because the rest of a router model's instruction — its output format, its
// outcome vocabulary — belongs to that model's contract and no LODNARB router model
// exists yet for either engine. This is the policy block that prompt must
// CONTAIN, verbatim.
//
// It is backend-neutral by construction: it names no output format, no engine,
// no tool and no JSON. Needle and FunctionGemma receive the identical bytes, for
// the same reason the host renders the `[Time context: ...]` line once for both.
//
// IT IS MODEL INPUT, SO IT IS VERSIONED AND HASHED
//
// Changing a word changes what the model was asked and makes two runs
// incomparable with nothing in their numbers to say so. `ROUTER_POLICY_VERSION`
// moves with the text, `__tests__/policy.test.ts` pins the exact bytes and the
// digest, and a run carries the digest of the whole prompt it sent as
// `provenance.inference.systemPromptSha256` (`docs/router-evaluation.md` §6).

/**
 * The policy block, verbatim.
 *
 * Five things, in the order a model needs them, and nothing else. Every line
 * earns its place against a failure that has actually been observed:
 *
 *   the framing        the spike emitted `07:00` for "Wake me up." — an argument
 *                      with no request behind it at all.
 *   rules 1 and 2      protocol 3 put a year, two dates, a clock reading to the
 *                      second and an offset in front of the model. Stock Needle
 *                      copied from it. The line is for READING the user's words,
 *                      never for supplying values of its own.
 *   rule 3             the same copying, in its quietest form: a date or a number
 *                      from the context landing in a label, a title or a slot the
 *                      user never spoke about.
 *   rule 4             a required argument is where a model confabulates, because
 *                      the schema says it must be present.
 *
 * Deliberately NOT here: what "tomorrow" or "Friday" resolves to. LODNARB owns
 * scheduling semantics and enforces them by re-deriving the value
 * (`lib/router/temporal.ts`); restating the rules here would be a second
 * authority that can disagree with the first.
 */
export const ROUTER_POLICY = `Tool arguments come from the user's request.

Some turns begin with a [Time context: ...] line. It is a system note, not the user's words.

1. Use it only to turn a time or date the user already mentioned into an absolute value.
2. It is never evidence that the user asked for anything in it. A date, clock reading, offset, zone or number on that line is not a value the user requested.
3. Never copy a value from that line into an argument the user did not ask for, and never into a label, a title or a name.
4. If the request does not give you a required argument, report the request as incomplete. Do not invent one.`;

/**
 * The version of the text above.
 *
 * Moves on ANY change to the bytes, including punctuation. A router model
 * declares the policy version it was trained against, and an evaluation run
 * records it, so "the model and the harness disagreed about the instruction" is a
 * visible fact rather than an unexplained score.
 *
 * 1 is the first settled wording. There was no version 0: before this the prompt
 * was undefined and every run wrote its own.
 */
export const ROUTER_POLICY_VERSION = 1;
