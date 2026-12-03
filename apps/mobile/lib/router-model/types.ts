// The production contract for LODNARB's router model — types only.
//
// NOTHING HERE IS WIRED TO ANYTHING. The Needle feasibility spike answered the
// process-lifecycle question on device (docs/experiments/needle-router-service-spike.md);
// this module is the next thing that has to exist before a router model can be
// shipped, updated or rolled back: a description of what a deployable router
// artifact IS, precise enough to be validated rather than assumed.
//
// Read docs/router-model-contract.md for the reasoning. The short version of
// the boundary this file encodes:
//
//   The router PROPOSES an intent, a tool and arguments.
//   LODNARB DECIDES — grounding, missing slots, normalization, compatibility,
//   execution authorization, and what state the router was even allowed to see.
//
// So none of the types below carry a confidence score, and none of them can.
// On device a fabricated 07:00 alarm time arrived at confidence 1.00. A number
// the model chose is not permission to act on what the model invented, and the
// way to keep that true over time is to give it nowhere to be passed.

/**
 * Where a deployable router build is in its life.
 *
 * `experimental` and `candidate` are BUILD states — they say what the producer
 * intended. `rejected` and `superseded` are terminal states applied after the
 * fact, and both mean "do not activate this", for different reasons worth
 * keeping apart: rejected failed its gates, superseded passed them and was
 * replaced.
 *
 * Only `stable` is offered by the app's normal update flow.
 */
export type RouterModelStatus =
  | "experimental"
  | "candidate"
  | "stable"
  | "rejected"
  | "superseded";

/** A parsed model version. See version.ts for the scheme and its ordering. */
export interface RouterModelVersion {
  major: number;
  minor: number;
  patch: number;
  /** Absent on a release. `rc` is a promotion candidate, `exp` is a throwaway. */
  prerelease: { tag: "rc" | "exp"; ordinal: number } | null;
  /** Exactly the string this was parsed from. */
  raw: string;
}

/** The deployable bytes. One file; a `.cact` is not a bundle. */
export interface RouterArtifactRef {
  /** Versioned filename — `vesta-router-1.2.0.cact`. Never a bare `needle3.cact`. */
  filename: string;
  /** Lowercase 64-hex. Required, always: an unverifiable artifact is not installable. */
  sha256: string;
  sizeBytes: number;
}

/**
 * The runtime the artifact was built for and needs.
 *
 * `engineVersion` is what produced it; `minEngineVersion` is what will run it.
 * They are different questions and a build can answer them differently — a
 * rebuild on a newer exporter that still runs on the older engine is the normal
 * case, and collapsing the two would force a needless app update.
 */
export interface RouterRuntimeRef {
  /** `needle` today. Recorded rather than assumed, because the lane may not stay singular. */
  engine: string;
  engineVersion: string;
  minEngineVersion: string;
  /** The toolchain that exported the `.cact`, for reproducing a build. */
  exporterVersion: string | null;
}

/** Shape facts, for display and capacity planning. Not compatibility inputs. */
export interface RouterModelShape {
  architecture: string;
  parameters: number;
  layers: number;
  hiddenSize: number | null;
  contextTokens: number;
  /** Free-form: quantizers describe themselves differently and we do not normalize. */
  quantization: string;
}

/** What this build came from, so a result can be reproduced or blamed. */
export interface RouterModelProvenance {
  /** Git revision of the training corpus in the router repo. */
  trainingDatasetRevision: string;
  /** Git revision of the eval corpus. Separate, because they move separately. */
  evalDatasetRevision: string;
  /** Git revision of the training configuration. */
  trainingConfigRevision: string;
  /** The model this was fine-tuned or rebuilt from. Null for a first build. */
  parentModelVersion: string | null;
  /** ISO-8601, UTC. */
  builtAt: string;
}

/**
 * What the app must be able to do before this artifact may be activated.
 *
 * Four independent axes, deliberately not one number:
 *   - the LODNARB app version, because a model may need tools an older app cannot dispatch;
 *   - the router protocol version, the IPC/envelope contract with `:router`;
 *   - the tool schema version, which names the tool surface the model was trained on;
 *   - the admission policy version, the deterministic refusals the model's own
 *     safety result was measured behind.
 *
 * A single "compatibility version" would force a bump in all four whenever any
 * one moved, and the spike already shows these change at different rates. The
 * fourth is the newest and the only one that is about what the host REFUSES
 * rather than about what it can run.
 */
export interface RouterCompatibility {
  minVestaVersion: string;
  /** Usually null. Set only when a later app is known to be incompatible. */
  maxVestaVersion: string | null;
  requiredRouterProtocolVersion: number;
  toolSchemaVersion: number;
  /**
   * The deterministic admission/execution contract this model was evaluated
   * behind. A FOURTH axis, for the reason the other three are separate.
   *
   * It is the one axis that is about SAFETY rather than about whether the
   * artifact will run at all: a model whose eval result rests on the host
   * refusing an ambiguous contact, re-deriving every temporal argument and
   * screening every required slot will load perfectly on a host that does none
   * of those, and be measurably more dangerous there with no symptom. See
   * `lib/guards/admission-policy.ts` for what each version covers and when it
   * must be incremented.
   *
   * Compared with `>=`, unlike `requiredRouterProtocolVersion`'s equality: a
   * STRICTER host satisfies everything a model was evaluated behind, so later is
   * always acceptable. The protocol is bidirectional and strictness has no
   * meaning there; this is one-directional and strictness is the whole point.
   *
   * Absent on a manifest issued before the field existed, where it reads as
   * `ROUTER_ADMISSION_POLICY_UNDECLARED` (0) — a claim about nothing, satisfied
   * by every host. That is the legacy allowance and it is bounded: a `stable`
   * manifest must declare a real version, enforced in manifest.ts.
   */
  minRouterAdmissionPolicyVersion?: number;
}

/**
 * The exact model INPUT this artifact was built and evaluated against.
 *
 * WHY BYTES AND NOT ONLY A VERSION NUMBER
 *
 * `compatibility.toolSchemaVersion` says which tool SURFACE a model was trained
 * on, as a semantic version — v2 means "LODNARB's twelve production tools". It
 * cannot say whether the descriptions are the same bytes. Reword one tool's
 * description, reorder the registry, change a parameter's `description` string:
 * the version does not move, every compatibility axis passes, and the model is
 * reading different input from the one it was measured on. Nothing in its output
 * announces that; it just gets quietly worse at choosing a tool.
 *
 * Four fields, because there are four things a router model reads and none of
 * them is covered by the others:
 *
 *   systemPromptSha256     the whole instruction the host hands the engine.
 *   toolSurfaceSha256      the canonical tool-surface bytes, as `initRouter`
 *                          receives them.
 *   routerPolicyVersion    `ROUTER_POLICY` — LODNARB's grounding contract, stated
 *                          to the model in advance. Versioned rather than hashed
 *                          because it is a block the prompt must CONTAIN, so its
 *                          digest is already inside `systemPromptSha256`; what
 *                          matters separately is which revision of the rules the
 *                          model was taught.
 *   contextTemplateVersion the per-turn `[Time context: ...]` block. Versioned
 *                          and not hashed because the HOST renders it, in Kotlin
 *                          — there are no bytes in TypeScript to digest, and a
 *                          digest of a second implementation would pass while
 *                          the host rendered something else.
 *
 * REQUIRED FOR MANIFEST v2, ABSENT FROM v1. v1 is legacy Needle and predates all
 * four; a v1 manifest carrying this block is refused rather than half-checked,
 * because partial enforcement of an identity contract is indistinguishable from
 * none.
 */
export interface RouterInferenceContract {
  /** SHA-256 of the exact system prompt bytes, 64 lowercase hex. */
  systemPromptSha256: string;
  /** SHA-256 of the exact canonical tool-surface bytes, 64 lowercase hex. */
  toolSurfaceSha256: string;
  /** `ROUTER_POLICY_VERSION`. Compared for EQUALITY. */
  routerPolicyVersion: number;
  /** `ROUTER_CONTEXT_TEMPLATE_VERSION`. Compared for EQUALITY. */
  contextTemplateVersion: number;
}

/**
 * The evaluation result that justifies a promotion.
 *
 * `evaluatedArtifactSha256` exists because of a specific way this goes wrong:
 * evaluating the LoRA/safetensors checkpoint, promoting on that result, and
 * shipping a `.cact` that was quantized afterwards and never measured. For a
 * `stable` manifest this digest MUST equal the artifact's own — enforced in
 * manifest.ts, not left to a reviewer.
 *
 * Every metric is optional. A metric the harness did not produce is absent, and
 * absent renders as "not measured". It is never 0 — on a false-positive-rate
 * row, 0 reads as perfect.
 */
export interface RouterEvaluationSummary {
  /** Git revision of the eval corpus this run used. */
  corpusRevision: string;
  /** Number of cases actually executed. */
  cases: number;
  /** Digest of the artifact the harness loaded. */
  evaluatedArtifactSha256: string;
  metrics: RouterEvalMetrics;
  /** ISO-8601, UTC. */
  evaluatedAt: string;
}

/**
 * Rates are fractions in [0,1]. Counts are counts.
 *
 * The safety-sensitive three are `falsePositiveActionRate`,
 * `missingSlotExecutionRate` and `staleContextMisuseCount`, and they are not
 * traded against accuracy: a false executable action costs the user something
 * real, an unnecessary escalation to chat costs a little latency.
 */
export interface RouterEvalMetrics {
  toolSelectionAccuracy?: number;
  argumentExactMatchAccuracy?: number;
  /** An executable action proposed for an utterance that asked for none. */
  falsePositiveActionRate?: number;
  /** An executable action proposed with a required slot the user never supplied. */
  missingSlotExecutionRate?: number;
  noToolClassificationAccuracy?: number;
  /** "20 minutes" → 1200. The spike's finding 1 is why this has its own row. */
  unitNormalizationAccuracy?: number;
  /** Output the grammar was supposed to make well-formed and did not. */
  malformedOutputCount?: number;
  /** A slot filled from an earlier turn the router was not given. Finding 4. */
  staleContextMisuseCount?: number;
  medianLatencyMs?: number;
  p95LatencyMs?: number;
  peakMemoryMb?: number;
}

/**
 * One deployable router build, fully described.
 *
 * `manifestVersion` is the version of THIS envelope, not of the model. It moves
 * when the fields below change shape, and an app that does not recognise it
 * refuses the manifest rather than reading the fields it happens to know.
 */
export interface RouterModelManifest {
  manifestVersion: number;
  modelVersion: string;
  status: RouterModelStatus;
  artifact: RouterArtifactRef;
  runtime: RouterRuntimeRef;
  shape: RouterModelShape;
  provenance: RouterModelProvenance;
  compatibility: RouterCompatibility;
  /**
   * Required for `manifestVersion: 2`, forbidden for v1.
   *
   * Not optional-by-convention: the version decides, so a reader never has to
   * guess whether an absence means "legacy" or "a v2 release that omitted it".
   */
  inferenceContract?: RouterInferenceContract;
  /** Absent on an experimental build that was never evaluated. Required for stable. */
  evaluation?: RouterEvaluationSummary;
  releaseNotes?: string;
}

/**
 * What can be established about the bytes on disk.
 *
 * Four states, because "verified" collapses three different things — the same
 * mistake lib/models/integrity.ts exists to avoid for chat models. An
 * `incomplete` artifact is a partial download, not a broken model; a
 * `quarantined` one hashed to something other than its manifest says and must
 * never be activated, deleted silently, or counted as a rollback target.
 */
export type RouterArtifactState = "incomplete" | "unverified" | "verified" | "quarantined";

/** Where an installed artifact came from. The baseline can never be deleted. */
export type RouterModelSource = "bundled" | "downloaded";

/** The role an installed model plays right now. */
export type RouterSlotName = "active" | "previous" | "candidate";

/**
 * A router model present on this device.
 *
 * `provenLoadable` is the one field that cannot be derived from the manifest:
 * it records that this artifact has actually loaded AND initialized inside
 * `:router` on THIS device at least once. It is what makes a model a legitimate
 * rollback target — "it verified" says the bytes are right, not that the engine
 * accepts them.
 */
export interface InstalledRouterModel {
  manifest: RouterModelManifest;
  source: RouterModelSource;
  /** Absolute path to the `.cact`. */
  filePath: string;
  artifactState: RouterArtifactState;
  provenLoadable: boolean;
  /** ISO-8601. Null when never activated. */
  lastActivatedAt: string | null;
  /** Why the last load attempt failed, kept so a refusal can say something. */
  lastLoadError: string | null;
}

/**
 * The whole of the on-device model inventory.
 *
 * One active, one previous known-good, and at most one downloaded candidate
 * awaiting activation. Deliberately not a list: a multi-version manager is a
 * different feature with its own UI, and the rollback guarantee only needs a
 * depth of one.
 */
export interface RouterModelSlots {
  active: InstalledRouterModel | null;
  previous: InstalledRouterModel | null;
  candidate: InstalledRouterModel | null;
}

/**
 * One entry in the update index — the small file "Check for update" fetches.
 *
 * It repeats the compatibility fields from the manifest ON PURPOSE, so the app
 * can filter without downloading a manifest per release. The repetition is a
 * hint, never an authority: the manifest that arrives with the artifact is
 * re-validated from scratch and wins every disagreement, because the index is
 * the file a stale CDN or a hostile mirror has the easiest time serving.
 */
export interface RouterReleaseEntry {
  modelVersion: string;
  status: RouterModelStatus;
  manifestUrl: string;
  artifactUrl: string;
  sha256: string;
  sizeBytes: number;
  publishedAt: string;
  minVestaVersion: string;
  maxVestaVersion: string | null;
  requiredRouterProtocolVersion: number;
  toolSchemaVersion: number;
  /**
   * The manifest's own field, copied. Absent reads as undeclared, exactly as there.
   *
   * Every field below is a COPY and therefore a hint. Whatever is downloaded is
   * re-validated against its own manifest, which wins any disagreement — see this
   * interface's own header. They exist so the app can decline an obviously
   * incompatible build without fetching a manifest per release, not so it can
   * accept one without fetching anything.
   */
  minRouterAdmissionPolicyVersion?: number;
  /**
   * The envelope version of the manifest at `manifestUrl`.
   *
   * Absent means "not stated", which is read as v1 — the only version that
   * existed before this field. A v2 release that omits it is offered, downloaded
   * and then refused by its own manifest: the right order of authority, but a
   * wasted transfer, so a release author states it.
   */
  manifestVersion?: number;
  /** `runtime.engine`, copied. Absent means "not stated" and is not filtered on. */
  engine?: string;
  /** `runtime.minEngineVersion`, copied. Only screened when `engine` is also stated. */
  minEngineVersion?: string;
  releaseNotes?: string;
}

export interface RouterUpdateIndex {
  indexVersion: number;
  generatedAt: string;
  releases: RouterReleaseEntry[];
}

/**
 * One routing engine a build can host.
 *
 * `version` is nullable and a null is NOT "probably current": a runtime that will
 * not say its version makes compatibility unanswerable, and `compat.ts` refuses
 * rather than assuming. See `engine-version-unknown`.
 */
export interface RouterEngineRef {
  name: string;
  version: string | null;
}

/**
 * What this build of LODNARB can actually host. Compared against a manifest.
 *
 * `engines` is a LIST, and it is the field that made a second routing backend
 * possible rather than a rewrite. A single engine here could express "this build
 * hosts Needle" and had no way to express "this build hosts Needle and
 * FunctionGemma, at these versions" — so every artifact for a second engine would
 * have been refused by a check that could not see it. The list is matched by name:
 * a manifest declares one engine, exactly one entry can claim it, and an engine no
 * entry claims is a refusal.
 *
 * It is deliberately not a map. A build that somehow reported the same engine
 * twice at different versions is a fault worth being able to see in the data,
 * rather than one silently resolved by whichever key was written last.
 */
export interface RouterHost {
  /** `expo.version` from app.json. */
  vestaVersion: string;
  /** The IPC/envelope contract this build's `:router` speaks. */
  routerProtocolVersion: number;
  /** Tool schema versions this build knows how to dispatch. */
  toolSchemaVersions: number[];
  /** Every engine linked into `:router` in this build, with its version. */
  engines: RouterEngineRef[];
  /** Manifest envelope versions this build can read. */
  supportedManifestVersions: number[];
  /**
   * The deterministic admission/execution contract this build enforces.
   *
   * `ROUTER_ADMISSION_POLICY_VERSION` from `lib/guards/admission-policy.ts`,
   * supplied by whoever assembles the host rather than imported here — this
   * module imports nothing, which is what lets the whole contract be validated
   * off-device in milliseconds. `lib/router-lifecycle/host.ts` is the one
   * assembler for this build.
   *
   * Named `routerAdmissionPolicyVersion` rather than `admissionPolicyVersion`
   * because this repository already has a `ROUTER_POLICY_VERSION` meaning
   * something else entirely (the grounding block inside the model's prompt).
   * Two fields called "policy version" one word apart is how a safety pin ends
   * up compared against a prompt revision.
   */
  routerAdmissionPolicyVersion: number;
  /**
   * The model input this build actually supplies, digested.
   *
   * Compared against a v2 manifest's `inferenceContract`. Each digest is
   * `string | null`, and **null is a refusal, not a pass**: a build that cannot
   * state what it feeds the engine cannot establish that an artifact was
   * measured on it.
   */
  inferenceIdentity: RouterInferenceIdentity;
}

/**
 * What this build feeds a router engine, as the four comparable values.
 *
 * Supplied rather than computed here, like every other host field — this module
 * imports nothing. `lib/router/inference-identity.ts` computes it from the
 * prompt and tool surface the device loader will actually send.
 *
 * The digests are nullable because a caller may legitimately not have a prompt
 * yet (no LODNARB router model exists for either engine, so `systemPrompt` has no
 * default). The versions are not: they are this build's own constants.
 */
export interface RouterInferenceIdentity {
  systemPromptSha256: string | null;
  toolSurfaceSha256: string | null;
  routerPolicyVersion: number;
  contextTemplateVersion: number;
}
