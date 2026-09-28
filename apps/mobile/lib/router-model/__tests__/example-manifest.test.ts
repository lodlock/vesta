// The documented example manifest and the validator cannot drift apart.
//
// A worked example in a contract document is the thing a release author copies.
// If it stops being valid, or stops describing what the validator actually
// accepts, it teaches the wrong shape to everyone who uses it — and nothing
// else in the repository would notice.
//
// The CORPORA are not checked here, because they are not in this repository.
// Training data, eval data and the tool schemas live in `vesta-router`
// (https://github.com/lodlock/vesta-router) and are validated by that repo's
// own fast CI tier — `python -m vesta_router validate`. What stays here is what
// Vesta is authoritative for: the manifest shape, and whether this build can
// host what a manifest describes.

import fs from "fs";
import path from "path";

import { parseRouterManifest, describeManifestProblems } from "../manifest";
import { checkManifestCompatibility } from "../compat";
import { host } from "./fixtures";
import { routerArtifactFilename } from "../version";

const DOCS = path.resolve(__dirname, "../../../../../docs");
const EXAMPLE = path.join(DOCS, "router-model/examples/vesta-router-1.0.0.manifest.json");

describe("docs/router-model/examples/vesta-router-1.0.0.manifest.json", () => {
  it("exists where the contract says it does", () => {
    // Without this every assertion below would pass vacuously if the file moved.
    expect(fs.existsSync(EXAMPLE)).toBe(true);
  });

  const text = fs.existsSync(EXAMPLE) ? fs.readFileSync(EXAMPLE, "utf8") : "";

  it("validates", () => {
    const result = parseRouterManifest(text);
    if (!result.ok) {
      throw new Error(`the documented example is invalid:\n${describeManifestProblems(result.problems)}`);
    }
    expect(result.manifest.modelVersion).toBe("1.0.0");
    expect(result.manifest.status).toBe("stable");
  });

  it("uses the derived filename rather than a hand-typed one", () => {
    const result = parseRouterManifest(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.artifact.filename).toBe(
      routerArtifactFilename(result.manifest.modelVersion, result.manifest.runtime.engine),
    );
    // The spike's permanently ambiguous path, which the versioned layout replaces.
    expect(result.manifest.artifact.filename).not.toBe("needle3.cact");
  });

  it("satisfies the promotion invariant it is an example of", () => {
    const result = parseRouterManifest(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.evaluation?.evaluatedArtifactSha256).toBe(result.manifest.artifact.sha256);
  });

  it("targets the tool schema version the router repo actually trains against", () => {
    // v1 was the spike's four toy tools and is frozen. An example on that
    // surface would teach the wrong shape to everyone who copies it — and two
    // of its tools exist in no dispatcher.
    const result = parseRouterManifest(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.compatibility.toolSchemaVersion).toBe(2);
  });

  it("is compatible with the build this repository currently is", () => {
    const result = parseRouterManifest(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(checkManifestCompatibility(result.manifest, host())).toEqual({ ok: true });
  });

  it("declares a minimum Vesta version this app actually satisfies", () => {
    // The example claims minVestaVersion 0.2.0. If app.json moves below that —
    // or the field is edited without thinking — the example stops being a
    // working one.
    const appJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../../app.json"), "utf8"),
    ) as { expo: { version: string } };
    const result = parseRouterManifest(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      checkManifestCompatibility(result.manifest, host({ vestaVersion: appJson.expo.version })),
    ).toEqual({ ok: true });
  });
});

describe("the corpora are not in this repository", () => {
  // The repository split, asserted rather than trusted. Training and eval data
  // coming back into Vesta would mean the app repo had quietly grown a training
  // pipeline, and the pointer README would stop being true.
  it("keeps docs/router-model to the contract's worked examples, a pointer, and Vesta's own exports", () => {
    // `tool-surface/` is the third allowed entry and is not data coming back:
    // it is `lib/tools/tool-registry.ts` serialized by this build, frozen by
    // `lib/router-lifecycle/__tests__/tool-surface-freeze.test.ts`. It lives
    // here because `vesta-router` consumes it INSTEAD of hand-maintaining a
    // second copy of the tool descriptions, which are model input.
    const entries = fs.readdirSync(path.join(DOCS, "router-model"));
    expect(entries.sort()).toEqual(["README.md", "examples", "tool-surface"]);
  });

  it("holds no JSONL corpus anywhere in docs/", () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".jsonl")) found.push(path.relative(DOCS, full));
      }
    };
    walk(DOCS);
    expect(found).toEqual([]);
  });
});
