// Parsing and validating a router model manifest.
//
// Every problem is COLLECTED, not thrown on the first one. Two readers need
// this and they need it for opposite reasons: CI wants the whole list so a
// release author fixes a manifest in one pass, and the app wants a specific
// sentence to show instead of "invalid manifest". A parser that stops at the
// first fault serves neither.
//
// The direction of every judgement is refusal. An absent field is not a
// default, an unrecognised manifestVersion is not "read what you know", and a
// digest that is not 64 lowercase hex characters is not "probably fine after
// trimming". The cost of a wrong refusal is that the user keeps the router they
// already had; the cost of a wrong acceptance is an unverified artifact loaded
// into a resident process.

import type {
  RouterEvalMetrics,
  RouterEvaluationSummary,
  RouterModelManifest,
  RouterModelStatus,
} from "./types";
import { parseAppVersion, parseModelVersion, statusMatchesVersion } from "./version";
import { routerArtifactExtension } from "../router/registry";

/** Manifest envelope versions this build of Vesta can read. */
export const SUPPORTED_MANIFEST_VERSIONS = [1];

const STATUSES: RouterModelStatus[] = [
  "experimental",
  "candidate",
  "stable",
  "rejected",
  "superseded",
];

/** One thing wrong with a manifest. `field` is a dotted path into the document. */
export interface ManifestProblem {
  field: string;
  reason: string;
}

export type ManifestParseResult =
  | { ok: true; manifest: RouterModelManifest }
  | { ok: false; problems: ManifestProblem[] };

const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collects problems as it walks, so one call reports everything wrong at once. */
class Validator {
  readonly problems: ManifestProblem[] = [];

  fail(field: string, reason: string): void {
    this.problems.push({ field, reason });
  }

  object(value: unknown, field: string): Record<string, unknown> | null {
    if (!isRecord(value)) {
      this.fail(field, value === undefined ? "required" : "must be an object");
      return null;
    }
    return value;
  }

  string(source: Record<string, unknown> | null, key: string, field: string): string | null {
    const value = source?.[key];
    if (typeof value !== "string" || value.trim() === "") {
      this.fail(field, value === undefined ? "required" : "must be a non-empty string");
      return null;
    }
    return value;
  }

  /** A string that may be explicitly null — but not merely absent. */
  nullableString(
    source: Record<string, unknown> | null,
    key: string,
    field: string,
  ): string | null | undefined {
    const value = source?.[key];
    if (value === null) return null;
    if (typeof value === "string" && value.trim() !== "") return value;
    this.fail(field, value === undefined ? "required (use null when not applicable)" : "must be a string or null");
    return undefined;
  }

  integer(
    source: Record<string, unknown> | null,
    key: string,
    field: string,
    opts: { min?: number } = {},
  ): number | null {
    const value = source?.[key];
    if (typeof value !== "number" || !Number.isInteger(value)) {
      this.fail(field, value === undefined ? "required" : "must be an integer");
      return null;
    }
    if (opts.min !== undefined && value < opts.min) {
      this.fail(field, `must be at least ${opts.min}`);
      return null;
    }
    return value;
  }

  nullableInteger(
    source: Record<string, unknown> | null,
    key: string,
    field: string,
  ): number | null | undefined {
    const value = source?.[key];
    if (value === null) return null;
    if (typeof value === "number" && Number.isInteger(value)) return value;
    this.fail(field, value === undefined ? "required (use null when not applicable)" : "must be an integer or null");
    return undefined;
  }

  sha256(source: Record<string, unknown> | null, key: string, field: string): string | null {
    const value = source?.[key];
    if (typeof value !== "string") {
      this.fail(field, value === undefined ? "required" : "must be a string");
      return null;
    }
    if (!SHA256_RE.test(value)) {
      // Deliberately not normalized. An uppercase or whitespace-padded digest is
      // a producer bug worth surfacing once, not something to quietly repair on
      // every device that reads the file.
      this.fail(field, "must be 64 lowercase hexadecimal characters");
      return null;
    }
    return value;
  }

  timestamp(source: Record<string, unknown> | null, key: string, field: string): string | null {
    const value = this.string(source, key, field);
    if (value === null) return null;
    if (!ISO_RE.test(value) || Number.isNaN(Date.parse(value))) {
      this.fail(field, "must be an ISO-8601 timestamp");
      return null;
    }
    return value;
  }

  appVersion(
    source: Record<string, unknown> | null,
    key: string,
    field: string,
  ): string | null {
    const value = this.string(source, key, field);
    if (value === null) return null;
    if (!parseAppVersion(value)) {
      this.fail(field, "must be a MAJOR.MINOR.PATCH app version");
      return null;
    }
    return value;
  }
}

/** Rates live in [0,1]; counts are non-negative integers. Absent stays absent. */
function readMetrics(v: Validator, raw: unknown): RouterEvalMetrics {
  const source = v.object(raw, "evaluation.metrics");
  const metrics: RouterEvalMetrics = {};
  if (!source) return metrics;

  const rates = [
    "toolSelectionAccuracy",
    "argumentExactMatchAccuracy",
    "falsePositiveActionRate",
    "missingSlotExecutionRate",
    "noToolClassificationAccuracy",
    "unitNormalizationAccuracy",
  ] as const;
  for (const key of rates) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      v.fail(`evaluation.metrics.${key}`, "must be a number in [0,1]");
      continue;
    }
    metrics[key] = value;
  }

  const counts = ["malformedOutputCount", "staleContextMisuseCount"] as const;
  for (const key of counts) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      v.fail(`evaluation.metrics.${key}`, "must be a non-negative integer");
      continue;
    }
    metrics[key] = value;
  }

  const measurements = ["medianLatencyMs", "p95LatencyMs", "peakMemoryMb"] as const;
  for (const key of measurements) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      v.fail(`evaluation.metrics.${key}`, "must be a non-negative number");
      continue;
    }
    metrics[key] = value;
  }

  return metrics;
}

function readEvaluation(v: Validator, raw: unknown): RouterEvaluationSummary | undefined {
  if (raw === undefined) return undefined;
  const source = v.object(raw, "evaluation");
  if (!source) return undefined;

  const corpusRevision = v.string(source, "corpusRevision", "evaluation.corpusRevision");
  const cases = v.integer(source, "cases", "evaluation.cases", { min: 1 });
  const digest = v.sha256(source, "evaluatedArtifactSha256", "evaluation.evaluatedArtifactSha256");
  const evaluatedAt = v.timestamp(source, "evaluatedAt", "evaluation.evaluatedAt");
  const metrics = readMetrics(v, source.metrics);

  if (corpusRevision === null || cases === null || digest === null || evaluatedAt === null) {
    return undefined;
  }
  return { corpusRevision, cases, evaluatedArtifactSha256: digest, metrics, evaluatedAt };
}

/**
 * Parses a manifest from a JSON string.
 *
 * Text rather than a parsed object because that is what arrives — off disk, out
 * of the APK's assets, or out of a download — and "it was not JSON" is a
 * distinct failure worth reporting as one.
 */
export function parseRouterManifest(text: string): ManifestParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return {
      ok: false,
      problems: [{ field: "", reason: `not valid JSON: ${(e as Error).message}` }],
    };
  }
  return validateRouterManifest(raw);
}

/**
 * Validates an already-parsed document.
 *
 * The manifestVersion gate comes first and returns alone. Reading the rest of a
 * document whose shape this build does not know would produce a list of
 * complaints about fields that may be perfectly correct under a schema we have
 * not seen — noise that reads as a broken release rather than an old app.
 */
export function validateRouterManifest(raw: unknown): ManifestParseResult {
  const v = new Validator();

  const root = v.object(raw, "");
  if (!root) return { ok: false, problems: v.problems };

  const manifestVersion = v.integer(root, "manifestVersion", "manifestVersion", { min: 1 });
  if (manifestVersion === null) return { ok: false, problems: v.problems };
  if (!SUPPORTED_MANIFEST_VERSIONS.includes(manifestVersion)) {
    return {
      ok: false,
      problems: [
        {
          field: "manifestVersion",
          reason: `unsupported manifest version ${manifestVersion}; this build reads ${SUPPORTED_MANIFEST_VERSIONS.join(", ")}`,
        },
      ],
    };
  }

  const modelVersion = v.string(root, "modelVersion", "modelVersion");
  const parsedVersion = modelVersion === null ? null : parseModelVersion(modelVersion);
  if (modelVersion !== null && !parsedVersion) {
    v.fail("modelVersion", "must be MAJOR.MINOR.PATCH with an optional -rc.N or -exp.N suffix");
  }

  const statusRaw = root.status;
  let status: RouterModelStatus | null = null;
  if (typeof statusRaw !== "string" || !STATUSES.includes(statusRaw as RouterModelStatus)) {
    v.fail("status", `must be one of ${STATUSES.join(", ")}`);
  } else {
    status = statusRaw as RouterModelStatus;
  }

  if (status && parsedVersion && !statusMatchesVersion(status, parsedVersion)) {
    // The scheme's whole value is that the version string answers "stable or
    // not" on its own. A stable manifest on an -rc version, or a candidate on a
    // plain release, would make it answer wrongly.
    v.fail("status", `status "${status}" disagrees with version "${parsedVersion.raw}"`);
  }

  // ── artifact ──
  const artifactRaw = v.object(root.artifact, "artifact");
  const filename = v.string(artifactRaw, "filename", "artifact.filename");
  const sha256 = v.sha256(artifactRaw, "sha256", "artifact.sha256");
  const sizeBytes = v.integer(artifactRaw, "sizeBytes", "artifact.sizeBytes", { min: 1 });
  // ── runtime ──
  const runtimeRaw = v.object(root.runtime, "runtime");
  const engine = v.string(runtimeRaw, "engine", "runtime.engine");

  // The extension is checked against the DECLARED ENGINE rather than against one
  // hard-coded format, because a deployable artifact's format is a fact about its
  // runtime. An engine no backend claims is not failed here: that is a
  // compatibility question, `compat.ts` answers it with `engine-mismatch`, and
  // duplicating it would produce two complaints about one problem.
  const expectedExtension = engine === null ? null : routerArtifactExtension(engine);
  if (filename !== null && expectedExtension !== null && !filename.endsWith(expectedExtension)) {
    v.fail("artifact.filename", `must be a ${expectedExtension} file for engine "${engine}"`);
  }
  const engineVersion = v.string(runtimeRaw, "engineVersion", "runtime.engineVersion");
  const minEngineVersion = v.string(runtimeRaw, "minEngineVersion", "runtime.minEngineVersion");
  const exporterVersion = v.nullableString(runtimeRaw, "exporterVersion", "runtime.exporterVersion");

  // ── shape ──
  const shapeRaw = v.object(root.shape, "shape");
  const architecture = v.string(shapeRaw, "architecture", "shape.architecture");
  const parameters = v.integer(shapeRaw, "parameters", "shape.parameters", { min: 1 });
  const layers = v.integer(shapeRaw, "layers", "shape.layers", { min: 1 });
  const hiddenSize = v.nullableInteger(shapeRaw, "hiddenSize", "shape.hiddenSize");
  const contextTokens = v.integer(shapeRaw, "contextTokens", "shape.contextTokens", { min: 1 });
  const quantization = v.string(shapeRaw, "quantization", "shape.quantization");

  // ── provenance ──
  const provRaw = v.object(root.provenance, "provenance");
  const trainingDatasetRevision = v.string(
    provRaw,
    "trainingDatasetRevision",
    "provenance.trainingDatasetRevision",
  );
  const evalDatasetRevision = v.string(provRaw, "evalDatasetRevision", "provenance.evalDatasetRevision");
  const trainingConfigRevision = v.string(
    provRaw,
    "trainingConfigRevision",
    "provenance.trainingConfigRevision",
  );
  const parentModelVersion = v.nullableString(provRaw, "parentModelVersion", "provenance.parentModelVersion");
  if (typeof parentModelVersion === "string" && !parseModelVersion(parentModelVersion)) {
    v.fail("provenance.parentModelVersion", "must be a router model version or null");
  }
  const builtAt = v.timestamp(provRaw, "builtAt", "provenance.builtAt");

  // ── compatibility ──
  const compatRaw = v.object(root.compatibility, "compatibility");
  const minVestaVersion = v.appVersion(compatRaw, "minVestaVersion", "compatibility.minVestaVersion");
  let maxVestaVersion: string | null | undefined = null;
  if (compatRaw && compatRaw.maxVestaVersion !== null) {
    maxVestaVersion = v.appVersion(compatRaw, "maxVestaVersion", "compatibility.maxVestaVersion");
  }
  const requiredRouterProtocolVersion = v.integer(
    compatRaw,
    "requiredRouterProtocolVersion",
    "compatibility.requiredRouterProtocolVersion",
    { min: 1 },
  );
  const toolSchemaVersion = v.integer(compatRaw, "toolSchemaVersion", "compatibility.toolSchemaVersion", {
    min: 1,
  });

  const evaluation = readEvaluation(v, root.evaluation);

  // ── promotion invariants ──
  //
  // A stable manifest is a claim that this exact artifact was measured. The
  // failure being prevented is concrete: evaluate the adapter checkpoint,
  // promote on that number, quantize afterwards, ship a .cact nobody ran.
  if (status === "stable") {
    if (!evaluation) {
      v.fail("evaluation", "required for a stable release");
    } else if (sha256 && evaluation.evaluatedArtifactSha256 !== sha256) {
      v.fail(
        "evaluation.evaluatedArtifactSha256",
        "a stable release must be evaluated on the artifact it ships; this digest is a different file",
      );
    }
  }

  const releaseNotesRaw = root.releaseNotes;
  if (releaseNotesRaw !== undefined && typeof releaseNotesRaw !== "string") {
    v.fail("releaseNotes", "must be a string when present");
  }

  if (v.problems.length > 0) return { ok: false, problems: v.problems };

  // Every accessor above returned non-null, or a problem was recorded and we
  // would not be here. The assertions are narrowing, not trust.
  return {
    ok: true,
    manifest: {
      manifestVersion,
      modelVersion: modelVersion!,
      status: status!,
      artifact: { filename: filename!, sha256: sha256!, sizeBytes: sizeBytes! },
      runtime: {
        engine: engine!,
        engineVersion: engineVersion!,
        minEngineVersion: minEngineVersion!,
        exporterVersion: (exporterVersion ?? null) as string | null,
      },
      shape: {
        architecture: architecture!,
        parameters: parameters!,
        layers: layers!,
        hiddenSize: (hiddenSize ?? null) as number | null,
        contextTokens: contextTokens!,
        quantization: quantization!,
      },
      provenance: {
        trainingDatasetRevision: trainingDatasetRevision!,
        evalDatasetRevision: evalDatasetRevision!,
        trainingConfigRevision: trainingConfigRevision!,
        parentModelVersion: (parentModelVersion ?? null) as string | null,
        builtAt: builtAt!,
      },
      compatibility: {
        minVestaVersion: minVestaVersion!,
        maxVestaVersion: (maxVestaVersion ?? null) as string | null,
        requiredRouterProtocolVersion: requiredRouterProtocolVersion!,
        toolSchemaVersion: toolSchemaVersion!,
      },
      ...(evaluation ? { evaluation } : {}),
      ...(typeof releaseNotesRaw === "string" ? { releaseNotes: releaseNotesRaw } : {}),
    },
  };
}

/** One line per problem, for a log or a report. */
export function describeManifestProblems(problems: ManifestProblem[]): string {
  return problems.map((p) => (p.field ? `${p.field}: ${p.reason}` : p.reason)).join("\n");
}
