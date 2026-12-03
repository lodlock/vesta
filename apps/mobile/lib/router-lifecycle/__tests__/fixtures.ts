// Fakes for the three ports, and manifests for both engines.
//
// The fakes are SCRIPTABLE rather than realistic, and that is the point. Every
// guarantee the lifecycle makes is about what happens when something fails part
// way through - a copy that succeeds and a move that does not, a digest that
// comes back wrong, an engine that loads and refuses to initialize, a database
// write that throws. None of those can be produced on demand against
// expo-file-system, a real `:router` process or a real SQLite file, so the
// interesting half of this module would otherwise be untested.

import { ROUTER_ADMISSION_POLICY_VERSION } from "../../guards/admission-policy";
import { routerInferenceIdentity } from "../../router/inference-identity";
import { ROUTER_PROTOCOL_VERSION } from "../../router/protocol";
import type {
  InstalledRouterModel,
  RouterHost,
  RouterModelSlots,
} from "../../router-model/types";
import { emptySlots } from "../../router-model/slots";
import type {
  EngineStepResult,
  RouterArtifactStore,
  RouterEngineLoader,
  RouterLifecycleEnv,
  RouterSlotStore,
} from "../ports";

export const DIGEST_NEEDLE = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
export const DIGEST_NEEDLE_2 = "1a2b3c4d5e6f708090a0b0c0d0e0f0011a2b3c4d5e6f708090a0b0c0d0e0f001";
export const DIGEST_GEMMA = "2b3c4d5e6f708090a0b0c0d0e0f001122b3c4d5e6f708090a0b0c0d0e0f00112";
export const WRONG_DIGEST = "dead00000000000000000000000000000000000000000000000000000000beef";

export const FILES_ROOT = "/data/user/0/com.postcog.lodnarb/files";

/** The model input the fixture host supplies, digested by the real function. */
export const FIXTURE_SYSTEM_PROMPT = "You are LODNARB's router. Propose one tool call.";
export const FIXTURE_TOOL_SURFACE = '[{"name":"set_timer","description":"Start a timer"}]';
export const FIXTURE_IDENTITY = routerInferenceIdentity({
  systemPrompt: FIXTURE_SYSTEM_PROMPT,
  toolSurfaceJson: FIXTURE_TOOL_SURFACE,
});

interface ManifestOptions {
  engine?: "needle" | "functiongemma";
  modelVersion?: string;
  status?: string;
  sha256?: string;
  sizeBytes?: number;
  evaluatedSha256?: string;
  requiredRouterProtocolVersion?: number;
  toolSchemaVersion?: number;
  minVestaVersion?: string;
  minRouterAdmissionPolicyVersion?: number;
  /** Default 2, the current envelope. `1` builds a legacy Needle document. */
  manifestVersion?: number;
}

/**
 * A complete, valid manifest document - plain JSON, as it would arrive.
 *
 * **v2 by default**, because that is the envelope a new release uses and these
 * tests are about installing and activating new releases. `manifestVersion: 1`
 * builds the legacy Needle document instead, which carries neither the
 * admission-policy floor nor the inference contract.
 */
export function manifestDoc(options: ManifestOptions = {}): Record<string, unknown> {
  const engine = options.engine ?? "needle";
  const modelVersion = options.modelVersion ?? "1.0.0";
  const sha256 = options.sha256 ?? (engine === "needle" ? DIGEST_NEEDLE : DIGEST_GEMMA);
  const extension = engine === "needle" ? ".cact" : ".litertlm";
  const manifestVersion = options.manifestVersion ?? 2;
  return {
    manifestVersion,
    modelVersion,
    status: options.status ?? "stable",
    artifact: {
      filename: `vesta-router-${modelVersion}${extension}`,
      sha256,
      sizeBytes: options.sizeBytes ?? 35335380,
    },
    runtime: {
      engine,
      // Per engine, and the FunctionGemma floor carries its `-beta` suffix: the
      // host fixture reports the real pinned `0.9.0-beta`, and a manifest asking
      // for a bare `0.9.0` would correctly be refused as engine-too-old. A
      // fixture that hardcoded one version for both engines was exactly that
      // mistake, and it surfaced as every FunctionGemma case refusing.
      engineVersion: engine === "needle" ? "3.0.0" : "0.9.0-beta",
      minEngineVersion: engine === "needle" ? "3.0.0" : "0.9.0-beta",
      exporterVersion: null,
    },
    shape: {
      architecture: engine,
      parameters: 121021910,
      layers: 20,
      hiddenSize: 768,
      contextTokens: 8192,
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
      minVestaVersion: options.minVestaVersion ?? "0.1.0",
      maxVestaVersion: null,
      requiredRouterProtocolVersion:
        options.requiredRouterProtocolVersion ?? ROUTER_PROTOCOL_VERSION,
      toolSchemaVersion: options.toolSchemaVersion ?? 2,
      // Required by v2, and absent from v1 by construction.
      ...(manifestVersion >= 2
        ? {
            minRouterAdmissionPolicyVersion:
              options.minRouterAdmissionPolicyVersion ?? ROUTER_ADMISSION_POLICY_VERSION,
          }
        : {}),
    },
    ...(manifestVersion >= 2
      ? {
          inferenceContract: {
            systemPromptSha256: FIXTURE_IDENTITY.systemPromptSha256,
            toolSurfaceSha256: FIXTURE_IDENTITY.toolSurfaceSha256,
            routerPolicyVersion: FIXTURE_IDENTITY.routerPolicyVersion,
            contextTemplateVersion: FIXTURE_IDENTITY.contextTemplateVersion,
          },
        }
      : {}),
    evaluation: {
      corpusRevision: "b2c3d4e5",
      cases: 37,
      // Defaults to the artifact's own digest, because a stable manifest whose
      // evaluated hash names a different file is refused - and every test that is
      // NOT about that rule needs a manifest that passes it.
      evaluatedArtifactSha256: options.evaluatedSha256 ?? sha256,
      evaluatedAt: "2026-10-01T10:02:00Z",
      metrics: { toolSelectionAccuracy: 0.97, falsePositiveActionRate: 0, missingSlotExecutionRate: 0 },
    },
  };
}

export function manifestText(options: ManifestOptions = {}): string {
  return JSON.stringify(manifestDoc(options));
}

/** A build that hosts both engines, reads both manifest versions, and supplies the fixture input. */
export function host(overrides: Partial<RouterHost> = {}): RouterHost {
  return {
    vestaVersion: "0.2.0",
    routerProtocolVersion: ROUTER_PROTOCOL_VERSION,
    toolSchemaVersions: [2],
    engines: [
      { name: "needle", version: "3.0.0" },
      // The real pinned LiteRT-LM version, `-beta` included.
      { name: "functiongemma", version: "0.9.0-beta" },
    ],
    supportedManifestVersions: [1, 2],
    routerAdmissionPolicyVersion: ROUTER_ADMISSION_POLICY_VERSION,
    inferenceIdentity: FIXTURE_IDENTITY,
    ...overrides,
  };
}

// -- the artifact store ------------------------------------------------------

interface FakeFile {
  size: number;
  /** Null models a device that cannot hash. */
  digest: string | null;
  text?: string;
}

/**
 * An in-memory filesystem with a scriptable digest.
 *
 * The digest is stored per file rather than computed from the content, so a test
 * says "this file hashes to something else" in one line instead of having to
 * produce bytes with a chosen SHA-256.
 */
export class FakeArtifacts implements RouterArtifactStore {
  files = new Map<string, FakeFile>();
  dirs = new Set<string>();
  /** Operations in order, for asserting that a failed install cleaned up. */
  ops: string[] = [];
  /** Forces the next matching operation to reject. `{ op, path }`. */
  failures: { op: string; path?: string; message?: string }[] = [];

  put(path: string, file: FakeFile): void {
    this.files.set(path, file);
  }

  private check(op: string, path: string): void {
    const index = this.failures.findIndex((f) => f.op === op && (!f.path || f.path === path));
    if (index >= 0) {
      const failure = this.failures.splice(index, 1)[0];
      throw new Error(failure.message ?? `${op} failed`);
    }
  }

  async sizeOf(path: string): Promise<number | null> {
    this.ops.push(`sizeOf ${path}`);
    this.check("sizeOf", path);
    return this.files.get(path)?.size ?? null;
  }

  async ensureDir(path: string): Promise<void> {
    this.ops.push(`ensureDir ${path}`);
    this.check("ensureDir", path);
    this.dirs.add(path);
  }

  async copy(from: string, to: string): Promise<void> {
    this.ops.push(`copy ${from} -> ${to}`);
    this.check("copy", to);
    const file = this.files.get(from);
    if (!file) throw new Error(`no such file ${from}`);
    this.files.set(to, { ...file });
  }

  async move(from: string, to: string): Promise<void> {
    this.ops.push(`move ${from} -> ${to}`);
    this.check("move", to);
    const file = this.files.get(from);
    if (!file) throw new Error(`no such file ${from}`);
    this.files.set(to, { ...file });
    this.files.delete(from);
  }

  async remove(path: string): Promise<void> {
    this.ops.push(`remove ${path}`);
    this.check("remove", path);
    this.files.delete(path);
    for (const key of [...this.files.keys()]) {
      if (key.startsWith(`${path}/`)) this.files.delete(key);
    }
  }

  async readText(path: string): Promise<string> {
    this.ops.push(`readText ${path}`);
    this.check("readText", path);
    const file = this.files.get(path);
    if (!file || file.text === undefined) throw new Error(`no such file ${path}`);
    return file.text;
  }

  async writeText(path: string, text: string): Promise<void> {
    this.ops.push(`writeText ${path}`);
    this.check("writeText", path);
    this.files.set(path, { size: text.length, digest: null, text });
  }

  async sha256(path: string): Promise<string | null> {
    this.ops.push(`sha256 ${path}`);
    this.check("sha256", path);
    const file = this.files.get(path);
    if (!file) throw new Error(`no such file ${path}`);
    return file.digest;
  }
}

// -- the slot store ----------------------------------------------------------

/**
 * The slot store, in memory, with the SQLite implementation's semantics.
 *
 * Specifically: a model stays installed when it leaves a slot, which is the
 * behaviour a failed candidate depends on - it has to remain visible, with its
 * error, rather than vanishing.
 */
export class FakeSlotStore implements RouterSlotStore {
  models = new Map<string, Map<string, InstalledRouterModel>>();
  slots = new Map<string, Map<string, "active" | "previous" | "candidate">>();
  writes = 0;
  failWrite = false;
  failForget = false;

  private modelsFor(engine: string): Map<string, InstalledRouterModel> {
    let map = this.models.get(engine);
    if (!map) {
      map = new Map();
      this.models.set(engine, map);
    }
    return map;
  }

  async read(engine: string): Promise<RouterModelSlots> {
    const slots = emptySlots();
    const assigned = this.slots.get(engine);
    const models = this.models.get(engine);
    if (!assigned || !models) return slots;
    for (const [version, slot] of assigned) {
      const model = models.get(version);
      if (model) slots[slot] = model;
    }
    return slots;
  }

  async write(engine: string, next: RouterModelSlots): Promise<void> {
    if (this.failWrite) throw new Error("the database is locked");
    this.writes += 1;
    const models = this.modelsFor(engine);
    const assigned = new Map<string, "active" | "previous" | "candidate">();
    for (const slot of ["active", "previous", "candidate"] as const) {
      const model = next[slot];
      if (!model) continue;
      models.set(model.manifest.modelVersion, model);
      assigned.set(model.manifest.modelVersion, slot);
    }
    this.slots.set(engine, assigned);
  }

  async list(engine: string): Promise<InstalledRouterModel[]> {
    return [...this.modelsFor(engine).values()];
  }

  async forget(engine: string, modelVersion: string): Promise<void> {
    if (this.failForget) throw new Error("the database is locked");
    this.modelsFor(engine).delete(modelVersion);
    this.slots.get(engine)?.delete(modelVersion);
  }

  async engines(): Promise<string[]> {
    return [...this.models.keys()].sort();
  }
}

// -- the engine loader -------------------------------------------------------

/** A loader whose every step is scripted, and which records what it was asked. */
export class FakeLoader implements RouterEngineLoader {
  calls: string[] = [];
  /** Consumed in order. An empty queue means every step succeeds. */
  loadResults: EngineStepResult[] = [];
  initResults: EngineStepResult[] = [];
  restartThrows = false;

  async restart(engine: string): Promise<void> {
    this.calls.push(`restart ${engine}`);
    if (this.restartThrows) throw new Error("the router host would not rebind");
  }

  async load(engine: string, path: string): Promise<EngineStepResult> {
    this.calls.push(`load ${engine} ${path}`);
    return this.loadResults.shift() ?? { ok: true };
  }

  async init(engine: string): Promise<EngineStepResult> {
    this.calls.push(`init ${engine}`);
    return this.initResults.shift() ?? { ok: true };
  }
}

// -- the whole environment ---------------------------------------------------

export interface TestEnv extends RouterLifecycleEnv {
  artifacts: FakeArtifacts;
  store: FakeSlotStore;
  loader: FakeLoader;
}

export function testEnv(overrides: Partial<RouterLifecycleEnv> = {}): TestEnv {
  return {
    artifacts: new FakeArtifacts(),
    store: new FakeSlotStore(),
    loader: new FakeLoader(),
    filesRoot: FILES_ROOT,
    now: () => "2026-09-24T12:00:00.000Z",
    ...overrides,
  } as TestEnv;
}

/**
 * Stages a candidate artifact at an arbitrary source path.
 *
 * Mirrors what actually arrives: a completed download or a developer's
 * `adb push`, sitting somewhere the lifecycle did not choose.
 */
export function stageSource(
  env: TestEnv,
  path: string,
  options: { digest?: string | null; size?: number } = {},
): void {
  env.artifacts.put(path, {
    size: options.size ?? 35335380,
    digest: options.digest === undefined ? DIGEST_NEEDLE : options.digest,
  });
}
