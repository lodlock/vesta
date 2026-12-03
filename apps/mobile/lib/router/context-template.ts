// The per-turn temporal block's template, versioned.
//
// WHY A VERSION AND NOT A DIGEST
//
// The other three parts of the inference contract are things LODNARB composes in
// TypeScript, so each can be hashed: the system prompt is a string the caller
// hands `deviceRouterEngineLoader`, the tool surface is `toolSchemaV2Json()`'s
// output, and the policy block is `ROUTER_POLICY`. The temporal block is not.
// Protocol 3 puts its rendering in the HOST — `RouterTemporalContext.render` in
// Kotlin — on purpose, so that one renderer serves every engine and Needle and
// FunctionGemma are handed identical bytes
// (`docs/router-temporal-rules.md` §7). `lib/router/temporal-context.ts`
// therefore validates and captures the context and deliberately renders nothing.
//
// So from TypeScript there are no bytes to digest, and a digest computed here
// would be a digest of a second implementation of the template — which is worse
// than no check at all, because it would pass while the host rendered something
// else. What LODNARB can state is the CONTRACT VERSION the host and the model must
// agree on, and that is what a manifest declares.
//
// WHY IT IS A SEPARATE AXIS FROM THE PROTOCOL VERSION
//
// `ROUTER_PROTOCOL_VERSION` covers the shape of the CALL: that `complete` takes
// `referenceTime` and `timeZone`, and that a malformed context is refused before
// anything runs. This covers the shape of the TEXT the model then reads. The two
// can move independently: reordering the block's fields, switching `Tomorrow` to
// arithmetic, or localizing a weekday name changes every training example's
// input bytes without touching the wire format at all. A model trained against
// template v1 and served template v2 is being asked a different question, with
// nothing in the envelope to say so.
//
// WHAT VERSION 1 IS
//
// Exactly the block in `docs/router-temporal-rules.md` §7, rendered by the host
// into the per-turn input and never into the system prompt:
//
//     [Time context: <Weekday> <YYYY-MM-DD> <HH:MM:SS><offset> <IANA zone>. Today: <YYYY-MM-DD>. Tomorrow: <YYYY-MM-DD>]
//     <the user's words, verbatim, on the next line>
//
// With four properties the training data has to match, each of which is part of
// the version rather than an implementation detail:
//
//   1. English weekday names from a fixed table — no locale-sensitive
//      formatter, so the bytes do not move with the device's language.
//   2. `Tomorrow` is spelled out rather than left as arithmetic.
//   3. The offset is `java.time.ZoneOffset`'s canonical form: `Z` for UTC,
//      `±HH:MM` otherwise.
//   4. The user's words are the second line, verbatim, with nothing
//      interpolated into them.
//
// INCREMENT IT when any of those four changes, when a field is added, removed or
// reordered, or when the literal framing (`[Time context: `, `. Today: `,
// `. Tomorrow: `, `]`) changes. Do NOT increment it for the VALUES — a different
// zone, a different date or a different offset are what the block is for.

/**
 * The temporal-block template contract this build's host renders.
 *
 * Compared for equality against a manifest's
 * `inferenceContract.contextTemplateVersion`. Equality, not `>=`: a model reads
 * these bytes, and a newer template is not a superset of an older one — it is
 * different input.
 */
export const ROUTER_CONTEXT_TEMPLATE_VERSION = 1;

/**
 * The template's shape, as a string, for documentation and for diagnostics.
 *
 * It is NOT a renderer and must not become one — see the header. Nothing on the
 * production path formats a temporal block in TypeScript, and a test asserts
 * this module exports no function that could.
 */
export const ROUTER_CONTEXT_TEMPLATE_SHAPE =
  "[Time context: <Weekday> <YYYY-MM-DD> <HH:MM:SS><offset> <IANA zone>. " +
  "Today: <YYYY-MM-DD>. Tomorrow: <YYYY-MM-DD>]";
