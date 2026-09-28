// Two engines, two artifacts, one lifecycle.
//
// THE PROPERTY UNDER TEST
//
// Needle and FunctionGemma each get their own active model, their own rollback
// target and their own candidate, through the SAME code - no per-engine install
// path, no per-engine activation, no per-engine slot rules.
//
// The failure this rules out is specific and would be invisible: with one global
// active pointer, installing a FunctionGemma model would silently deactivate the
// Needle one, and selecting Needle again in Settings would point it at whatever
// the pointer now said. A single-engine test suite cannot see that at all - both
// engines' slots look correct in isolation, and the damage only appears when both
// exist.
//
// The second property is that a build hosting BOTH engines still refuses an
// artifact offered through the wrong backend. That is the case a naive engine
// check passes: the host does host functiongemma, so a host-level compatibility
// screen has no reason to object.

import { activateRouterModel, installRouterModel, routerLifecycleInventory } from "../lifecycle";
import { routerModelPaths } from "../paths";
import {
  DIGEST_GEMMA,
  DIGEST_NEEDLE,
  DIGEST_NEEDLE_2,
  FILES_ROOT,
  host,
  manifestText,
  testEnv,
} from "./fixtures";

const NEEDLE_SOURCE = "/sdcard/Download/needle.bin";
const GEMMA_SOURCE = "/sdcard/Download/gemma.bin";

describe("both backends install and activate through the same lifecycle", () => {
  it("keeps one active model per engine, at different paths", async () => {
    const env = testEnv();
    env.artifacts.put(NEEDLE_SOURCE, { size: 35335380, digest: DIGEST_NEEDLE });
    env.artifacts.put(GEMMA_SOURCE, { size: 35335380, digest: DIGEST_GEMMA });

    const needle = await installRouterModel(env, {
      backend: "needle3",
      artifactPath: NEEDLE_SOURCE,
      manifestText: manifestText({ engine: "needle" }),
      source: "bundled",
      host: host(),
    });
    const gemma = await installRouterModel(env, {
      backend: "functiongemma",
      artifactPath: GEMMA_SOURCE,
      manifestText: manifestText({ engine: "functiongemma" }),
      source: "bundled",
      host: host(),
    });

    expect(needle.ok).toBe(true);
    expect(gemma.ok).toBe(true);
    if (!needle.ok || !gemma.ok) return;

    // Same model version, different engines, different files. A layout keyed on
    // version alone would have had them overwrite each other.
    expect(needle.installed.manifest.modelVersion).toBe("1.0.0");
    expect(gemma.installed.manifest.modelVersion).toBe("1.0.0");
    expect(needle.installed.filePath).toBe(
      routerModelPaths(FILES_ROOT, "needle", "1.0.0", "vesta-router-1.0.0.cact").artifactPath,
    );
    expect(gemma.installed.filePath).toBe(
      routerModelPaths(FILES_ROOT, "functiongemma", "1.0.0", "vesta-router-1.0.0.litertlm").artifactPath,
    );
    expect(needle.installed.filePath).not.toBe(gemma.installed.filePath);

    await activateRouterModel(env, { backend: "needle3", modelVersion: "1.0.0", host: host() });
    await activateRouterModel(env, { backend: "functiongemma", modelVersion: "1.0.0", host: host() });

    expect((await env.store.read("needle")).active?.filePath).toBe(needle.installed.filePath);
    expect((await env.store.read("functiongemma")).active?.filePath).toBe(gemma.installed.filePath);
  });

  it("an activation on one engine does not disturb the other", async () => {
    const env = testEnv();
    env.artifacts.put(NEEDLE_SOURCE, { size: 35335380, digest: DIGEST_NEEDLE });
    env.artifacts.put(GEMMA_SOURCE, { size: 35335380, digest: DIGEST_GEMMA });
    await installRouterModel(env, {
      backend: "needle3",
      artifactPath: NEEDLE_SOURCE,
      manifestText: manifestText({ engine: "needle" }),
      source: "bundled",
      host: host(),
    });
    await installRouterModel(env, {
      backend: "functiongemma",
      artifactPath: GEMMA_SOURCE,
      manifestText: manifestText({ engine: "functiongemma" }),
      source: "bundled",
      host: host(),
    });
    await activateRouterModel(env, { backend: "functiongemma", modelVersion: "1.0.0", host: host() });

    // A second Needle model arrives and takes over. FunctionGemma's slots must be
    // untouched - including its candidate slot, which a shared inventory would
    // have had this write into.
    env.artifacts.put(NEEDLE_SOURCE, { size: 35335380, digest: DIGEST_NEEDLE_2 });
    await installRouterModel(env, {
      backend: "needle3",
      artifactPath: NEEDLE_SOURCE,
      manifestText: manifestText({ engine: "needle", modelVersion: "1.1.0", sha256: DIGEST_NEEDLE_2 }),
      source: "downloaded",
      host: host(),
    });
    await activateRouterModel(env, { backend: "needle3", modelVersion: "1.0.0", host: host() });
    await activateRouterModel(env, { backend: "needle3", modelVersion: "1.1.0", host: host() });

    const needleSlots = await env.store.read("needle");
    const gemmaSlots = await env.store.read("functiongemma");
    expect(needleSlots.active?.manifest.modelVersion).toBe("1.1.0");
    expect(needleSlots.previous?.manifest.modelVersion).toBe("1.0.0");
    expect(gemmaSlots.active?.manifest.modelVersion).toBe("1.0.0");
    expect(gemmaSlots.previous).toBeNull();
    expect(gemmaSlots.candidate).toBeNull();
  });

  it("refuses a FunctionGemma artifact offered through the Needle backend", async () => {
    // The host hosts both, so a host-level engine check has nothing to object to.
    // The install refuses it on the BACKEND the caller named.
    const env = testEnv();
    env.artifacts.put(GEMMA_SOURCE, { size: 35335380, digest: DIGEST_GEMMA });

    const result = await installRouterModel(env, {
      backend: "needle3",
      artifactPath: GEMMA_SOURCE,
      manifestText: manifestText({ engine: "functiongemma" }),
      source: "downloaded",
      host: host(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("engine-mismatch");
    expect(await env.store.list("needle")).toEqual([]);
  });

  it("refuses either engine's artifact on a build that does not host it", async () => {
    const env = testEnv();
    env.artifacts.put(GEMMA_SOURCE, { size: 35335380, digest: DIGEST_GEMMA });
    const needleOnly = host({ engines: [{ name: "needle", version: "3.0.0" }] });

    const result = await installRouterModel(env, {
      backend: "functiongemma",
      artifactPath: GEMMA_SOURCE,
      manifestText: manifestText({ engine: "functiongemma" }),
      source: "downloaded",
      host: needleOnly,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("incompatible");
    expect(result.failure.detail?.compatRefusal).toBe("engine-mismatch");
  });
});

describe("the inventory reports both engines", () => {
  it("lists each engine's slots with its backend id, and no invariant violations", async () => {
    const env = testEnv();
    env.artifacts.put(NEEDLE_SOURCE, { size: 35335380, digest: DIGEST_NEEDLE });
    env.artifacts.put(GEMMA_SOURCE, { size: 35335380, digest: DIGEST_GEMMA });
    await installRouterModel(env, {
      backend: "needle3",
      artifactPath: NEEDLE_SOURCE,
      manifestText: manifestText({ engine: "needle" }),
      source: "bundled",
      host: host(),
    });
    await installRouterModel(env, {
      backend: "functiongemma",
      artifactPath: GEMMA_SOURCE,
      manifestText: manifestText({ engine: "functiongemma" }),
      source: "bundled",
      host: host(),
    });
    await activateRouterModel(env, { backend: "needle3", modelVersion: "1.0.0", host: host() });
    await activateRouterModel(env, { backend: "functiongemma", modelVersion: "1.0.0", host: host() });

    const inventory = await routerLifecycleInventory(env);
    expect(inventory.map((e) => [e.engine, e.backend])).toEqual([
      ["functiongemma", "functiongemma"],
      ["needle", "needle3"],
    ]);
    for (const entry of inventory) {
      expect(entry.problems).toEqual([]);
      expect(entry.active?.artifactState).toBe("verified");
      expect(entry.active?.provenLoadable).toBe(true);
    }
  });
});
