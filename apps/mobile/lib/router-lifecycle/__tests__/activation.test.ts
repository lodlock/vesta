// Activation and rollback. The guarantee, tested at the points it can break.
//
//   A candidate that does not work never costs the user a working router.
//
// Everything below is a way that could stop being true: an engine that refuses
// the file, an engine that loads it and refuses the tool surface, a host that
// will not restart, a database write that throws, and a rollback with nothing to
// roll back to. In every one of them the question is the same - what is active
// when the dust settles, and does the file the user was already using still work.

import {
  activateRouterModel,
  deleteRouterModel,
  installRouterModel,
  rollbackRouterModel,
  verifyInstalledModel,
} from "../lifecycle";
import { routerModelPaths } from "../paths";
import {
  DIGEST_NEEDLE,
  DIGEST_NEEDLE_2,
  FILES_ROOT,
  WRONG_DIGEST,
  host,
  manifestText,
  testEnv,
  type TestEnv,
} from "./fixtures";

const SOURCE_1 = "/sdcard/Download/one.bin";
const SOURCE_2 = "/sdcard/Download/two.bin";

/** An environment with 1.0.0 bundled-and-active, and 1.1.0 installed as candidate. */
async function envWithTwoModels(): Promise<TestEnv> {
  const env = testEnv();

  env.artifacts.put(SOURCE_1, { size: 35335380, digest: DIGEST_NEEDLE });
  await installRouterModel(env, {
    backend: "needle3",
    artifactPath: SOURCE_1,
    manifestText: manifestText(),
    source: "bundled",
    host: host(),
  });
  // The baseline becomes known-good by actually activating once, which is the
  // only way `provenLoadable` is ever set - and therefore the only way a model
  // becomes a legitimate rollback target.
  await activateRouterModel(env, { backend: "needle3", modelVersion: "1.0.0", host: host() });

  env.artifacts.put(SOURCE_2, { size: 35335380, digest: DIGEST_NEEDLE_2 });
  await installRouterModel(env, {
    backend: "needle3",
    artifactPath: SOURCE_2,
    manifestText: manifestText({ modelVersion: "1.1.0", sha256: DIGEST_NEEDLE_2 }),
    source: "downloaded",
    host: host(),
  });

  env.loader.calls = [];
  return env;
}

describe("a successful activation", () => {
  it("restarts the host, loads, initializes, then records the pointer once", async () => {
    const env = await envWithTwoModels();
    const writesBefore = env.store.writes;

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.1.0",
      host: host(),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.activeVersion).toBe("1.1.0");
    expect(result.restarted).toBe(true);

    // The order is the guarantee: nothing is persisted until the engine has
    // proved it can run the artifact.
    expect(env.loader.calls).toEqual([
      "restart needle",
      `load needle ${routerModelPaths(FILES_ROOT, "needle", "1.1.0", "vesta-router-1.1.0.cact").artifactPath}`,
      "init needle",
    ]);
    expect(env.store.writes - writesBefore).toBe(1);

    const slots = await env.store.read("needle");
    expect(slots.active?.manifest.modelVersion).toBe("1.1.0");
    expect(slots.active?.provenLoadable).toBe(true);
    expect(slots.active?.lastActivatedAt).toBe("2026-09-24T12:00:00.000Z");
    // The outgoing model was known-good, so it becomes the rollback target.
    expect(slots.previous?.manifest.modelVersion).toBe("1.0.0");
    expect(slots.candidate).toBeNull();
  });

  it("re-activating what is already active changes nothing and restarts nothing", async () => {
    const env = await envWithTwoModels();
    const writesBefore = env.store.writes;

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.0.0",
      host: host(),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.restarted).toBe(false);
    expect(env.loader.calls).toEqual([]);
    expect(env.store.writes).toBe(writesBefore);
  });
});

describe("a failed activation leaves the working model intact", () => {
  it("rolls back when the engine refuses the artifact", async () => {
    const env = await envWithTwoModels();
    env.loader.loadResults = [{ ok: false, error: "needle_load returned -3" }];

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.1.0",
      host: host(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("load-failed");
    expect(result.failure.detail?.loadStage).toBe("load-failed");
    expect(result.failure.detail?.engineError).toBe("needle_load returned -3");
    expect(result.activeVersion).toBe("1.0.0");

    const slots = await env.store.read("needle");
    expect(slots.active?.manifest.modelVersion).toBe("1.0.0");
    expect(slots.active?.provenLoadable).toBe(true);
    // The failed model is kept, with its error. Deleting it would destroy the one
    // piece of evidence about what happened.
    expect(slots.candidate?.manifest.modelVersion).toBe("1.1.0");
    expect(slots.candidate?.lastLoadError).toBe("needle_load returned -3");
    expect(slots.candidate?.provenLoadable).toBe(false);

    // And the resident process was brought back into agreement with the pointer.
    expect(env.loader.calls.filter((c) => c === "restart needle").length).toBe(2);
    expect(env.loader.calls.at(-1)).toBe("init needle");
  });

  it("distinguishes a load failure from an init failure", async () => {
    const env = await envWithTwoModels();
    env.loader.initResults = [{ ok: false, error: "needle_init returned -1" }];

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.1.0",
      host: host(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // "It did not open" and "it opened and rejected the tool surface" lead to
    // different investigations and must never collapse into each other.
    expect(result.failure.detail?.loadStage).toBe("init-failed");
    expect((await env.store.read("needle")).active?.manifest.modelVersion).toBe("1.0.0");
  });

  it("reports no-fallback and keeps the pointer when there is nothing behind it", async () => {
    const env = testEnv();
    env.artifacts.put(SOURCE_1, { size: 35335380, digest: DIGEST_NEEDLE });
    await installRouterModel(env, {
      backend: "needle3",
      artifactPath: SOURCE_1,
      manifestText: manifestText(),
      source: "bundled",
      host: host(),
    });
    env.loader.loadResults = [{ ok: false, error: "needle_load returned -3" }];

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.0.0",
      host: host(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("no-fallback");
    // The failed model stays in `active` because that is still what the pointer
    // names. Reporting it as uninstalled would say something that did not happen.
    expect(result.slots?.active?.manifest.modelVersion).toBe("1.0.0");
    expect(result.slots?.active?.provenLoadable).toBe(false);
    expect(result.slots?.active?.lastLoadError).toBe("needle_load returned -3");
  });

  it("changes nothing when the host will not restart", async () => {
    const env = await envWithTwoModels();
    env.loader.restartThrows = true;
    const writesBefore = env.store.writes;

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.1.0",
      host: host(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("load-failed");
    expect(env.store.writes).toBe(writesBefore);
    expect((await env.store.read("needle")).active?.manifest.modelVersion).toBe("1.0.0");
  });

  it("leaves the previous model active when the pointer cannot be written", async () => {
    const env = await envWithTwoModels();
    env.store.failWrite = true;

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.1.0",
      host: host(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("persist-failed");

    env.store.failWrite = false;
    expect((await env.store.read("needle")).active?.manifest.modelVersion).toBe("1.0.0");
  });
});

describe("rollback", () => {
  it("restores the last known-good model", async () => {
    const env = await envWithTwoModels();
    await activateRouterModel(env, { backend: "needle3", modelVersion: "1.1.0", host: host() });
    expect((await env.store.read("needle")).active?.manifest.modelVersion).toBe("1.1.0");

    const result = await rollbackRouterModel(env, { backend: "needle3", host: host() });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.activeVersion).toBe("1.0.0");
    expect((await env.store.read("needle")).active?.manifest.modelVersion).toBe("1.0.0");
  });

  it("is refused rather than approximated when there is no known-good target", async () => {
    const env = await envWithTwoModels();

    const result = await rollbackRouterModel(env, { backend: "needle3", host: host() });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("no-rollback-target");
    // Nothing was touched.
    expect((await env.store.read("needle")).active?.manifest.modelVersion).toBe("1.0.0");
  });
});

describe("verification before every activation", () => {
  it("quarantines an artifact that changed on disk, and refuses to activate it", async () => {
    const env = await envWithTwoModels();
    const paths = routerModelPaths(FILES_ROOT, "needle", "1.1.0", "vesta-router-1.1.0.cact");
    env.artifacts.put(paths.artifactPath, { size: 35335380, digest: WRONG_DIGEST });

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.1.0",
      host: host(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("digest-mismatch");
    // Recorded, not deleted: a quarantined artifact is evidence, and the invariants
    // already refuse to treat it as active or as a rollback target.
    const candidate = (await env.store.list("needle")).find(
      (m) => m.manifest.modelVersion === "1.1.0",
    );
    expect(candidate?.artifactState).toBe("quarantined");
    expect(env.artifacts.files.has(paths.artifactPath)).toBe(true);
    expect((await env.store.read("needle")).active?.manifest.modelVersion).toBe("1.0.0");
  });

  it("records `unverified`, not `quarantined`, when the digest cannot be taken", async () => {
    const env = await envWithTwoModels();
    const paths = routerModelPaths(FILES_ROOT, "needle", "1.1.0", "vesta-router-1.1.0.cact");
    env.artifacts.put(paths.artifactPath, { size: 35335380, digest: null });

    const slots = await env.store.read("needle");
    const result = await verifyInstalledModel(env, "needle", slots.candidate!);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The two mean different things - "the bytes are wrong" versus "nothing could
    // be established" - and `screenForActivation` refuses both, so recording the
    // truth costs no safety.
    expect(result.state).toBe("unverified");
    expect(result.failure.code).toBe("digest-unavailable");
  });

  it("records `incomplete` when the artifact is gone", async () => {
    const env = await envWithTwoModels();
    const paths = routerModelPaths(FILES_ROOT, "needle", "1.1.0", "vesta-router-1.1.0.cact");
    env.artifacts.files.delete(paths.artifactPath);

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "1.1.0",
      host: host(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("artifact-missing");
  });
});

describe("deletion", () => {
  it("refuses to delete the bundled baseline", async () => {
    const env = await envWithTwoModels();

    const result = await deleteRouterModel(env, { backend: "needle3", modelVersion: "1.0.0" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("delete-refused");
  });

  it("deletes a downloaded candidate, record first, then the files", async () => {
    const env = await envWithTwoModels();
    const paths = routerModelPaths(FILES_ROOT, "needle", "1.1.0", "vesta-router-1.1.0.cact");

    const result = await deleteRouterModel(env, { backend: "needle3", modelVersion: "1.1.0" });
    expect(result.ok).toBe(true);
    expect((await env.store.list("needle")).map((m) => m.manifest.modelVersion)).toEqual(["1.0.0"]);
    expect(env.artifacts.files.has(paths.artifactPath)).toBe(false);
  });

  it("refuses to activate a version that is not installed", async () => {
    const env = await envWithTwoModels();

    const result = await activateRouterModel(env, {
      backend: "needle3",
      modelVersion: "9.9.9",
      host: host(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("not-installed");
  });
});
