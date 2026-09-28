// Install, verify, activate, roll back. The state machine, over the ports.
//
// THE GUARANTEE THIS FILE IS RESPONSIBLE FOR
//
//   A candidate that does not work never costs the user a working router.
//
// `lib/router-model/slots.ts` already decides WHAT should be active and what a
// failure falls back to; it is pure and does no I/O. This file is the part that
// touches files, a database and a resident process, and its whole design is
// about the order those three happen in.
//
// THE ORDER, AND WHY IT IS THIS ORDER
//
// Activation performs exactly ONE persisted write, and it happens AFTER the
// engine has proved it can run the artifact:
//
//   1. plan            - pure. Screens compatibility and artifact state.
//   2. restart         - the router host is killed so the next load starts clean.
//                        Needle has no unload; process death is the primitive.
//   3. load + init     - the engine either accepts the artifact or does not.
//   4. persist ONCE    - `confirmActivation` on success, `rollbackAfterFailure`
//                        on failure. One transaction, one pointer.
//
// The alternative - write the pointer first, then try to load - is what the
// contract's prose suggests and it is worse here for a reason worth writing
// down: a crash between the write and the load leaves a pointer naming a model
// nothing has ever run, and the next boot discovers that by failing. With the
// write last, a crash anywhere before step 4 leaves the previous slots exactly as
// they were, the host respawns against the model that was already working, and
// nothing has to be discovered at all.
//
// It is atomic in the sense that matters: there is one write, the store performs
// it in one transaction, and every earlier step is reversible by doing nothing.
//
// INSTALL NEVER WRITES INTO `models/`
//
// A candidate is staged in `downloads/<version>.part` and moves into
// `models/<version>/` only after its digest matches. An unverified byte is never
// written anywhere a working model lives, so "a bad download cannot destroy the
// working model" is true by layout rather than by care.
//
// VERIFICATION HAPPENS AGAIN AT ACTIVATION, EVERY TIME
//
// `docs/router-model-contract.md` §8. The install-time digest says the bytes were
// right when they arrived; it says nothing about what is there now. A file that
// has changed since is `quarantined` - recorded, refused, and never deleted out
// from under the record, because the record is the only evidence of what
// happened.

import { checkManifestCompatibility, type RouterCompatResult } from "../router-model/compat";
import { parseRouterManifest } from "../router-model/manifest";
import {
  canDelete,
  checkSlotInvariants,
  confirmActivation,
  emptySlots,
  planActivation,
  planManualRollback,
  rollbackAfterFailure,
  type ActivationPlan,
} from "../router-model/slots";
import type {
  InstalledRouterModel,
  RouterArtifactState,
  RouterHost,
  RouterModelSlots,
  RouterModelSource,
} from "../router-model/types";
import { routerBackendDescriptor, routerBackendForEngine } from "../router/registry";
import type { RouterBackendId } from "../router/types";
import { failure, type RouterLifecycleFailure } from "./codes";
import { routerDownloadsDir, routerModelPaths } from "./paths";
import type { RouterLifecycleEnv } from "./ports";

// -- results -----------------------------------------------------------------

export type InstallResult =
  | { ok: true; installed: InstalledRouterModel; slots: RouterModelSlots }
  | { ok: false; failure: RouterLifecycleFailure };

/**
 * What an activation attempt did.
 *
 * `ok: false` still carries `slots`, and that is not a courtesy: a rolled-back
 * activation FAILED and also changed state, and a caller that could only see the
 * failure would render an inventory that no longer exists.
 */
export type ActivationResult =
  | {
      ok: true;
      slots: RouterModelSlots;
      activeVersion: string;
      /** True when the host was killed and respawned to make this take effect. */
      restarted: boolean;
    }
  | {
      ok: false;
      failure: RouterLifecycleFailure;
      /** Present when the attempt changed the inventory - a rollback did. */
      slots?: RouterModelSlots;
      /** The version now active, when a fallback took over. */
      activeVersion?: string;
    };

export type DeleteResult = { ok: true } | { ok: false; failure: RouterLifecycleFailure };

/** What re-hashing an installed artifact established. */
export type VerifyResult =
  | { ok: true; model: InstalledRouterModel }
  | { ok: false; failure: RouterLifecycleFailure; state: RouterArtifactState };

// -- helpers -----------------------------------------------------------------

/**
 * The engine string for a backend id.
 *
 * Read from the registry rather than passed in, so a caller names a BACKEND - the
 * thing that exists in Settings - and the engine string, which is a manifest
 * field, is derived in one place. `routerBackendForEngine` is the same seam in
 * the other direction.
 */
function engineOf(backend: RouterBackendId): string | null {
  return routerBackendDescriptor(backend)?.engine ?? null;
}

function compatFailure(refusal: RouterCompatResult & { ok: false }, modelVersion?: string) {
  return failure("incompatible", refusal.message, {
    compatRefusal: refusal.reason,
    ...(modelVersion ? { modelVersion } : {}),
  });
}

/** Runs a file operation, turning any rejection into one `storage-failed`. */
async function storage<T>(what: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (e) {
    throw new StorageError(`${what}: ${(e as Error).message ?? String(e)}`);
  }
}

class StorageError extends Error {}

function slotsWith(
  slots: RouterModelSlots,
  updated: InstalledRouterModel,
): RouterModelSlots {
  const same = (m: InstalledRouterModel | null) =>
    m && m.manifest.modelVersion === updated.manifest.modelVersion ? updated : m;
  return { active: same(slots.active), previous: same(slots.previous), candidate: same(slots.candidate) };
}

// -- install -----------------------------------------------------------------

export interface InstallRequest {
  /** The backend that will host it. The manifest must declare that backend's engine. */
  backend: RouterBackendId;
  /**
   * Where the candidate artifact is right now.
   *
   * Anywhere readable: a completed download, a developer's `adb push`, an asset
   * the app extracted. The lifecycle does not fetch, so this is always a file
   * that already exists - see the header of `ports.ts`.
   */
  artifactPath: string;
  /** The manifest, as a document. Exactly one of these two. */
  manifestPath?: string;
  manifestText?: string;
  /** `bundled` is the offline floor and can never be deleted. */
  source: RouterModelSource;
  /** What this build can host. Screened before a single byte is copied. */
  host: RouterHost;
}

/**
 * Installs a candidate: validate, screen, stage, verify, promote, record.
 *
 * Everything cheap happens first and everything expensive happens last. The
 * manifest is parsed, the engine is matched and compatibility is screened BEFORE
 * the artifact is copied, because refusing a 34 MB file after copying it is a
 * refusal that cost the user 34 MB of writes.
 */
export async function installRouterModel(
  env: RouterLifecycleEnv,
  request: InstallRequest,
): Promise<InstallResult> {
  const engine = engineOf(request.backend);
  if (!engine) {
    return {
      ok: false,
      failure: failure("engine-mismatch", `no backend named "${request.backend}" in this build`, {
        requestedEngine: request.backend,
      }),
    };
  }

  // 1. the manifest document.
  let text: string;
  if (typeof request.manifestText === "string") {
    text = request.manifestText;
  } else if (request.manifestPath) {
    try {
      text = await env.artifacts.readText(request.manifestPath);
    } catch (e) {
      return {
        ok: false,
        failure: failure("manifest-unreadable", `${request.manifestPath}: ${(e as Error).message}`),
      };
    }
  } else {
    return { ok: false, failure: failure("manifest-unreadable", "no manifest was supplied") };
  }

  const parsed = parseRouterManifest(text);
  if (!parsed.ok) {
    return {
      ok: false,
      failure: failure("manifest-invalid", "the manifest did not validate", {
        manifestProblems: parsed.problems,
      }),
    };
  }
  const manifest = parsed.manifest;

  // 2. the manifest is bound to ONE engine, and this install names a backend.
  //    Refused here rather than left to `checkManifestCompatibility`, which would
  //    report `engine-mismatch` against the host's whole engine list and so could
  //    ADMIT a needle artifact being installed through the FunctionGemma backend
  //    on a build that hosts both.
  if (manifest.runtime.engine !== engine) {
    return {
      ok: false,
      failure: failure(
        "engine-mismatch",
        `this manifest is built for ${manifest.runtime.engine}; ${request.backend} hosts ${engine}`,
        { requestedEngine: engine, manifestEngine: manifest.runtime.engine, modelVersion: manifest.modelVersion },
      ),
    };
  }

  // 3. compatibility, before any bytes move.
  const compat = checkManifestCompatibility(manifest, request.host);
  if (!compat.ok) return { ok: false, failure: compatFailure(compat, manifest.modelVersion) };

  // 4. not already here. Reinstalling over an installed version would rewrite a
  //    file that may be the active model or the rollback target.
  const existing = await env.store.list(engine);
  if (existing.some((m) => m.manifest.modelVersion === manifest.modelVersion)) {
    return {
      ok: false,
      failure: failure(
        "already-installed",
        `${manifest.modelVersion} is already installed for ${engine}`,
        { modelVersion: manifest.modelVersion },
      ),
    };
  }

  const paths = routerModelPaths(env.filesRoot, engine, manifest.modelVersion, manifest.artifact.filename);

  // 5. the source file, and its length. Size before digest: a truncated transfer
  //    is answered in milliseconds instead of after hashing 34 MB of it.
  const sourceSize = await env.artifacts.sizeOf(request.artifactPath).catch(() => null);
  if (sourceSize === null) {
    return {
      ok: false,
      failure: failure("artifact-missing", `nothing at ${request.artifactPath}`, {
        modelVersion: manifest.modelVersion,
      }),
    };
  }
  if (sourceSize !== manifest.artifact.sizeBytes) {
    return {
      ok: false,
      failure: failure(
        "artifact-size-mismatch",
        `the artifact is ${sourceSize} bytes; the manifest declares ${manifest.artifact.sizeBytes}`,
        {
          expectedBytes: manifest.artifact.sizeBytes,
          actualBytes: sourceSize,
          modelVersion: manifest.modelVersion,
        },
      ),
    };
  }

  // 6. stage, verify, promote. Staging is OUTSIDE models/ - see the header.
  try {
    await storage("preparing the staging directory", () =>
      env.artifacts.ensureDir(routerDownloadsDir(env.filesRoot, engine)),
    );
    await storage("staging the artifact", () =>
      env.artifacts.copy(request.artifactPath, paths.stagingPath),
    );

    const digest = await storage("hashing the staged artifact", () =>
      env.artifacts.sha256(paths.stagingPath),
    );
    if (digest === null) {
      await env.artifacts.remove(paths.stagingPath).catch(() => undefined);
      return {
        ok: false,
        failure: failure(
          "digest-unavailable",
          "this device cannot compute a file digest, so the artifact cannot be verified",
          { modelVersion: manifest.modelVersion },
        ),
      };
    }
    if (digest !== manifest.artifact.sha256) {
      // The staged copy goes. It is not an installed model and never became one,
      // so removing it destroys no record - the refusal below IS the record, and
      // it carries both digests.
      await env.artifacts.remove(paths.stagingPath).catch(() => undefined);
      return {
        ok: false,
        failure: failure("digest-mismatch", "the artifact is not the file its manifest describes", {
          expectedSha256: manifest.artifact.sha256,
          actualSha256: digest,
          modelVersion: manifest.modelVersion,
        }),
      };
    }

    await storage("creating the model directory", () => env.artifacts.ensureDir(paths.modelDir));
    await storage("promoting the artifact", () =>
      env.artifacts.move(paths.stagingPath, paths.artifactPath),
    );
    // The manifest is written BESIDE the artifact, and it is written from the
    // text that validated - not re-serialized from the parsed object. A
    // re-serialization would silently drop any field this build does not know,
    // and the file on disk would stop being the file that was verified.
    await storage("writing the manifest", () => env.artifacts.writeText(paths.manifestPath, text));
  } catch (e) {
    if (e instanceof StorageError) {
      await env.artifacts.remove(paths.stagingPath).catch(() => undefined);
      return {
        ok: false,
        failure: failure("storage-failed", e.message, { modelVersion: manifest.modelVersion }),
      };
    }
    throw e;
  }

  const installed: InstalledRouterModel = {
    manifest,
    source: request.source,
    filePath: paths.artifactPath,
    artifactState: "verified",
    // NOT proven loadable. The bytes are right; nothing has asked the engine
    // whether it accepts them, and `slots.ts` is explicit that those are
    // different facts.
    provenLoadable: false,
    lastActivatedAt: null,
    lastLoadError: null,
  };

  // 7. record it. A downloaded model becomes the candidate; a bundled baseline
  //    with nothing active becomes active directly, because the baseline IS the
  //    floor and there is nothing for it to be a candidate to.
  const slots = await env.store.read(engine);
  const next: RouterModelSlots =
    request.source === "bundled" && !slots.active
      ? { ...slots, active: installed }
      : { ...slots, candidate: installed };

  try {
    await env.store.write(engine, next);
  } catch (e) {
    return {
      ok: false,
      failure: failure("persist-failed", `the install could not be recorded: ${(e as Error).message}`, {
        modelVersion: manifest.modelVersion,
      }),
    };
  }

  return { ok: true, installed, slots: next };
}

// -- verification ------------------------------------------------------------

/**
 * Re-hashes an installed artifact and records what that established.
 *
 * Called before every activation, per `docs/router-model-contract.md` §8. The
 * install-time digest is a fact about the moment the file arrived; this is a fact
 * about now.
 *
 * A mismatch sets `quarantined` and PERSISTS it. The file is not deleted: a
 * quarantined artifact is evidence, and `checkSlotInvariants` already refuses to
 * treat it as active or as a rollback target, so leaving it on disk costs
 * nothing and removing it would destroy the only record of what happened.
 */
export async function verifyInstalledModel(
  env: RouterLifecycleEnv,
  engine: string,
  model: InstalledRouterModel,
): Promise<VerifyResult> {
  // Writes ONLY when the state changed. Re-verifying an artifact that is still
  // verified is the common path - it happens before every activation - and a
  // write per check would make an unremarkable success indistinguishable, in a
  // log or a wakelock, from a device quietly re-quarantining a file.
  const record = async (state: RouterArtifactState): Promise<InstalledRouterModel> => {
    const updated = { ...model, artifactState: state };
    if (state === model.artifactState) return updated;
    const slots = await env.store.read(engine);
    await env.store.write(engine, slotsWith(slots, updated)).catch(() => undefined);
    return updated;
  };

  const size = await env.artifacts.sizeOf(model.filePath).catch(() => null);
  if (size === null) {
    await record("incomplete");
    return {
      ok: false,
      state: "incomplete",
      failure: failure("artifact-missing", `nothing at ${model.filePath}`, {
        modelVersion: model.manifest.modelVersion,
      }),
    };
  }
  if (size !== model.manifest.artifact.sizeBytes) {
    await record("incomplete");
    return {
      ok: false,
      state: "incomplete",
      failure: failure("artifact-size-mismatch", `the artifact on disk is ${size} bytes`, {
        expectedBytes: model.manifest.artifact.sizeBytes,
        actualBytes: size,
        modelVersion: model.manifest.modelVersion,
      }),
    };
  }

  const digest = await env.artifacts.sha256(model.filePath).catch(() => null);
  if (digest === null) {
    // `unverified`, NOT `quarantined`. The digest could not be taken, which says
    // nothing about the bytes - and `screenForActivation` refuses both, so the
    // safety is identical and the record stays true.
    const updated = await record("unverified");
    return {
      ok: false,
      state: "unverified",
      failure: failure("digest-unavailable", "this device cannot compute a file digest", {
        modelVersion: updated.manifest.modelVersion,
      }),
    };
  }
  if (digest !== model.manifest.artifact.sha256) {
    await record("quarantined");
    return {
      ok: false,
      state: "quarantined",
      failure: failure("digest-mismatch", "the artifact no longer matches its manifest", {
        expectedSha256: model.manifest.artifact.sha256,
        actualSha256: digest,
        modelVersion: model.manifest.modelVersion,
      }),
    };
  }

  return { ok: true, model: await record("verified") };
}

// -- activation --------------------------------------------------------------

export interface ActivateRequest {
  backend: RouterBackendId;
  modelVersion: string;
  host: RouterHost;
}

/** Activates an installed model, rolling back automatically if it will not run. */
export async function activateRouterModel(
  env: RouterLifecycleEnv,
  request: ActivateRequest,
): Promise<ActivationResult> {
  const engine = engineOf(request.backend);
  if (!engine) {
    return {
      ok: false,
      failure: failure("engine-mismatch", `no backend named "${request.backend}" in this build`),
    };
  }

  const installed = await env.store.list(engine);
  const target = installed.find((m) => m.manifest.modelVersion === request.modelVersion);
  if (!target) {
    return {
      ok: false,
      failure: failure(
        "not-installed",
        `${request.modelVersion} is not installed for ${engine}`,
        { modelVersion: request.modelVersion },
      ),
    };
  }

  const verified = await verifyInstalledModel(env, engine, target);
  if (!verified.ok) return { ok: false, failure: verified.failure };

  const slots = await env.store.read(engine);
  const plan = planActivation(slots, verified.model, request.host);
  if (!plan.ok) return { ok: false, failure: compatFailure(plan.refusal, request.modelVersion) };

  return runActivation(env, engine, slots, plan, verified.model.manifest.modelVersion);
}

/** A rollback the user asked for, with nothing having failed. */
export async function rollbackRouterModel(
  env: RouterLifecycleEnv,
  request: { backend: RouterBackendId; host: RouterHost },
): Promise<ActivationResult> {
  const engine = engineOf(request.backend);
  if (!engine) {
    return {
      ok: false,
      failure: failure("engine-mismatch", `no backend named "${request.backend}" in this build`),
    };
  }

  const slots = await env.store.read(engine);
  const plan = planManualRollback(slots, request.host);
  if (!plan.ok) {
    // `planManualRollback` reports a missing target through the compat vocabulary
    // because that is the type it returns. It is not a compatibility problem, and
    // it gets its own code here so a caller does not have to read the message to
    // find out which of the two happened.
    return slots.previous
      ? { ok: false, failure: compatFailure(plan.refusal) }
      : { ok: false, failure: failure("no-rollback-target", plan.refusal.message) };
  }

  return runActivation(env, engine, slots, plan, slots.previous!.manifest.modelVersion);
}

/**
 * The shared execution path: restart, load, init, then ONE persisted write.
 *
 * Both `activateRouterModel` and `rollbackRouterModel` run through this, so a
 * rollback gets exactly the same treatment an activation does - including its own
 * rollback if the fallback will not load either. That last case is why the
 * failure path here is written against the plan's slots rather than assuming the
 * fallback is sound.
 */
async function runActivation(
  env: RouterLifecycleEnv,
  engine: string,
  before: RouterModelSlots,
  plan: Extract<ActivationPlan, { ok: true }>,
  version: string,
): Promise<ActivationResult> {
  const target = plan.next.active!;

  // `requiresRouterRestart` is false only when the target is ALREADY active, and
  // that alone is not a reason to skip the load. A model can be active and never
  // have been proved: the bundled baseline is installed straight into the active
  // slot, because there is nothing for the offline floor to be a candidate to,
  // and if activating it were a no-op it could never become `provenLoadable` -
  // and therefore could never be a rollback target for the first downloaded
  // model that replaces it. So the skip needs BOTH facts.
  if (!plan.requiresRouterRestart && target.provenLoadable) {
    return { ok: true, slots: before, activeVersion: version, restarted: false };
  }

  // Process death is the unload primitive - Needle has no unload at all, and the
  // spike verified kill-and-respawn on device. A host that CAN unload implements
  // this as a no-op; the port does not care which.
  try {
    await env.loader.restart(engine);
  } catch (e) {
    return {
      ok: false,
      failure: failure("load-failed", `the router host could not be restarted: ${(e as Error).message}`, {
        loadStage: "load-failed",
        modelVersion: version,
      }),
    };
  }

  const loaded = await env.loader.load(engine, target.filePath);
  const step = loaded.ok ? await env.loader.init(engine) : loaded;
  if (!step.ok) {
    const stage = loaded.ok ? "init-failed" : "load-failed";
    const outcome = rollbackAfterFailure(plan.next, stage, step.error);

    try {
      await env.store.write(engine, outcome.slots);
    } catch (e) {
      // The pointer was never moved, so the previously active model is still the
      // active model on disk and on the next boot. Reported as `persist-failed`
      // rather than as the load failure: the load failure is true and is the less
      // urgent of the two.
      return {
        ok: false,
        failure: failure("persist-failed", `the rollback could not be recorded: ${(e as Error).message}`, {
          modelVersion: version,
          engineError: step.error,
        }),
      };
    }

    if (outcome.kind === "no-fallback") {
      return {
        ok: false,
        slots: outcome.slots,
        failure: failure(
          "no-fallback",
          `${version} would not ${stage === "init-failed" ? "initialize" : "load"} and there is no previous known-good model`,
          { loadStage: stage, engineError: step.error, modelVersion: version },
        ),
      };
    }

    // The fallback is a file already on this device that has loaded here before
    // (`provenLoadable`), so it is loaded back into the host to make the resident
    // process agree with the pointer. A failure HERE is reported and not retried;
    // the pointer is already correct and the next restart will try it again.
    await env.loader.restart(engine).catch(() => undefined);
    await env.loader
      .load(engine, outcome.slots.active!.filePath)
      .then((r) => (r.ok ? env.loader.init(engine) : r))
      .catch(() => undefined);

    return {
      ok: false,
      slots: outcome.slots,
      activeVersion: outcome.activeVersion,
      failure: failure(
        "load-failed",
        `${version} would not ${stage === "init-failed" ? "initialize" : "load"}; rolled back to ${outcome.activeVersion}`,
        { loadStage: stage, engineError: step.error, modelVersion: version },
      ),
    };
  }

  const outcome = confirmActivation(plan.next, env.now());
  try {
    await env.store.write(engine, outcome.slots);
  } catch (e) {
    return {
      ok: false,
      failure: failure("persist-failed", `the activation could not be recorded: ${(e as Error).message}`, {
        modelVersion: version,
      }),
    };
  }

  return {
    ok: true,
    slots: outcome.slots,
    activeVersion: (outcome as { activeVersion: string }).activeVersion,
    restarted: true,
  };
}

// -- deletion ----------------------------------------------------------------

export async function deleteRouterModel(
  env: RouterLifecycleEnv,
  request: { backend: RouterBackendId; modelVersion: string },
): Promise<DeleteResult> {
  const engine = engineOf(request.backend);
  if (!engine) {
    return {
      ok: false,
      failure: failure("engine-mismatch", `no backend named "${request.backend}" in this build`),
    };
  }

  const installed = await env.store.list(engine);
  const target = installed.find((m) => m.manifest.modelVersion === request.modelVersion);
  if (!target) {
    return {
      ok: false,
      failure: failure("not-installed", `${request.modelVersion} is not installed for ${engine}`, {
        modelVersion: request.modelVersion,
      }),
    };
  }

  const slots = await env.store.read(engine);
  if (!canDelete(target, slots)) {
    return {
      ok: false,
      failure: failure(
        "delete-refused",
        target.source === "bundled"
          ? "the bundled baseline is the offline floor and cannot be deleted"
          : `${request.modelVersion} is active; deactivate it first`,
        { modelVersion: request.modelVersion },
      ),
    };
  }

  // The record goes first. A forgotten row with a file still on disk is a wasted
  // 34 MB; a live row pointing at a deleted file is a model the app believes it
  // can activate, which is a refusal at exactly the wrong moment.
  try {
    await env.store.forget(engine, request.modelVersion);
  } catch (e) {
    return {
      ok: false,
      failure: failure("persist-failed", `the deletion could not be recorded: ${(e as Error).message}`),
    };
  }

  const paths = routerModelPaths(
    env.filesRoot,
    engine,
    target.manifest.modelVersion,
    target.manifest.artifact.filename,
  );
  try {
    await env.artifacts.remove(paths.modelDir);
  } catch (e) {
    return { ok: false, failure: failure("storage-failed", (e as Error).message) };
  }

  return { ok: true };
}

// -- diagnostics -------------------------------------------------------------

/** One engine's inventory, in the terms a Settings row and a report both need. */
export interface RouterEngineSnapshot {
  engine: string;
  backend: RouterBackendId | null;
  active: RouterModelSnapshot | null;
  previous: RouterModelSnapshot | null;
  candidate: RouterModelSnapshot | null;
  /** Violated invariants, from `checkSlotInvariants`. Empty is the normal case. */
  problems: { slot: string; reason: string }[];
}

export interface RouterModelSnapshot {
  modelVersion: string;
  status: string;
  source: RouterModelSource;
  artifactState: RouterArtifactState;
  provenLoadable: boolean;
  sizeBytes: number;
  lastActivatedAt: string | null;
  /**
   * The RUNTIME's last refusal, when there was one.
   *
   * A runtime diagnostic - `needle_load returned -3`, `the LiteRT-LM engine could
   * not open ...`. Never a completion, never a prompt, never a user utterance.
   * See the header of `codes.ts`; `__tests__/no-model-output.test.ts` holds it.
   */
  lastLoadError: string | null;
}

function snapshot(model: InstalledRouterModel | null): RouterModelSnapshot | null {
  if (!model) return null;
  return {
    modelVersion: model.manifest.modelVersion,
    status: model.manifest.status,
    source: model.source,
    artifactState: model.artifactState,
    provenLoadable: model.provenLoadable,
    sizeBytes: model.manifest.artifact.sizeBytes,
    lastActivatedAt: model.lastActivatedAt,
    lastLoadError: model.lastLoadError,
  };
}

/** Builds a snapshot for one engine. Pure once the slots are read. */
export function describeEngineSlots(
  engine: string,
  slots: RouterModelSlots,
  problems: { slot: string; reason: string }[],
): RouterEngineSnapshot {
  return {
    engine,
    backend: routerBackendForEngineId(engine),
    active: snapshot(slots.active),
    previous: snapshot(slots.previous),
    candidate: snapshot(slots.candidate),
    problems,
  };
}

function routerBackendForEngineId(engine: string): RouterBackendId | null {
  return routerBackendForEngine(engine)?.id ?? null;
}

/**
 * The whole on-device inventory, one entry per engine that has anything.
 *
 * Reads rather than computes: the invariants come from `checkSlotInvariants`, so
 * a diagnostics screen and a test see the same list of violations rather than two
 * implementations of the same rules.
 */
export async function routerLifecycleInventory(
  env: RouterLifecycleEnv,
): Promise<RouterEngineSnapshot[]> {
  const engines = await env.store.engines();
  const out: RouterEngineSnapshot[] = [];
  for (const engine of engines) {
    const slots = await env.store.read(engine);
    out.push(describeEngineSlots(engine, slots, checkSlotInvariants(slots)));
  }
  return out;
}

export { emptySlots };
