// Nothing in the lifecycle can carry model output, a prompt, or a user utterance.
//
// WHY THIS IS A TEST AND NOT A CONVENTION
//
// Lifecycle failures reach a Settings row and a diagnostics report - two surfaces
// a person reads and pastes into a bug report. `docs/router-backends.md` §4 keeps
// raw engine output in the host's own debug record precisely so it is never one
// careless render away from a chat bubble, and the lifecycle must not become the
// leak the routing path was careful not to be.
//
// The one place the two could legitimately meet is an activation that failed
// because the engine rejected the artifact. That carries `engineError`, which is
// a RUNTIME diagnostic - "needle_load returned -3", "the LiteRT-LM engine could
// not open ..." - and never a completion. The distinction is enforced by the
// port: `RouterEngineLoader.load` and `.init` take an artifact path and return an
// error string, and there is nowhere for a completion to arrive.
//
// This also holds the property the whole routing lane holds structurally: no
// confidence score, anywhere. On device a fabricated 07:00 arrived at 1.00 and
// was emitted.

import fs from "fs";
import path from "path";

import { activateRouterModel, installRouterModel } from "../lifecycle";
import { DIGEST_NEEDLE, host, manifestText, testEnv } from "./fixtures";

const MODULE_DIR = path.resolve(__dirname, "..");

function moduleSources(): string[] {
  return fs
    .readdirSync(MODULE_DIR)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(MODULE_DIR, name));
}

function codeOf(file: string): string {
  return fs
    .readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
}

describe("the module's surface", () => {
  it("has nowhere to pass a model confidence score", () => {
    for (const file of moduleSources()) {
      expect({ file: path.basename(file), has: codeOf(file).toLowerCase().includes("confidence") }).toEqual(
        { file: path.basename(file), has: false },
      );
    }
  });

  it("never asks a router backend to route anything", () => {
    // The lifecycle installs and activates models. It does not route requests,
    // and an import of the routing path here would mean a Settings action could
    // run a model without anybody asking it to.
    for (const file of moduleSources()) {
      const code = codeOf(file);
      expect({ file: path.basename(file), has: /from\s+"\.\.\/router\/(route|decide|screen|grounding)"/.test(code) }).toEqual(
        { file: path.basename(file), has: false },
      );
    }
  });

  it("imports the router registry only for its static facts", () => {
    // `lib/router/registry.ts` is pure data - labels, engine strings, artifact
    // extensions - and is the one seam between a backend id and a manifest's
    // engine. `lib/router/backends/` pulls in the native transport and must not
    // appear here: the lifecycle reaches the host through its own loader port.
    for (const file of moduleSources()) {
      expect({
        file: path.basename(file),
        has: /from\s+"\.\.\/router\/backends/.test(codeOf(file)),
      }).toEqual({ file: path.basename(file), has: false });
    }
  });
});

describe("what a failure is allowed to say", () => {
  it("carries the runtime's error and nothing that could be a completion", async () => {
    const env = testEnv();
    env.artifacts.put("/tmp/a.bin", { size: 35335380, digest: DIGEST_NEEDLE });
    await installRouterModel(env, {
      backend: "needle3",
      artifactPath: "/tmp/a.bin",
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
    // Every key the detail carries is about a FILE, a MANIFEST, a POINTER or the
    // runtime. There is no `raw`, no `output`, no `text`, no `prompt`.
    expect(Object.keys(result.failure.detail!).sort()).toEqual([
      "engineError",
      "loadStage",
      "modelVersion",
    ]);
    expect(result.failure.detail!.engineError).toBe("needle_load returned -3");
  });
});
