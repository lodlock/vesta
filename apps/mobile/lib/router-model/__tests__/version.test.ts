// The version scheme's whole value is that the string answers two questions on
// its own: newer-or-older, and stable-or-not. These tests are that claim.

import {
  compareModelVersions,
  isNewerModelVersion,
  parseAppVersion,
  parseModelVersion,
  routerArtifactFilename,
  statusImpliedByVersion,
  statusMatchesVersion,
} from "../version";

describe("parseModelVersion", () => {
  it("reads a release", () => {
    expect(parseModelVersion("1.2.3")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: null,
      raw: "1.2.3",
    });
  });

  it("reads both prerelease tags", () => {
    expect(parseModelVersion("1.2.0-rc.4")?.prerelease).toEqual({ tag: "rc", ordinal: 4 });
    expect(parseModelVersion("1.2.0-exp.7")?.prerelease).toEqual({ tag: "exp", ordinal: 7 });
  });

  it.each([
    ["v1.2.3", "a leading v"],
    ["1.2", "a two-part version"],
    ["1.2.3.4", "a four-part version"],
    ["1.2.3-beta.1", "a prerelease tag the scheme does not define"],
    ["1.2.3-rc", "an rc with no ordinal"],
    ["1.2.3+build5", "a build suffix"],
    [" 1.2.3 ", "surrounding whitespace"],
    ["", "an empty string"],
  ])("refuses %s (%s)", (raw) => {
    expect(parseModelVersion(raw)).toBeNull();
  });

  it("refuses a non-string", () => {
    expect(parseModelVersion(null)).toBeNull();
    expect(parseModelVersion(undefined)).toBeNull();
  });
});

describe("ordering", () => {
  // The documented chain, asserted as a chain rather than as isolated pairs:
  // a comparator can get every adjacent pair right and still not be an order.
  const ascending = ["1.2.0-exp.1", "1.2.0-exp.2", "1.2.0-rc.1", "1.2.0-rc.2", "1.2.0", "1.2.1", "1.3.0", "2.0.0"];

  it("sorts the documented chain", () => {
    const shuffled = [...ascending].reverse();
    const sorted = shuffled
      .map((raw) => parseModelVersion(raw)!)
      .sort(compareModelVersions)
      .map((v) => v.raw);
    expect(sorted).toEqual(ascending);
  });

  it("puts a prerelease before the release it is a candidate for", () => {
    expect(isNewerModelVersion("1.2.0", "1.2.0-rc.3")).toBe(true);
    expect(isNewerModelVersion("1.2.0-rc.3", "1.2.0")).toBe(false);
  });

  it("treats the same version as not newer", () => {
    expect(isNewerModelVersion("1.2.0", "1.2.0")).toBe(false);
  });

  it("answers NO when either side is unreadable", () => {
    // An update is an action on the user's device. "I could not read one of
    // these versions" is not a reason to take it.
    expect(isNewerModelVersion("9.9.9-beta.1", "1.0.0")).toBe(false);
    expect(isNewerModelVersion("9.9.9", "not-a-version")).toBe(false);
    expect(isNewerModelVersion("9.9.9", null)).toBe(false);
  });
});

describe("status agrees with the version shape", () => {
  it("derives the status a version implies", () => {
    expect(statusImpliedByVersion(parseModelVersion("1.0.0")!)).toBe("stable");
    expect(statusImpliedByVersion(parseModelVersion("1.0.0-rc.1")!)).toBe("candidate");
    expect(statusImpliedByVersion(parseModelVersion("1.0.0-exp.1")!)).toBe("experimental");
  });

  it("refuses a stable status on a prerelease and vice versa", () => {
    expect(statusMatchesVersion("stable", parseModelVersion("1.0.0-rc.1")!)).toBe(false);
    expect(statusMatchesVersion("candidate", parseModelVersion("1.0.0")!)).toBe(false);
    expect(statusMatchesVersion("experimental", parseModelVersion("1.0.0-rc.1")!)).toBe(false);
  });

  it("accepts the terminal labels on any shape", () => {
    // rejected and superseded are applied to a finished build after the fact,
    // so they say nothing about how it was versioned.
    for (const raw of ["1.0.0", "1.0.0-rc.1", "1.0.0-exp.1"]) {
      expect(statusMatchesVersion("rejected", parseModelVersion(raw)!)).toBe(true);
      expect(statusMatchesVersion("superseded", parseModelVersion(raw)!)).toBe(true);
    }
  });
});

describe("filenames are derived, never authoritative", () => {
  it("builds the canonical name from the version and the engine", () => {
    expect(routerArtifactFilename("1.2.0", "needle")).toBe("vesta-router-1.2.0.cact");
    expect(routerArtifactFilename("1.2.0-rc.1", "needle")).toBe("vesta-router-1.2.0-rc.1.cact");
  });

  it("uses the extension the engine's artifacts actually have", () => {
    // The point of taking the engine: a second routing engine does not ship
    // `.cact`, and a hard-coded extension made its artifact unnameable.
    expect(routerArtifactFilename("1.2.0", "functiongemma")).toBe("vesta-router-1.2.0.litertlm");
  });

  it("refuses to name an artifact for an engine no backend claims", () => {
    // Null rather than a guessed extension. A filename is what a release author
    // copies, and inventing one for an unknown engine produces a name nothing can
    // verify. `compat.ts` is what turns the unknown engine into a refusal.
    expect(routerArtifactFilename("1.2.0", "ggml-wishful")).toBeNull();
  });

  it("never produces the spike's ambiguous name", () => {
    // The spike's path was a permanently ambiguous `needle3.cact`, which is
    // exactly what a versioned filename replaces.
    expect(routerArtifactFilename("3.0.0", "needle")).not.toBe("needle3.cact");
  });
});

describe("parseAppVersion", () => {
  it("reads a three-part app version", () => {
    expect(parseAppVersion("0.2.0")).toEqual({ major: 0, minor: 2, patch: 0 });
  });

  it("refuses a partial version rather than completing it", () => {
    // npu-compat's parser tolerates a version inside a longer runtime banner,
    // which is right there and wrong for a compatibility floor a model declares.
    expect(parseAppVersion("0.2")).toBeNull();
    expect(parseAppVersion("LODNARB 0.2.0")).toBeNull();
    expect(parseAppVersion(null)).toBeNull();
  });
});
