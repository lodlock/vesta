// Manifest parsing, and every way it refuses.
//
// Each case breaks exactly one field of a known-good document, so a failure
// names the rule that broke rather than the first of several problems.

import {
  describeManifestProblems,
  parseRouterManifest,
  validateRouterManifest,
} from "../manifest";
import { DIGEST_A, DIGEST_B, manifestDoc } from "./fixtures";

/** The fields a set of problems complained about. */
function fields(result: ReturnType<typeof validateRouterManifest>): string[] {
  return result.ok ? [] : result.problems.map((p) => p.field);
}

describe("a well-formed manifest", () => {
  it("parses from JSON text", () => {
    const result = parseRouterManifest(JSON.stringify(manifestDoc()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.modelVersion).toBe("1.0.0");
    expect(result.manifest.artifact.sha256).toBe(DIGEST_A);
    expect(result.manifest.compatibility.requiredRouterProtocolVersion).toBe(1);
    expect(result.manifest.evaluation?.metrics.missingSlotExecutionRate).toBe(0);
  });

  it("keeps an absent metric absent rather than defaulting it to zero", () => {
    // LODNARB's rule, and the reason it exists: on a false-positive-rate row, 0
    // reads as perfect. A metric nobody measured must not read as a result.
    const result = validateRouterManifest(manifestDoc());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.evaluation?.metrics).not.toHaveProperty("staleContextMisuseCount");
    expect(result.manifest.evaluation?.metrics.staleContextMisuseCount).toBeUndefined();
  });

  it("carries an explicit null through rather than dropping the field", () => {
    const result = validateRouterManifest(manifestDoc());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.compatibility.maxVestaVersion).toBeNull();
    expect(result.manifest.provenance.parentModelVersion).toBeNull();
  });
});

describe("it is not JSON", () => {
  it("reports that, rather than a field problem", () => {
    const result = parseRouterManifest("{ not json");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0].reason).toContain("not valid JSON");
  });

  it("refuses a JSON array", () => {
    expect(parseRouterManifest("[]").ok).toBe(false);
  });
});

describe("manifestVersion", () => {
  it("refuses an envelope version this build does not know", () => {
    const result = validateRouterManifest(manifestDoc({ manifestVersion: 99 }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0].field).toBe("manifestVersion");
    expect(result.problems[0].reason).toContain("unsupported manifest version 99");
  });

  it("reports the version gate ALONE, with no other complaints", () => {
    // A future document may be perfectly correct under a schema we have not seen.
    // Listing its unfamiliar fields as faults reads as a broken release rather
    // than an old app, which is the wrong thing to tell the user.
    const result = validateRouterManifest({
      manifestVersion: 99,
      somethingEntirelyNew: true,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0].field).toBe("manifestVersion");
  });

  it("refuses a missing or non-integer manifestVersion", () => {
    const missing = manifestDoc();
    delete missing.manifestVersion;
    expect(fields(validateRouterManifest(missing))).toEqual(["manifestVersion"]);
    expect(fields(validateRouterManifest(manifestDoc({ manifestVersion: "1" })))).toEqual([
      "manifestVersion",
    ]);
  });
});

describe("digests", () => {
  it.each([
    ["too short", "0f1e2d3c"],
    ["uppercase", DIGEST_A.toUpperCase()],
    ["padded with whitespace", ` ${DIGEST_A} `],
    ["not hex", "g".repeat(64)],
    ["a number", 12345],
  ])("refuses a sha256 that is %s", (_label, sha256) => {
    const doc = manifestDoc();
    (doc.artifact as Record<string, unknown>).sha256 = sha256;
    const result = validateRouterManifest(doc);
    expect(result.ok).toBe(false);
    expect(fields(result)).toContain("artifact.sha256");
  });

  it("does not normalize an uppercase digest into a pass", () => {
    // Quietly lowercasing it would repair a producer bug on every device that
    // ever reads the file, instead of surfacing it once where it can be fixed.
    const doc = manifestDoc();
    (doc.artifact as Record<string, unknown>).sha256 = DIGEST_A.toUpperCase();
    (doc.evaluation as Record<string, unknown>).evaluatedArtifactSha256 = DIGEST_A.toUpperCase();
    expect(validateRouterManifest(doc).ok).toBe(false);
  });

  it("requires a digest at all", () => {
    const doc = manifestDoc();
    delete (doc.artifact as Record<string, unknown>).sha256;
    expect(fields(validateRouterManifest(doc))).toContain("artifact.sha256");
  });
});

describe("missing required metadata", () => {
  it.each([
    ["modelVersion", "modelVersion"],
    ["status", "status"],
    ["artifact", "artifact"],
    ["runtime", "runtime"],
    ["shape", "shape"],
    ["provenance", "provenance"],
    ["compatibility", "compatibility"],
  ])("refuses a manifest with no %s", (key, field) => {
    const doc = manifestDoc();
    delete doc[key];
    expect(fields(validateRouterManifest(doc))).toContain(field);
  });

  it.each([
    ["runtime", "engine", "runtime.engine"],
    ["runtime", "minEngineVersion", "runtime.minEngineVersion"],
    ["shape", "contextTokens", "shape.contextTokens"],
    ["provenance", "trainingDatasetRevision", "provenance.trainingDatasetRevision"],
    ["provenance", "evalDatasetRevision", "provenance.evalDatasetRevision"],
    ["provenance", "builtAt", "provenance.builtAt"],
    ["compatibility", "minVestaVersion", "compatibility.minVestaVersion"],
    ["compatibility", "requiredRouterProtocolVersion", "compatibility.requiredRouterProtocolVersion"],
    ["compatibility", "toolSchemaVersion", "compatibility.toolSchemaVersion"],
  ])("refuses a manifest whose %s has no %s", (section, key, field) => {
    const doc = manifestDoc();
    delete (doc[section] as Record<string, unknown>)[key];
    expect(fields(validateRouterManifest(doc))).toContain(field);
  });

  it("collects every problem rather than stopping at the first", () => {
    // CI wants the whole list so a release author fixes a manifest in one pass.
    const doc = manifestDoc();
    delete doc.modelVersion;
    delete (doc.runtime as Record<string, unknown>).engine;
    delete (doc.compatibility as Record<string, unknown>).toolSchemaVersion;
    const result = validateRouterManifest(doc);
    expect(result.ok).toBe(false);
    expect(fields(result)).toEqual(
      expect.arrayContaining(["modelVersion", "runtime.engine", "compatibility.toolSchemaVersion"]),
    );
  });

  it("distinguishes an absent nullable field from an explicit null", () => {
    // `null` is an answer — "not applicable". Absent is a producer that forgot.
    const doc = manifestDoc();
    delete (doc.provenance as Record<string, unknown>).parentModelVersion;
    expect(fields(validateRouterManifest(doc))).toContain("provenance.parentModelVersion");
  });
});

describe("version and status must agree", () => {
  it("refuses a stable status on a prerelease version", () => {
    const result = validateRouterManifest(
      manifestDoc({ modelVersion: "1.0.0-rc.1", status: "stable" }),
    );
    expect(fields(result)).toContain("status");
  });

  it("refuses a candidate status on a plain release", () => {
    expect(fields(validateRouterManifest(manifestDoc({ status: "candidate" })))).toContain("status");
  });

  it("accepts a candidate on an rc version", () => {
    const doc = manifestDoc({ modelVersion: "1.1.0-rc.2", status: "candidate" });
    (doc.artifact as Record<string, unknown>).filename = "vesta-router-1.1.0-rc.2.cact";
    expect(validateRouterManifest(doc).ok).toBe(true);
  });

  it("refuses an unreadable model version", () => {
    expect(fields(validateRouterManifest(manifestDoc({ modelVersion: "v1.0" })))).toContain(
      "modelVersion",
    );
  });

  it("refuses a status outside the enum", () => {
    expect(fields(validateRouterManifest(manifestDoc({ status: "released" })))).toContain("status");
  });
});

describe("the promotion invariant", () => {
  it("refuses a stable manifest evaluated on a different artifact", () => {
    // The failure being prevented: evaluate the adapter, promote on that
    // number, quantize afterwards, ship a .cact nobody ran.
    const doc = manifestDoc();
    (doc.evaluation as Record<string, unknown>).evaluatedArtifactSha256 = DIGEST_B;
    const result = validateRouterManifest(doc);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(fields(result)).toContain("evaluation.evaluatedArtifactSha256");
    expect(describeManifestProblems(result.problems)).toContain(
      "must be evaluated on the artifact it ships",
    );
  });

  it("refuses a stable manifest with no evaluation at all", () => {
    const doc = manifestDoc();
    delete doc.evaluation;
    expect(fields(validateRouterManifest(doc))).toContain("evaluation");
  });

  it("allows an experimental build with no evaluation", () => {
    const doc = manifestDoc({ modelVersion: "1.1.0-exp.3", status: "experimental" });
    delete doc.evaluation;
    (doc.artifact as Record<string, unknown>).filename = "vesta-router-1.1.0-exp.3.cact";
    expect(validateRouterManifest(doc).ok).toBe(true);
  });
});

describe("metric ranges", () => {
  it.each([
    ["falsePositiveActionRate", 1.5],
    ["toolSelectionAccuracy", -0.1],
    ["noToolClassificationAccuracy", "high"],
  ])("refuses %s = %p", (key, value) => {
    const doc = manifestDoc();
    ((doc.evaluation as Record<string, unknown>).metrics as Record<string, unknown>)[key] = value;
    expect(fields(validateRouterManifest(doc))).toContain(`evaluation.metrics.${key}`);
  });

  it("refuses a fractional count", () => {
    const doc = manifestDoc();
    ((doc.evaluation as Record<string, unknown>).metrics as Record<string, unknown>)
      .staleContextMisuseCount = 0.5;
    expect(fields(validateRouterManifest(doc))).toContain(
      "evaluation.metrics.staleContextMisuseCount",
    );
  });
});

describe("assorted shape rules", () => {
  it("requires a .cact artifact", () => {
    const doc = manifestDoc();
    (doc.artifact as Record<string, unknown>).filename = "vesta-router-1.0.0.safetensors";
    expect(fields(validateRouterManifest(doc))).toContain("artifact.filename");
  });

  it("requires an ISO-8601 build timestamp", () => {
    const doc = manifestDoc();
    (doc.provenance as Record<string, unknown>).builtAt = "1 October 2026";
    expect(fields(validateRouterManifest(doc))).toContain("provenance.builtAt");
  });

  it("requires a three-part minimum LODNARB version", () => {
    const doc = manifestDoc();
    (doc.compatibility as Record<string, unknown>).minVestaVersion = "0.2";
    expect(fields(validateRouterManifest(doc))).toContain("compatibility.minVestaVersion");
  });
});
