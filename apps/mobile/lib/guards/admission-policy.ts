// The version of the deterministic protections a router model is evaluated behind.
//
// WHAT THIS NUMBER IS
//
// A router model is never measured on its own. It is measured through LODNARB's
// host: the grounding screens reject arguments the request contains nothing to
// have come from, `lib/router/temporal.ts` re-derives every temporal argument
// and refuses a disagreement, `lib/guards/admission.ts` refuses a call that is
// grounded and still not the action the request asked for, and
// `lib/orchestrator/contact-target.ts` withholds a confirmation card for a
// target that names more than one person. An eval result — "this model proposed
// no false executable action on the corpus" — is a statement about the MODEL AND
// THAT HOST TOGETHER. Run the same weights behind a host that refuses less and
// the number does not transfer.
//
// So this is the host's half of that pair, named and numbered, so a manifest can
// say which half it was measured against and `lib/router-model/compat.ts` can
// refuse a model whose evaluated assumptions this build does not meet.
//
// WHY IT IS NOT A GIT SHA
//
// A SHA answers "which commit", and that is the wrong question in both
// directions. It is not ORDERED — a host cannot ask "am I at least as strict as
// the model was evaluated behind", which is the only comparison that matters —
// and it is far too SPECIFIC: every commit that touches a comment in this
// directory would mint a new identity and invalidate every manifest in the
// field. `lib/build/provenance.ts` already records the commit, for the different
// question of which APK this is.
//
// WHY IT STARTS AT 1
//
// 1 is the first contract there has ever been. There is no 0 in the field: no
// published manifest declares a requirement at all, because the field this
// pairs with (`compatibility.minRouterAdmissionPolicyVersion`) is introduced in
// the same change as this constant. Starting at 1 also leaves 0 meaning exactly
// one thing in `compat.ts` — "declares no requirement" — rather than
// overloading it as both a legacy default and a real, satisfiable version.
//
// A single integer, not a semver triple: the only operation ever performed on it
// is `>=`, and a minor/patch distinction would invite the judgement call this
// number exists to remove.
//
// WHAT VERSION 1 COVERS
//
// The admission and execution semantics of this repository as of the commit
// titled "Resolve a contact target before offering a confirmation card". Named
// by the four surfaces a router's safety result actually rests on:
//
//   1. REQUIRED-ARGUMENT GROUNDING  `lib/router/grounding.ts`. Every required
//      argument of a proposed call is screened against the user's own words, and
//      the turn's temporal context is context rather than evidence — it is a
//      separate field and never folded into the haystack.
//   2. OPTIONAL-ARGUMENT POLICY     the same module, per argument: an invented
//      value that changes what happens refuses; an invented cosmetic one is
//      stripped and recorded.
//   3. TEMPORAL RE-DERIVATION       `lib/router/temporal.ts`, using
//      `lib/scheduling/parse.ts` — the same code the deterministic path uses. A
//      disagreement, a two-way ambiguity or a value LODNARB cannot read REFUSES.
//      It never substitutes its own value.
//   4. ACTION ADMISSION             `lib/guards/admission.ts`'s five rules
//      (`ambiguous-contact`, `other-device`, `superseded`, `content-mention`,
//      `fabricated-body`), refusal-only and engine-blind, enforced at the parser
//      fast path, `decide()`, the model route before the confirm gate, and the
//      dispatcher — plus `lib/orchestrator/contact-target.ts`, which resolves a
//      contact target before a confirmation card is built so an unresolvable
//      target is never offered for approval.
//
// WHAT VERSION 2 CHANGES (2026-12-06, G23, owner decision D-A4)
//
// Grounding's temporal evidence (`lib/scheduling/grounding.ts`) and the parser it agrees
// with (`scanClock`, used by the temporal screen) now read compact dictated clocks ("701
// p.m.", "1230 a.m.", "at 1901") and minutes spoken with "oh" ("seven oh one"). A value that
// was refused as unreadable can now be admitted, so evidence WIDENED and this number moved.
// Nothing else changed: every refusal of version 1 still refuses, a contradictory reading
// ("19 pm", "19:01 pm") is still refused, and a time-shaped value the parser cannot read is
// now an explicit `unreadable-time` question rather than a silent missing time. A manifest
// that declares 1 is still satisfied (the comparison is `>=`).
//
// WHAT DID NOT MOVE IT (2026-12-07, G23 #119, owner decision E-1)
//
// Intent admission. The parser now reads a family only from an utterance phrased as a request
// (`asksForScheduling`), and the router lane refuses — escalates, never dispatches — a
// scheduling proposal on an utterance that does not ask for one. Both are NEW refusals. The
// answer reader also accepts a correction-shaped reply ("actually, make it 8 PM"); that widens
// what completes the parser's OWN pending question on the deterministic path, which runs
// before the router lane and grants a router nothing: no routed call that version 2 refused
// is admitted by this change. A stricter host satisfies every manifest that declares 2.
//
// Polite requests (2026-12-07, G23 #120). The parser now answers "can you set an alarm for 7?"
// itself, before the router lane runs, and the lane's `asksForScheduling` reads a polite opener
// as a request only with an action verb and without a capability, hypothetical or reported-speech
// shape — which it used to admit. Routed calls gain refusals and lose none. Still 2.
//
// WHEN TO INCREMENT IT
//
// Whenever admission or execution semantics change in a way that could
// invalidate a router model's evaluated safety assumptions. Concretely:
//
//   - a refusal is REMOVED or NARROWED, so a call this host used to refuse now
//     runs. This is the case that matters most and the easiest to miss, because
//     the change looks like a bug fix: narrowing `content-mention` so a calendar
//     event whose subject mentions a call stops being refused is exactly such a
//     change.
//   - a guard moves LATER in the pipeline, so something is offered for
//     confirmation or executed that previously was not.
//   - grounding's notion of evidence widens — a value that had no support in the
//     user's words starts counting as supported.
//   - the temporal screen stops refusing a disagreement, or starts substituting
//     a value instead of refusing.
//   - the tool surface gains a tool whose arguments no screen above covers.
//
// And deliberately NOT for:
//
//   - a NEW refusal, or an existing one widening. A stricter host still satisfies
//     everything a model was evaluated behind; the comparison is `>=`, so
//     strictness is always compatible. (Bumping anyway is harmless but costs
//     every field manifest a re-issue, so it is not free either.)
//   - prose, comments, diagnostics, log lines, refusal MESSAGES, or the
//     structural `reason` strings. A message a user reads is not a semantic.
//   - a refactor that moves a rule between files without changing which calls
//     it refuses.
//   - the IPC/envelope contract — that is `ROUTER_PROTOCOL_VERSION`.
//   - the tool surface's own shape — that is `toolSchemaVersion`.
//   - which APK this is — that is `lib/build/provenance.ts`.
//
// The three version axes stay separate for the reason `RouterCompatibility`
// already gives: they move at different rates, and one combined number would
// force a bump in all of them whenever any one moved.
//
// WHERE IT IS CONSUMED
//
// Nowhere in this directory. `lib/guards/` is pure, engine-blind and
// refusal-only, and this constant is a fact ABOUT it rather than a rule within
// it — it is read by `lib/router-lifecycle/host.ts` when it assembles this
// build's `RouterHost`, and compared in `lib/router-model/compat.ts`, which
// imports nothing and is handed the value. Nothing on a chat turn reads it.

/**
 * The deterministic admission/execution contract this build enforces.
 *
 * Compared with `>=` against a manifest's
 * `compatibility.minRouterAdmissionPolicyVersion`. A model that needs more than
 * this build provides is refused, never loaded and never silently replaced by
 * another backend's model.
 */
export const ROUTER_ADMISSION_POLICY_VERSION = 2;

/**
 * What a manifest that declares no requirement is read as.
 *
 * Zero, so "declares nothing" is ordered below every real version and satisfied
 * by every host — which is the status quo for every manifest issued before the
 * field existed. It is not a version any host reports, and
 * `ROUTER_ADMISSION_POLICY_VERSION` deliberately starts at 1 so the two can
 * never be confused.
 */
export const ROUTER_ADMISSION_POLICY_UNDECLARED = 0;
