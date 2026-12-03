// There is one app version, and everything that reports one reports it.
//
// WHY THIS TEST EXISTS
//
// `serverInfo.version` in the MCP server was a hand-typed `"0.2.0"` while
// `app.json` said `0.2.0` too — until `app.json` moved and the literal did not.
// Nothing failed. Nothing could have: no assertion anywhere compared the two, so
// the only symptom would have been an MCP client told it was talking to a build
// that had shipped a release earlier.
//
// A version in two places is the same failure mode as two manifest-version
// lists, and it gets the same treatment: one source, and a test that scans for
// anyone who went around it.
//
// THE SCAN IS THE POINT, not the equality check above it. A new literal is how
// this comes back, and a reviewer reading a diff that adds `version: "0.3.0"` to
// some other module has no reason to think twice about it.

import fs from "fs";
import path from "path";

import { LODNARB_APP_VERSION } from "../app-version";
import { readBuildProvenance } from "../provenance";

const MOBILE_ROOT = path.resolve(__dirname, "../../..");
const APP_JSON = path.join(MOBILE_ROOT, "app.json");

const appJson = JSON.parse(fs.readFileSync(APP_JSON, "utf8")) as {
  expo: { version?: string; android?: { versionCode?: number } };
};

describe("the one declared app version", () => {
  it("is what app.json says, read rather than restated", () => {
    expect(LODNARB_APP_VERSION).toBe(appJson.expo.version);
  });

  it("is a version the router compatibility screen can read", () => {
    // `parseAppVersion` in `lib/router-model/version.ts` requires exactly
    // major.minor.patch — a two-component `expo.version` would make every
    // manifest refuse with `vesta-version-unknown`, which is a refusal about
    // LODNARB rather than about the artifact.
    expect(LODNARB_APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is the same field provenance reads off the embedded config", () => {
    // Not the same MECHANISM — provenance reads the config asset inside the APK,
    // which is the right answer for describing an installed build — but the same
    // field, so the two cannot report different versions for one tree.
    expect(readBuildProvenance({ version: appJson.expo.version }).versionName).toBe(
      LODNARB_APP_VERSION,
    );
  });

  it("declares no versionCode beside it", () => {
    // versionCode is the build counter's, advanced by
    // `plugins/build-number.js` at Gradle configuration time. A second number in
    // `app.json` is exactly the failure that design avoids.
    expect(appJson.expo.android?.versionCode).toBeUndefined();
  });
});

describe("nothing else states an app version of its own", () => {
  /** Production sources under `lib/`, tests and the version module excluded. */
  function productionSources(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "__tests__") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
      }
    };
    walk(path.join(MOBILE_ROOT, "lib"));
    walk(path.join(MOBILE_ROOT, "app"));
    walk(path.join(MOBILE_ROOT, "components"));
    return out.filter((file) => !file.endsWith(path.join("build", "app-version.ts")));
  }

  it("finds the sources it claims to be scanning", () => {
    // Without this a renamed directory would turn the scan below into a vacuous
    // pass.
    expect(productionSources().length).toBeGreaterThan(50);
  });

  it("carries no module that hard-codes this build's version string", () => {
    // Scoped to THIS version rather than to any semver, because plenty of
    // legitimate literals are versions of other things — the MCP protocol date,
    // a pinned LiteRT-LM coordinate, a model version in a comment. What must not
    // appear is a second answer to "which LODNARB is this".
    //
    // Two shapes are versions of other things that can coincide with this one
    // and are not answers to that question: a comment, and the GenieX runtime
    // version a QAIRT bundle declares (`runtimeVersion: "0.4.0"`, the bridge's
    // runtime, unrelated to LODNARB 0.4.0).
    const literal = `"${LODNARB_APP_VERSION}"`;
    const statesThisVersion = (line: string) =>
      line.includes(literal) && !/^\s*(\/\/|\*|\/\*)/.test(line) && !/\bruntimeVersion:\s*"/.test(line);
    const offenders = productionSources()
      .filter((file) => fs.readFileSync(file, "utf8").split(/\r?\n/).some(statesThisVersion))
      .map((file) => path.relative(MOBILE_ROOT, file).split(path.sep).join("/"));

    expect(offenders).toEqual([]);
  });
});
