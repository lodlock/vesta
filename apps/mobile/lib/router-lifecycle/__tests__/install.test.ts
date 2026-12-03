// Installing a candidate: what is accepted, and everything that is refused.
//
// Each case breaks exactly ONE thing about an otherwise valid install, so a
// failure names the rule that caught it rather than the first of six problems in
// a hand-typed document.
//
// The direction under test throughout is REFUSAL. The cost of a wrong refusal is
// that the user keeps the router they already had; the cost of a wrong acceptance
// is an unverified artifact loaded into a resident process that has no unload.

import { installRouterModel } from "../lifecycle";
import { routerModelPaths } from "../paths";
import {
  DIGEST_GEMMA,
  DIGEST_NEEDLE,
  FILES_ROOT,
  WRONG_DIGEST,
  host,
  manifestText,
  stageSource,
  testEnv,
  type TestEnv,
} from "./fixtures";

const SOURCE = "/sdcard/Download/router-candidate.bin";

function install(env: TestEnv, overrides: Partial<Parameters<typeof installRouterModel>[1]> = {}) {
  return installRouterModel(env, {
    backend: "needle3",
    artifactPath: SOURCE,
    manifestText: manifestText(),
    source: "downloaded",
    host: host(),
    ...overrides,
  });
}

describe("a valid candidate installs", () => {
  it("stages, verifies, promotes and records it as the candidate", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);

    const result = await install(env);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const paths = routerModelPaths(FILES_ROOT, "needle", "1.0.0", "vesta-router-1.0.0.cact");
    expect(result.installed.filePath).toBe(paths.artifactPath);
    expect(result.installed.artifactState).toBe("verified");
    // Verified is not the same as known-good. Nothing has asked the engine.
    expect(result.installed.provenLoadable).toBe(false);
    expect(result.slots.candidate?.manifest.modelVersion).toBe("1.0.0");
    expect(result.slots.active).toBeNull();

    // The artifact is where the layout says and the staging file is gone.
    expect(env.artifacts.files.has(paths.artifactPath)).toBe(true);
    expect(env.artifacts.files.has(paths.stagingPath)).toBe(false);
    // The manifest travelled with it, as the text that validated.
    expect(JSON.parse(env.artifacts.files.get(paths.manifestPath)!.text!)).toEqual(
      JSON.parse(manifestText()),
    );
  });

  it("writes nothing into models/ before the digest matches", async () => {
    const env = testEnv();
    stageSource(env, SOURCE, { digest: WRONG_DIGEST });

    await install(env);

    const underModels = [...env.artifacts.files.keys()].filter((p) => p.includes("/models/"));
    expect(underModels).toEqual([]);
  });

  it("installs a bundled baseline straight into the active slot", async () => {
    // The baseline is the offline floor. There is nothing for it to be a
    // candidate TO, and leaving it as a candidate would mean a fresh install had
    // no active router model at all.
    const env = testEnv();
    stageSource(env, SOURCE);

    const result = await install(env, { source: "bundled" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slots.active?.manifest.modelVersion).toBe("1.0.0");
    expect(result.slots.candidate).toBeNull();
  });
});

describe("integrity", () => {
  it("refuses a digest that does not match, naming both", async () => {
    const env = testEnv();
    stageSource(env, SOURCE, { digest: WRONG_DIGEST });

    const result = await install(env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("digest-mismatch");
    expect(result.failure.detail?.expectedSha256).toBe(DIGEST_NEEDLE);
    expect(result.failure.detail?.actualSha256).toBe(WRONG_DIGEST);
  });

  it("removes the staged copy when the digest does not match", async () => {
    const env = testEnv();
    stageSource(env, SOURCE, { digest: WRONG_DIGEST });
    const paths = routerModelPaths(FILES_ROOT, "needle", "1.0.0", "vesta-router-1.0.0.cact");

    await install(env);
    expect(env.artifacts.files.has(paths.stagingPath)).toBe(false);
  });

  it("refuses when the device cannot hash at all", async () => {
    // Null is a third answer and is never read as a pass. A device that can
    // establish nothing about the bytes does not get to load them.
    const env = testEnv();
    stageSource(env, SOURCE, { digest: null });

    const result = await install(env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("digest-unavailable");
  });

  it("refuses a length that disagrees with the manifest, before hashing", async () => {
    const env = testEnv();
    stageSource(env, SOURCE, { size: 17 });

    const result = await install(env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("artifact-size-mismatch");
    expect(result.failure.detail?.actualBytes).toBe(17);
    // Nothing was copied and nothing was hashed: a truncated transfer is answered
    // in milliseconds rather than after hashing 34 MB of it.
    expect(env.artifacts.ops.some((op) => op.startsWith("copy"))).toBe(false);
    expect(env.artifacts.ops.some((op) => op.startsWith("sha256"))).toBe(false);
  });

  it("refuses when there is nothing at the source path", async () => {
    const env = testEnv();

    const result = await install(env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("artifact-missing");
  });
});

describe("the manifest", () => {
  it("refuses a document that does not validate, and lists every problem", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);
    const broken = JSON.parse(manifestText());
    delete broken.shape.architecture;
    broken.artifact.sha256 = "NOT-A-DIGEST";

    const result = await install(env, { manifestText: JSON.stringify(broken) });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("manifest-invalid");
    const fields = result.failure.detail!.manifestProblems!.map((p) => p.field);
    expect(fields).toEqual(expect.arrayContaining(["shape.architecture", "artifact.sha256"]));
  });

  it("refuses a stable release whose evaluated digest is a different file", async () => {
    // The specific failure being prevented: evaluate the adapter checkpoint,
    // promote on that number, quantize afterwards, ship an artifact nobody ran.
    const env = testEnv();
    stageSource(env, SOURCE);

    const result = await install(env, {
      manifestText: manifestText({ evaluatedSha256: WRONG_DIGEST }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("manifest-invalid");
    expect(result.failure.detail!.manifestProblems!.map((p) => p.field)).toContain(
      "evaluation.evaluatedArtifactSha256",
    );
  });

  it("refuses a manifest built for another engine, even on a build that hosts both", async () => {
    // `checkManifestCompatibility` alone would ADMIT this: the host does host
    // functiongemma. The install refuses it because the BACKEND the caller named
    // is not the one the manifest is bound to.
    const env = testEnv();
    stageSource(env, SOURCE, { digest: DIGEST_GEMMA });

    const result = await install(env, {
      manifestText: manifestText({ engine: "functiongemma" }),
      host: host(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("engine-mismatch");
    expect(result.failure.detail?.requestedEngine).toBe("needle");
    expect(result.failure.detail?.manifestEngine).toBe("functiongemma");
  });

  it("refuses an unreadable manifest file distinctly from an invalid one", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);

    const result = await installRouterModel(env, {
      backend: "needle3",
      artifactPath: SOURCE,
      manifestPath: "/sdcard/Download/nothing-here.json",
      source: "downloaded",
      host: host(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("manifest-unreadable");
  });
});

describe("compatibility", () => {
  it("refuses a router protocol this build does not speak", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);

    const result = await install(env, {
      manifestText: manifestText({ requiredRouterProtocolVersion: 99 }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("incompatible");
    expect(result.failure.detail?.compatRefusal).toBe("protocol-unsupported");
  });

  it("refuses a tool schema this build cannot dispatch", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);

    const result = await install(env, { manifestText: manifestText({ toolSchemaVersion: 3 }) });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("incompatible");
    expect(result.failure.detail?.compatRefusal).toBe("tool-schema-unsupported");
  });

  it("refuses a model that needs a newer LODNARB", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);

    const result = await install(env, { manifestText: manifestText({ minVestaVersion: "9.0.0" }) });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.detail?.compatRefusal).toBe("vesta-too-old");
  });

  it("screens compatibility before copying a single byte", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);

    await install(env, { manifestText: manifestText({ toolSchemaVersion: 3 }) });
    expect(env.artifacts.ops.some((op) => op.startsWith("copy"))).toBe(false);
  });
});

describe("re-installation and storage faults", () => {
  it("refuses a version already installed for that engine", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);
    await install(env);
    stageSource(env, SOURCE);

    const again = await install(env);
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.failure.code).toBe("already-installed");
  });

  it("reports a failed file operation as storage-failed and leaves nothing behind", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);
    const paths = routerModelPaths(FILES_ROOT, "needle", "1.0.0", "vesta-router-1.0.0.cact");
    env.artifacts.failures.push({ op: "move", path: paths.artifactPath, message: "ENOSPC" });

    const result = await install(env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("storage-failed");
    expect(result.failure.message).toContain("ENOSPC");
    expect(env.artifacts.files.has(paths.stagingPath)).toBe(false);
    expect(env.artifacts.files.has(paths.artifactPath)).toBe(false);
    expect(await env.store.list("needle")).toEqual([]);
  });

  it("reports a failed record as persist-failed", async () => {
    const env = testEnv();
    stageSource(env, SOURCE);
    env.store.failWrite = true;

    const result = await install(env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("persist-failed");
  });
});
