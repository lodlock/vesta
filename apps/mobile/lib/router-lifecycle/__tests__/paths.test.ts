// The on-device layout, and the two things it must never do.
//
// 1. NAME AN ARTIFACT. The spike read one fixed `needle3.cact`;
//    `docs/router-model-contract.md` §6 exists because production does not. The
//    basename comes from the manifest, always, for every engine.
// 2. LET A MANIFEST CHOOSE A DIRECTORY. `modelVersion` and `engine` are read out
//    of a document that can arrive over the network, and a failed install deletes
//    directories it derived from them.

import fs from "fs";
import path from "path";

import { routerDownloadsDir, routerModelPaths, routerModelsDir } from "../paths";

const ROOT = "/data/user/0/com.postcog.lodnarb/files";

describe("the layout", () => {
  it("puts an engine's models under its own directory", () => {
    const needle = routerModelPaths(ROOT, "needle", "1.0.0", "vesta-router-1.0.0.cact");
    const gemma = routerModelPaths(ROOT, "functiongemma", "1.0.0", "vesta-router-1.0.0.litertlm");

    expect(needle.modelDir).toBe(`${ROOT}/router/needle/models/1.0.0`);
    expect(gemma.modelDir).toBe(`${ROOT}/router/functiongemma/models/1.0.0`);
    expect(needle.artifactPath).toBe(`${ROOT}/router/needle/models/1.0.0/vesta-router-1.0.0.cact`);
    expect(needle.manifestPath).toBe(`${ROOT}/router/needle/models/1.0.0/manifest.json`);
  });

  it("stages outside models/, so an unverified byte is never written where a working model lives", () => {
    const paths = routerModelPaths(ROOT, "needle", "1.1.0", "vesta-router-1.1.0.cact");
    expect(paths.stagingPath).toBe(`${ROOT}/router/needle/downloads/1.1.0.part`);
    expect(paths.stagingPath).not.toContain("/models/");
  });

  it("tolerates a trailing slash on the root", () => {
    const paths = routerModelPaths(`${ROOT}/`, "needle", "1.0.0", "a.cact");
    expect(paths.artifactPath).toBe(`${ROOT}/router/needle/models/1.0.0/a.cact`);
  });

  it("exposes the two directories a listing or a cleanup would walk", () => {
    expect(routerModelsDir(ROOT, "needle")).toBe(`${ROOT}/router/needle/models`);
    expect(routerDownloadsDir(ROOT, "needle")).toBe(`${ROOT}/router/needle/downloads`);
  });
});

describe("a manifest cannot choose a directory", () => {
  it.each([
    ["../../../databases", "1.0.0", "a.cact"],
    ["needle", "../../../databases", "a.cact"],
    ["needle", "1.0.0", "../../../lodnarb.db"],
    ["needle", "1.0.0", "sub/dir/a.cact"],
    ["needle", "", "a.cact"],
  ])("refuses engine=%p version=%p filename=%p", (engine, version, filename) => {
    expect(() => routerModelPaths(ROOT, engine, version, filename)).toThrow();
  });
});

describe("no model filename is hard-coded, for any engine", () => {
  it("names no artifact and no extension anywhere in the module", () => {
    // The whole `lib/router-lifecycle/` module, not just paths.ts: the point is
    // that LODNARB carries no router model filename at all. `.cact` and
    // `.litertlm` live in ONE place - `lib/router/registry.ts` - as a FORMAT
    // derived from the declared engine, and the filename is derived from the
    // version by `routerArtifactFilename()`.
    const dir = path.resolve(__dirname, "..");
    const forbidden = [".cact", ".litertlm", "needle3.cact", "tiny_garden"];
    const offenders: string[] = [];

    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".ts")) continue;
      const source = fs.readFileSync(path.join(dir, entry), "utf8");
      // Comments name the formats on purpose, explaining why they are not here.
      const code = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n");
      for (const needle of forbidden) {
        if (code.includes(needle)) offenders.push(`${entry}: ${needle}`);
      }
    }

    expect(offenders).toEqual([]);
  });
});
