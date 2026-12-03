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
// LODNARB is authoritative for: the manifest shape, and whether this build can
// host what a manifest describes.

import fs from "fs";
import path from "path";

import { parseRouterManifest, describeManifestProblems } from "../manifest";
import { checkCompatibilityAxes, checkManifestCompatibility } from "../compat";
import { host, hostV2 } from "./fixtures";
import { ROUTER_ADMISSION_POLICY_VERSION } from "../../guards/admission-policy";
import { ROUTER_CONTEXT_TEMPLATE_VERSION } from "../../router/context-template";
import { ROUTER_POLICY_VERSION } from "../../router/policy";
import { ROUTER_PROTOCOL_VERSION } from "../../router/protocol";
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

  it("declares a minimum LODNARB version this app actually satisfies", () => {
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
  // coming back into LODNARB would mean the app repo had quietly grown a training
  // pipeline, and the pointer README would stop being true.
  it("keeps docs/router-model to the contract's worked examples, a pointer, and LODNARB's own exports", () => {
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

// ── the v2 worked example ───────────────────────────────────────────────────

const EXAMPLE_V2 = path.join(DOCS, "router-model/examples/vesta-router-2.0.0-exp.1.manifest.json");

describe("docs/router-model/examples/vesta-router-2.0.0-exp.1.manifest.json", () => {
  it("exists where the contract says it does", () => {
    expect(fs.existsSync(EXAMPLE_V2)).toBe(true);
  });

  const textV2 = fs.existsSync(EXAMPLE_V2) ? fs.readFileSync(EXAMPLE_V2, "utf8") : "";

  it("validates", () => {
    const result = parseRouterManifest(textV2);
    if (!result.ok) {
      throw new Error(
        `the documented v2 example is invalid:\n${describeManifestProblems(result.problems)}`,
      );
    }
    expect(result.manifest.manifestVersion).toBe(2);
    expect(result.manifest.status).toBe("experimental");
    expect(result.manifest.runtime.engine).toBe("functiongemma");
  });

  it("is the current envelope, declaring both of the things v2 requires", () => {
    // The two fields a v1 manifest cannot carry, which is why a new release must
    // not be issued as v1. A v2 example missing either would teach exactly the
    // shape the validator refuses.
    const result = parseRouterManifest(textV2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.compatibility.minRouterAdmissionPolicyVersion).toBe(
      ROUTER_ADMISSION_POLICY_VERSION,
    );
    expect(result.manifest.inferenceContract).toEqual({
      systemPromptSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      toolSurfaceSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      routerPolicyVersion: ROUTER_POLICY_VERSION,
      contextTemplateVersion: ROUTER_CONTEXT_TEMPLATE_VERSION,
    });
  });

  it("declares the protocol version a new release must declare", () => {
    // Unlike the v1 example, which predates both bumps and is left alone, a v2
    // example has no excuse: protocol is compared for EQUALITY, so an example
    // declaring anything else would be copied into a manifest no host accepts.
    const result = parseRouterManifest(textV2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.compatibility.requiredRouterProtocolVersion).toBe(
      ROUTER_PROTOCOL_VERSION,
    );
  });

  it("uses the derived filename and the engine's own extension", () => {
    const result = parseRouterManifest(textV2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.artifact.filename).toBe(
      routerArtifactFilename(result.manifest.modelVersion, result.manifest.runtime.engine),
    );
    expect(result.manifest.artifact.filename.endsWith(".litertlm")).toBe(true);
  });

  it("keeps the engine floor's prerelease suffix", () => {
    // `0.9.0-beta` orders BELOW `0.9.0`. An example that dropped the suffix would
    // teach a floor the shipped runtime does not meet.
    const result = parseRouterManifest(textV2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.runtime.minEngineVersion).toBe("0.9.0-beta");
  });

  it("declares a minimum LODNARB version this app actually satisfies", () => {
    // The v1 example above is screened against `app.json` for the same reason,
    // and the v2 example needs it more: it declares 0.3.0, which is the floor
    // the experimental FunctionGemma path was written against. An example that
    // asked for more than this build is an example nobody can activate.
    const appJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../../app.json"), "utf8"),
    ) as { expo: { version: string } };
    const result = parseRouterManifest(textV2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.compatibility.minVestaVersion).toBe("0.3.0");
    // The app-version axis alone, since the inference contract is a placeholder
    // on purpose and is asserted separately below.
    expect(
      checkCompatibilityAxes(
        result.manifest.compatibility,
        hostV2({ vestaVersion: appJson.expo.version }),
      ),
    ).toEqual({ ok: true });
  });

  it("carries no evaluation block, because an experimental build was never promoted", () => {
    const result = parseRouterManifest(textV2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.evaluation).toBeUndefined();
  });

  it("would NOT activate if copied verbatim, and that is deliberate", () => {
    // Every digest in it is a placeholder. The compatibility screen must refuse
    // it on the inference contract — an example that activated as-is would be an
    // example that bypassed the check it exists to demonstrate.
    const result = parseRouterManifest(textV2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const screen = checkManifestCompatibility(result.manifest, hostV2({ vestaVersion: "0.3.0" }));
    expect(screen.ok).toBe(false);
    expect(screen.ok === false && screen.reason).toBe("inference-contract-mismatch");
  });
});
