// Shared fixtures for the router-model contract tests.
//
// The base manifest is deliberately VALID and complete. Every test below builds
// its case by breaking exactly one thing, so a failure names the field that
// broke it rather than the first of six problems in a hand-typed document.

import type {
  InstalledRouterModel,
  RouterHost,
  RouterModelManifest,
  RouterReleaseEntry,
} from "../types";

export const DIGEST_A = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
export const DIGEST_B = "1a2b3c4d5e6f708090a0b0c0d0e0f0011a2b3c4d5e6f708090a0b0c0d0e0f001";

/** A complete, valid manifest document as it would arrive — plain JSON, not typed. */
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

/** A typed manifest, for the modules that take one already parsed. */
export function manifest(overrides: Partial<RouterModelManifest> = {}): RouterModelManifest {
  return { ...(manifestDoc() as unknown as RouterModelManifest), ...overrides };
}

/** A build of Vesta that can host the manifest above. */
export function host(overrides: Partial<RouterHost> = {}): RouterHost {
  return {
    vestaVersion: "0.2.0",
    routerProtocolVersion: 1,
    toolSchemaVersions: [2],
    engines: [{ name: "needle", version: "3.0.0" }],
    supportedManifestVersions: [1],
    ...overrides,
  };
}

/** An installed, verified, known-good model. */
export function installed(
  overrides: Partial<InstalledRouterModel> = {},
  manifestOverrides: Partial<RouterModelManifest> = {},
): InstalledRouterModel {
  return {
    manifest: manifest(manifestOverrides),
    source: "bundled",
    filePath: "/data/user/0/com.cosmico.vesta/files/router/models/1.0.0/vesta-router-1.0.0.cact",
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
