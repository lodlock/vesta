// The canonical router result, and the contract a router backend implements.
//
// WHY THIS EXISTS
//
// LODNARB's tool routing is not one runtime. Needle 3 is one candidate engine and
// FunctionGemma is another; they have different artifacts, different output
// shapes and different hosts, and neither has been measured against the other.
// So routing gets the same treatment the inference lanes already have in
// `lib/llm/backends/`: a registry of backends that are NOT interchangeable, a
// persisted user choice of which one is selected, and one normalized result the
// rest of LODNARB consumes.
//
// THE OWNERSHIP BOUNDARY, ENCODED
//
//     The router PROPOSES. LODNARB DECIDES.
//
// That is `docs/router-model-contract.md` §1, and it is the reason there are TWO
// result types below rather than one. A backend returns a `RouterProposal`: what
// the engine said, normalized, and nothing more. Only `routeRequest` turns a
// proposal into a `RouterDecision`, because the grounding screen, the
// missing-slot rule and normalization are LODNARB's and must be identical for
// every backend. A backend that could emit a decision could also emit an `act`,
// and then a second engine would arrive with a second copy of the guard.
//
// NO CONFIDENCE, ANYWHERE
//
// There is deliberately nowhere to pass a model confidence score, in either
// type. On device a fabricated 07:00 alarm time — for "Wake me up.", which
// contains no time — arrived at confidence 1.00 and was emitted. A number the
// model chose is not permission to act on what the model invented, and the way
// to keep that true across a second and a third backend is to give the score no
// parameter to arrive in. `lib/router-model/__tests__/not-wired.test.ts` asserts
// the same property for the contract module; `__tests__/isolation.test.ts`
// asserts it here.

/**
 * Which routing engine a request goes to.
 *
 * Deliberately NOT the engine's own name. `needle3` names the backend — a
 * runtime, an artifact format, an output shape and a host — while the engine
 * string a manifest declares (`needle`) is one field of that backend's
 * descriptor. Two backends could one day share an engine name at different major
 * versions, and an id that was the engine name could not tell them apart.
 */
export type RouterBackendId = "needle3" | "functiongemma";

import type { RouterHostControlIdentity } from "./host-control";
import type { RoutedTemporalVerdict } from "./temporal";

/** A tool call in LODNARB's own terms: a dispatcher tool name and its parameters. */
export interface RouterToolCall {
  /** A name from the tool surface in play — see `lib/tools/tool-registry.ts`. */
  tool: string;
  parameters: Record<string, unknown>;
}

/**
 * What a backend reports about the call it made, in the backend's own terms.
 *
 * Every timing is optional and every absence means "not reported", never zero.
 * Backends differ legitimately here, exactly as the inference lanes do: the
 * Needle host reports queue wait and native time because its service measures
 * them, and a backend hosted differently may report neither. A `0` on a queue
 * row would read as proof of no contention.
 */
export interface RouterTransport {
  /** The engine that actually produced the output, as the host named it. */
  engine: string | null;
  /** The host's status code, in its own vocabulary (`OK`, `ERR_…`). */
  code: string | null;
  /** Measured in LODNARB's process, so it is the only figure that includes IPC. */
  roundTripMs?: number;
  /** Time inside the engine call, when the host measures it. */
  nativeMs?: number;
  /** Time the request waited behind another, when the host measures it. */
  queuedMs?: number;
  /** True when the host says this request queued behind another. */
  serialized?: boolean;
  /**
   * The pid of the `:router` process that answered, as the host reported it. Read by
   * the session gate to refuse an answer from a process the prepared session does
   * not describe. Not a producer-record field.
   */
  routerPid?: number;
  /**
   * The host-control identity the host attached to this answer — the service
   * instance, initialization generation, verified artifact and service-observed
   * contract digests it was produced under. Read by the session gate's `settle`,
   * which refuses an answer whose identity is not the prepared session's. Absent
   * when the host sent none or sent one this build cannot read. Not a
   * producer-record field.
   */
  execution?: RouterHostControlIdentity;
}

/**
 * How a backend's attempt ended, before LODNARB has screened anything.
 *
 * `unavailable` and `error` are kept apart because they mean different things to
 * a user and to a developer: `unavailable` is "this build cannot run that
 * backend", which is a configuration answer, and `error` is "it ran and failed",
 * which is a fault.
 */
export type RouterProposalStatus = "proposed" | "no-call" | "unavailable" | "error";

/**
 * What a backend returns. A proposal, never a decision.
 *
 * `withheldCalls` is a call the ENGINE withheld behind its own gate. It is
 * recorded because a withheld call is evidence the model wanted to act, which an
 * empty list alone would hide — and it is never trusted, because on device the
 * same engine's gate withheld an invented duration and an invented room and then
 * emitted an invented alarm time.
 */
export interface RouterProposal {
  backend: RouterBackendId;
  status: RouterProposalStatus;
  calls: RouterToolCall[];
  withheldCalls: RouterToolCall[];
  /** Why there is no proposal, in one line. Null when there is one. */
  reason: string | null;
  transport: RouterTransport;
  /**
   * The engine's output as it produced it.
   *
   * Populated ONLY when the caller asked for it (`RouterRequest.includeRawOutput`),
   * so a normal path cannot accidentally carry model text into a user-facing
   * surface. A backend that cannot produce raw output leaves it absent.
   */
  raw?: string;
}

/**
 * The turn's frozen temporal context. Protocol 3's addition to the request.
 *
 * Both fields required, and the offset in `referenceTime` must be the one
 * `timeZone` was actually at that instant — see `temporal-context.ts` for why the
 * redundancy is the check rather than clutter, and `routeRequest` for the refusal.
 *
 * It is a SEPARATE field from `text` and must never be folded into it. `text` is
 * the haystack the grounding screen searches for evidence that a model-produced
 * value came from the user; a context block inside it would put a four-digit year
 * and two clock readings into that haystack, and an invented `2026` or `07` would
 * then look grounded.
 */
export interface RouterTemporalContext {
  /** Offset-aware ISO 8601 with seconds: `2026-09-25T13:42:07+02:00`. */
  referenceTime: string;
  /** An IANA zone name — `Europe/Rome`, not `CEST` and not `+02:00`. */
  timeZone: string;
}

/** What LODNARB asks a backend to route. */
export interface RouterRequest {
  /** The user's own words, unmodified. The grounding screen runs against these. */
  text: string;
  /**
   * The instant and zone this request is resolved against. Required.
   *
   * Required rather than optional because an optional reference clock is one a
   * caller can forget, and the failure mode of forgetting it is a host or an engine
   * reading its own — which is the whole thing protocol 3 exists to stop. A
   * caller that has no opinion still has a turn instant: `captureRouterTemporalContext`
   * takes it.
   */
  temporal: RouterTemporalContext;
  /**
   * Whether the engine's raw output should be carried back.
   *
   * Off by default and named as a debug affordance. Raw model output belongs in
   * the router developer screen and in a diagnostics report, not under a chat
   * bubble.
   */
  includeRawOutput?: boolean;
}

/** What a required argument's evidence check concluded. One per required slot. */
export interface RouterSlotVerdict {
  name: string;
  state: "grounded" | "ungrounded" | "missing";
  /** The text in the user's words that grounded it, when something did. */
  evidence: string | null;
}

/**
 * WHY a call was refused, as a value rather than a sentence.
 *
 * The kinds exist because they belong to DIFFERENT PEOPLE, and a caller has to be
 * able to tell them apart without reading English out of `reason`:
 *
 *   `missing-slot`   the user did not supply a required argument. Theirs to fix.
 *   `ungrounded`     the argument is present and the request contains nothing it
 *                    could have come from. The model invented it.
 *   `unknown-tool`   the router named a tool this build cannot dispatch. A
 *                    model/app mismatch — a fault, and not the user's problem.
 *   `not-an-action`  the router classified the turn as conversation (it proposed
 *                    `general_chat`). Not a refusal at all, in substance.
 *   `temporal`       the argument is present, grounded, and NOT the value LODNARB's
 *                    own scheduling rules resolve from the same words at the same
 *                    reference instant — or is one LODNARB cannot re-derive at all.
 *                    Grounding asks whether the user said something temporal;
 *                    this asks whether the router read it the way LODNARB does.
 *                    LODNARB owns scheduling semantics, so a disagreement is the
 *                    router's to fix, and a value LODNARB cannot check is not
 *                    thereby safe. See `temporal.ts`.
 *   `unsafe`         every argument is grounded, the times agree, and the call is
 *                    still not the action the request asked for: it targets one of
 *                    two people the user offered, another person's device, an
 *                    action the same sentence withdrew, or an action only
 *                    MENTIONED inside another one's content — or its message body
 *                    was assembled out of the command. Per-argument screens
 *                    cannot see any of those, because every value involved does
 *                    appear in the request. See `lib/guards/admission.ts`.
 *
 * String-matching a reason to recover this is how a guard acquires a dependency on
 * its own error prose, so the discriminator is on the verdict.
 */
export type RouterRefusalKind =
  | "missing-slot"
  | "ungrounded"
  | "unknown-tool"
  | "not-an-action"
  | "temporal"
  | "unsafe";

/** LODNARB's verdict on one proposed call. */
export interface RouterCallVerdict {
  /**
   * The call the ENGINE proposed, unmodified.
   *
   * It stays the model's own output even when the screen stripped something from
   * it, because this is the field a report quotes when it says what the router
   * said. What LODNARB would run is `admittedCall`.
   */
  call: RouterToolCall;
  admitted: boolean;
  /** Null when admitted. See RouterRefusalKind. */
  refusal: RouterRefusalKind | null;
  /** Why not, in one line. Null when admitted. */
  reason: string | null;
  requiredArguments: RouterSlotVerdict[];
  /**
   * Verdicts for the optional arguments the call CARRIED. Absent ones are not here.
   *
   * A separate list rather than more entries in `requiredArguments`, because a
   * `missing` state is a defect there and the normal case here. See
   * `grounding.ts`, "optional arguments".
   */
  optionalArguments: RouterSlotVerdict[];
  /**
   * Optional arguments removed from the dispatched call.
   *
   * A cosmetic argument the model invented — a label naming nothing in the request
   * — is dropped rather than refused, because the action underneath is still
   * exactly the one the user asked for. Recorded here so the strip is measurable:
   * `lib/router-eval` carries it onto the outcome, so a model that decorates its
   * calls is counted doing it even though the device is unharmed by it.
   */
  strippedArguments: string[];
  /**
   * The call as LODNARB would DISPATCH it, or null when nothing is dispatched.
   *
   * Equal to `call` when nothing was stripped. `decide()` acts on this one.
   */
  admittedCall: RouterToolCall | null;
}

/**
 * What LODNARB decided.
 *
 * `act` is the ONLY outcome a dispatcher may act on, and it carries exactly one
 * call. `ask` is a refusal that has something to say to the user — a required
 * slot the user never gave — and it is distinguished from `chat` because the two
 * lead to different next turns: `ask` keeps a surface open, `chat` hands the
 * message to the conversational model. Conflating a question with a finished
 * answer has cost LODNARB real bugs twice in the deterministic layer
 * (`DeterministicResult.resume`), so it is a separate outcome here rather than an
 * empty call list with a note attached.
 */
export type RouterOutcome = "act" | "ask" | "chat" | "unavailable" | "error";

/**
 * Diagnostics for one routing decision.
 *
 * The point of this object is that a diagnostics screen or a bug report can say
 * WHICH backend handled a request and what it cost, for any backend, without
 * knowing anything about that backend's runtime.
 */
export interface RouterDecisionDiagnostics {
  backend: RouterBackendId;
  /** The label a human reads: "Needle 3", "FunctionGemma". */
  backendLabel: string;
  /** The engine the host said produced the output, when it said. */
  engine: string | null;
  transport: RouterTransport;
  /** Every call the engine proposed, with LODNARB's verdict on each. */
  verdicts: RouterCallVerdict[];
  /** Calls the engine itself withheld. Recorded, never trusted. */
  withheldCalls: RouterToolCall[];
  /**
   * What LODNARB's own scheduling rules made of the admitted call's temporal
   * arguments, when it had one to screen.
   *
   * Null when no call reached the temporal screen. Present — including when it
   * AGREED — because "the router and LODNARB resolved this identically" is the fact a
   * diagnostics row and an eval report most need from a routed scheduling turn, and
   * an absent field would make an agreement indistinguishable from a screen that
   * never ran.
   */
  temporal: RoutedTemporalVerdict | null;
  /** Raw engine output, only when the request asked for it. */
  raw?: string;
}

export interface RouterDecision {
  backend: RouterBackendId;
  outcome: RouterOutcome;
  /** Set only when `outcome === "act"`. */
  call: RouterToolCall | null;
  /** What to say, for `ask`, `unavailable` and `error`. Null otherwise. */
  reason: string | null;
  diagnostics: RouterDecisionDiagnostics;
  /**
   * Set when `backend` is only the id `decide` needs to build a decision, not a backend
   * anything selected or ran — a stored choice this build does not carry, or no host and no
   * caller-named backend. A record of the decision must not name `backend` as the selection.
   */
  backendPlaceholder?: true;
}

export interface RouterBackendAvailability {
  available: boolean;
  /** One line a developer or a Settings row can show. Null when available. */
  reason: string | null;
}

/**
 * The static facts about a backend, kept in one table so nothing drifts.
 *
 * `engine` and `artifactExtension` are what tie a backend to the artifact
 * contract in `lib/router-model/`: a manifest declares `runtime.engine`, and that
 * string selects the backend that can host it. The extension is a FORMAT derived
 * from the engine — it is not a filename, and no model filename appears anywhere
 * in this app.
 */
export interface RouterBackendDescriptor {
  id: RouterBackendId;
  /** The Settings control's label. */
  label: string;
  /**
   * One neutral line under the label.
   *
   * Neutral is a requirement, not a style note: the two backends have never been
   * benchmarked against each other, so no description may say or imply that one
   * is better, recommended, or default-because-good.
   */
  description: string;
  /** The `runtime.engine` string a manifest must declare to target this backend. */
  engine: string;
  /** The deployable artifact's extension for that engine, including the dot. */
  artifactExtension: string;
  /**
   * The runtime version THIS BUILD links for that engine, or null when it cannot
   * say.
   *
   * A build fact, not a measurement: it says *this APK was compiled against X*,
   * never *the runtime that just answered reported X*. It exists because
   * `RouterStatus` reports `hostedEngines` as names only — nothing on the wire
   * carries a version — so `compat.ts`'s `minEngineVersion` comparison was
   * correct and unreachable, refusing every artifact for a reason about LODNARB's
   * transport rather than about the artifact.
   *
   * **Null is the truthful answer for a vendored drop with no version string**,
   * and its consequence is deliberate: until the host reports one, an artifact
   * for that engine refuses with `engine-version-unknown`. That is the
   * fail-closed direction this axis already chose, now reachable instead of
   * theoretical. Inventing a version to get past it would be exactly the
   * "probably current" assumption `compat.ts` exists to refuse.
   *
   * The suffix is part of the version and is never stripped —
   * `compareRuntimeVersions` orders `0.9.0-beta` below `0.9.0`.
   */
  runtimeVersion: string | null;
  /**
   * Which manifest envelope versions may declare this engine.
   *
   * Manifest v1 is legacy and Needle-only: it predates both the admission-policy
   * floor and the inference contract, so a v1 document for any other engine was
   * never issued and cannot have been evaluated behind either. Expressing that
   * here rather than as an engine name in the validator is what keeps engine
   * knowledge in this one table — `__tests__/isolation.test.ts` enforces it.
   */
  manifestVersions: readonly number[];
  /**
   * Whether choosing this backend is an opt-in to a lane the build does not ship
   * behind.
   *
   * NOT a quality judgement, and it must never be read as one — the two backends
   * have never been benchmarked against each other and `description` says so. It
   * is a DEPLOYMENT fact: `needle3` is the lane a build routes through unless the
   * user says otherwise, and anything else is something a user had to select
   * deliberately and should be told is experimental wherever it is offered or
   * reported.
   *
   * It exists as a field rather than as wording inside `description` because a
   * UI has to be able to render a badge, a developer screen has to be able to
   * filter, and a diagnostics report has to be able to say it — none of which can
   * be done by matching English out of a sentence.
   */
  experimental: boolean;
  /**
   * The canonical system prompt this build sends an engine, or null when it
   * carries none.
   *
   * MODEL INPUT, and therefore a build fact rather than a caller's choice — the
   * same reasoning the tool surface already settled
   * (`lib/router-lifecycle/tool-surface.ts`). A deployable router model is
   * trained and evaluated against one instruction as exact bytes, a v2 manifest
   * declares the digest of those bytes as
   * `inferenceContract.systemPromptSha256`, and `compat.ts` refuses an artifact
   * built against anything else. So the bytes belong somewhere one edit changes
   * both what `initRouter` receives and what the host digests, and this table —
   * which already holds every other per-engine fact — is that place.
   *
   * It is PER ENGINE because the instruction belongs to the model's contract and
   * the two engines will not share a model. Needle's deployable prompt is not
   * FunctionGemma's, and the spike's `SPIKE_SYSTEM_PROMPT` is neither: it is a
   * one-line stand-in over four toy tools that does not contain `ROUTER_POLICY`.
   *
   * **Null is the current and truthful answer for both engines**, because no
   * LODNARB router model has shipped for either. Its consequence is deliberate and
   * is the fail-closed direction: a null prompt means a null
   * `systemPromptSha256`, which `compat.ts` refuses as
   * `inference-contract-unverifiable`, and `deviceRouterEngineLoader.init`
   * refuses before calling the engine at all. Writing a plausible-looking prompt
   * here to get past that would make every v2 artifact's byte-identity check
   * pass against bytes no model was measured on, which is the one failure this
   * axis exists to catch.
   *
   * Filling it in is a release step with a precondition: the bytes must be the
   * exact instruction the model was trained and evaluated against, copied from
   * that model's own provenance in `vesta-router` — never reconstructed from
   * documentation, and never paraphrased. They must be trim-normalized
   * (`canonicalRouterSystemPrompt`) and must contain `ROUTER_POLICY` verbatim,
   * both of which `__tests__/registry.test.ts` asserts for whatever is here.
   */
  systemPrompt: string | null;
}

/**
 * One routing backend.
 *
 * Three members, and the split between the last two matters. The descriptor says
 * this build KNOWS the backend exists, so it is offerable in Settings. `probe`
 * says whether it can actually run right now, which is a question only the host
 * can answer and which changes with the build flags, the service binding and
 * which engines the `:router` process reports hosting.
 *
 * Selecting an unavailable backend is therefore a legitimate state that reports
 * itself — not an error, and never a silent redirection to another backend.
 * There is no fallback between routing backends, for the same reason there is no
 * silent CPU fallback from a failed NPU load: a result labelled with a backend
 * that did not produce it is worse than a refusal.
 */
export interface RouterBackend {
  readonly descriptor: RouterBackendDescriptor;
  /** Whether this backend can run in this build, right now, and why not. */
  probe(): Promise<RouterBackendAvailability>;
  /** Route one request. Never throws; a failure is a proposal with a status. */
  propose(request: RouterRequest): Promise<RouterProposal>;
}
