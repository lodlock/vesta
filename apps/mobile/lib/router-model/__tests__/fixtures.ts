// Shared fixtures for the router-model contract tests.
//
// The base manifest is deliberately VALID and complete. Every test below builds
// its case by breaking exactly one thing, so a failure names the field that
// broke it rather than the first of six problems in a hand-typed document.

import { ROUTER_ADMISSION_POLICY_VERSION } from "../../guards/admission-policy";
import { routerInferenceIdentity } from "../../router/inference-identity";
import { ROUTER_PROTOCOL_VERSION } from "../../router/protocol";
import type {
  InstalledRouterModel,
  RouterHost,
  RouterInferenceContract,
  RouterModelManifest,
  RouterReleaseEntry,
} from "../types";

/**
 * The exact model input the fixture host supplies.
 *
 * Real strings run through the real digest, not hand-typed hashes: a fixture
 * whose contract and host were two independently typed hex strings would pass
 * the match test for the wrong reason, and could not fail the mismatch test at
 * all.
 */
export const FIXTURE_SYSTEM_PROMPT = "You are LODNARB's router. Propose one tool call.";
export const FIXTURE_TOOL_SURFACE = '[{"name":"set_timer","description":"Start a timer"}]';

export const FIXTURE_IDENTITY = routerInferenceIdentity({
  systemPrompt: FIXTURE_SYSTEM_PROMPT,
  toolSurfaceJson: FIXTURE_TOOL_SURFACE,
});

/** The contract a v2 manifest declares when it matches the fixture host. */
export const FIXTURE_CONTRACT: RouterInferenceContract = {
  systemPromptSha256: FIXTURE_IDENTITY.systemPromptSha256!,
  toolSurfaceSha256: FIXTURE_IDENTITY.toolSurfaceSha256!,
  routerPolicyVersion: FIXTURE_IDENTITY.routerPolicyVersion,
  contextTemplateVersion: FIXTURE_IDENTITY.contextTemplateVersion,
};

export const DIGEST_A = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
export const DIGEST_B = "1a2b3c4d5e6f708090a0b0c0d0e0f0011a2b3c4d5e6f708090a0b0c0d0e0f001";

/**
 * A complete, valid **manifest v1** document — legacy, Needle, plain JSON.
 *
 * Deliberately still v1: it is the envelope the artifacts in the field were
 * issued with, and the single most important property of this change is that
 * those stay valid with no new required fields. `manifestDocV2` is the current
 * envelope.
 */
export function manifestDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    modelVersion: "1.0.0",
    status: "stable",
    artifact: {
      filename: "vesta-router-1.0.0.cact",
      sha256: DIGEST_A,
      sizeBytes: 35335380,
    },
    runtime: {
      engine: "needle",
      engineVersion: "3.0.0",
      minEngineVersion: "3.0.0",
      exporterVersion: "cactus-needle 0.4.1",
    },
    shape: {
      architecture: "needle3",
      parameters: 121021910,
      layers: 20,
      hiddenSize: 768,
      contextTokens: 8192,
      quantization: "cactus-quants embedding=4, mhc=4, default=2",
    },
    provenance: {
      trainingDatasetRevision: "a1b2c3d4",
      evalDatasetRevision: "b2c3d4e5",
      trainingConfigRevision: "c3d4e5f6",
      parentModelVersion: null,
      builtAt: "2026-10-01T09:14:00Z",
    },
    compatibility: {
      minVestaVersion: "0.2.0",
      maxVestaVersion: null,
      requiredRouterProtocolVersion: 1,
      toolSchemaVersion: 2,
    },
    evaluation: {
      corpusRevision: "b2c3d4e5",
      cases: 37,
      evaluatedArtifactSha256: DIGEST_A,
      evaluatedAt: "2026-10-01T10:02:00Z",
      metrics: {
        toolSelectionAccuracy: 0.97,
        falsePositiveActionRate: 0,
        missingSlotExecutionRate: 0,
        malformedOutputCount: 0,
      },
    },
    ...overrides,
  };
}

export interface ManifestV2Options {
  engine?: "needle" | "functiongemma";
  modelVersion?: string;
  status?: string;
  minEngineVersion?: string;
  minVestaVersion?: string;
  minRouterAdmissionPolicyVersion?: number;
  contract?: Partial<RouterInferenceContract>;
}

/**
 * A complete, valid **manifest v2** document.
 *
 * Defaults to the case this pass exists for: an experimental FunctionGemma
 * artifact, `.litertlm`, protocol 3, the real admission policy version, the real
 * LiteRT-LM runtime floor including its `-beta` suffix, and an inference
 * contract that matches `FIXTURE_IDENTITY`. Every test breaks exactly one thing.
 */
export function manifestDocV2(options: ManifestV2Options = {}): Record<string, unknown> {
  const engine = options.engine ?? "functiongemma";
  const modelVersion = options.modelVersion ?? "1.0.0-exp.1";
  const extension = engine === "needle" ? ".cact" : ".litertlm";
  const status = options.status ?? "experimental";
  const doc: Record<string, unknown> = {
    manifestVersion: 2,
    modelVersion,
    status,
    artifact: {
      filename: `vesta-router-${modelVersion}${extension}`,
      sha256: DIGEST_A,
      sizeBytes: 35335380,
    },
    runtime: {
      engine,
      engineVersion: engine === "needle" ? "3.0.0" : "0.9.0-beta",
      minEngineVersion: options.minEngineVersion ?? (engine === "needle" ? "3.0.0" : "0.9.0-beta"),
      exporterVersion: null,
    },
    shape: {
      architecture: engine,
      parameters: 268000000,
      layers: 18,
      hiddenSize: 640,
      contextTokens: 2048,
      quantization: "int4",
    },
    provenance: {
      trainingDatasetRevision: "a1b2c3d4",
      evalDatasetRevision: "b2c3d4e5",
      trainingConfigRevision: "c3d4e5f6",
      parentModelVersion: null,
      builtAt: "2026-10-01T09:14:00Z",
    },
    compatibility: {
      minVestaVersion: options.minVestaVersion ?? "0.2.0",
      maxVestaVersion: null,
      requiredRouterProtocolVersion: 3,
      toolSchemaVersion: 2,
      minRouterAdmissionPolicyVersion:
        options.minRouterAdmissionPolicyVersion ?? ROUTER_ADMISSION_POLICY_VERSION,
    },
    inferenceContract: { ...FIXTURE_CONTRACT, ...options.contract },
  };
  // A stable v2 release still has to carry an evaluation on its own artifact.
  if (status === "stable") {
    doc.evaluation = {
      corpusRevision: "b2c3d4e5",
      cases: 37,
      evaluatedArtifactSha256: DIGEST_A,
      evaluatedAt: "2026-10-01T10:02:00Z",
      metrics: { toolSelectionAccuracy: 0.97 },
    };
  }
  return doc;
}

/** A typed v2 manifest, for the modules that take one already parsed. */
export function manifestV2(options: ManifestV2Options = {}): RouterModelManifest {
  return manifestDocV2(options) as unknown as RouterModelManifest;
}

/** A typed manifest, for the modules that take one already parsed. */
export function manifest(overrides: Partial<RouterModelManifest> = {}): RouterModelManifest {
  return { ...(manifestDoc() as unknown as RouterModelManifest), ...overrides };
}

/** A build of LODNARB that can host the manifest above. */
export function host(overrides: Partial<RouterHost> = {}): RouterHost {
  return {
    vestaVersion: "0.2.0",
    routerProtocolVersion: 1,
    toolSchemaVersions: [2],
    engines: [
      { name: "needle", version: "3.0.0" },
      // The real pinned LiteRT-LM version, suffix included. A fixture that said
      // "0.9.0" would pass the comparison tests for the wrong reason.
      { name: "functiongemma", version: "0.9.0-beta" },
    ],
    supportedManifestVersions: [1, 2],
    // This build's real constant, not a literal: a host fixture that pinned its
    // own number would keep passing after the policy version moved, which is the
    // one thing these tests exist to notice.
    routerAdmissionPolicyVersion: ROUTER_ADMISSION_POLICY_VERSION,
    inferenceIdentity: FIXTURE_IDENTITY,
    ...overrides,
  };
}

/**
 * A build that can host a **v2** manifest.
 *
 * Differs from `host()` in one field: `routerProtocolVersion`. The v1 fixtures
 * and the worked v1 example declare protocol 1 because they predate v2 and v3
 * and renumbering them buys nothing; a v2 manifest is a CURRENT release and must
 * declare protocol 3, which is compared for equality. Two host fixtures is the
 * honest way to say that, rather than lowering the v2 fixture to a protocol no
 * real v2 release may use.
 */
export function hostV2(overrides: Partial<RouterHost> = {}): RouterHost {
  return host({ routerProtocolVersion: ROUTER_PROTOCOL_VERSION, ...overrides });
}

/** An installed, verified, known-good model. */
export function installed(
  overrides: Partial<InstalledRouterModel> = {},
  manifestOverrides: Partial<RouterModelManifest> = {},
): InstalledRouterModel {
  return {
    manifest: manifest(manifestOverrides),
    source: "bundled",
    filePath: "/data/user/0/com.postcog.lodnarb/files/router/models/1.0.0/vesta-router-1.0.0.cact",
    artifactState: "verified",
    provenLoadable: true,
    lastActivatedAt: "2026-10-02T08:00:00Z",
    lastLoadError: null,
    ...overrides,
  };
}

export function releaseEntry(overrides: Partial<RouterReleaseEntry> = {}): RouterReleaseEntry {
  return {
    modelVersion: "1.1.0",
    status: "stable",
    manifestUrl: "https://example.invalid/1.1.0/manifest.json",
    artifactUrl: "https://example.invalid/1.1.0/vesta-router-1.1.0.cact",
    sha256: DIGEST_B,
    sizeBytes: 35341204,
    publishedAt: "2026-10-05T08:30:00Z",
    minVestaVersion: "0.2.0",
    maxVestaVersion: null,
    requiredRouterProtocolVersion: 1,
    toolSchemaVersion: 2,
    ...overrides,
  };
}
