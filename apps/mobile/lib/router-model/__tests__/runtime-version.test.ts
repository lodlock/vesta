// Engine runtime versions, with prerelease precedence.
//
// WHAT CHANGED AND WHY IT MATTERS
//
// The comparison this replaced took the leading dotted integer run and threw the
// suffix away, so `0.9.0-beta` and `0.9.0` compared EQUAL. That is wrong in the
// expensive direction: a manifest requiring the final `0.9.0` was satisfied by a
// beta runtime, which is the "close enough" assumption every other rule in
// `compat.ts` refuses.
//
// It stopped being hypothetical when the shipped LiteRT-LM runtime became
// `0.9.0-beta`. So the ordering is semver's, and the two directions are asserted
// separately because only one of them is obvious:
//
//   a prerelease floor IS satisfied by that prerelease, and by the release
//     that follows it;
//   a RELEASE floor is NOT satisfied by a prerelease of it.
//
// A vendor string is still not ours to control, so anything with no leading
// numeric run is unparseable and refuses rather than being ordered by guesswork.

import {
  compareRuntimeVersions,
  parseRuntimeVersion,
  runtimeVersionSatisfies,
} from "../version";

/** Negative, zero, positive — as a word, so a failure message reads. */
const order = (a: string, b: string): "<" | "=" | ">" => {
  const left = parseRuntimeVersion(a);
  const right = parseRuntimeVersion(b);
  if (!left || !right) throw new Error(`unparseable: ${a} / ${b}`);
  const result = compareRuntimeVersions(left, right);
  return result < 0 ? "<" : result > 0 ? ">" : "=";
};

describe("parsing", () => {
  it("reads a release", () => {
    expect(parseRuntimeVersion("3.1.0")).toEqual({
      release: [3, 1, 0],
      prerelease: [],
      raw: "3.1.0",
    });
  });

  it("reads a prerelease, keeping its identifiers", () => {
    expect(parseRuntimeVersion("0.9.0-beta")).toEqual({
      release: [0, 9, 0],
      prerelease: ["beta"],
      raw: "0.9.0-beta",
    });
    expect(parseRuntimeVersion("0.9.0-beta.2")?.prerelease).toEqual(["beta", "2"]);
  });

  it("accepts a numeric run of any length, because a vendor publishes what it likes", () => {
    expect(parseRuntimeVersion("1.2")?.release).toEqual([1, 2]);
    expect(parseRuntimeVersion("7")?.release).toEqual([7]);
    expect(parseRuntimeVersion("1.2.3.4")?.release).toEqual([1, 2, 3, 4]);
  });

  it("ignores build metadata, which semver says never affects precedence", () => {
    expect(parseRuntimeVersion("0.9.0+a1b2c3")?.prerelease).toEqual([]);
    expect(parseRuntimeVersion("0.9.0-beta+a1b2c3")?.prerelease).toEqual(["beta"]);
  });

  it.each(["", "nightly", "v1.2.3", "latest", "1.2.3-", "beta-0.9.0", null, undefined, 3 as never])(
    "refuses %p rather than ordering it by guesswork",
    (raw) => {
      expect(parseRuntimeVersion(raw as string)).toBeNull();
    },
  );

  it("trims surrounding whitespace but keeps the version itself exact", () => {
    expect(parseRuntimeVersion("  0.9.0-beta  ")?.raw).toBe("0.9.0-beta");
  });
});

describe("0.9.0-beta — the shipped LiteRT-LM runtime", () => {
  it("precedes the final 0.9.0", () => {
    // The whole point. The old comparison said `=` here.
    expect(order("0.9.0-beta", "0.9.0")).toBe("<");
    expect(order("0.9.0", "0.9.0-beta")).toBe(">");
  });

  it("equals itself", () => {
    expect(order("0.9.0-beta", "0.9.0-beta")).toBe("=");
  });

  it("satisfies a 0.9.0-beta floor", () => {
    // The requirement the r2e2 draft manifest declares, met by the runtime this
    // build links.
    expect(runtimeVersionSatisfies("0.9.0-beta", "0.9.0-beta")).toBe(true);
  });

  it("satisfies a 0.9.0-beta floor once the final release ships", () => {
    expect(runtimeVersionSatisfies("0.9.0", "0.9.0-beta")).toBe(true);
    expect(runtimeVersionSatisfies("0.9.1", "0.9.0-beta")).toBe(true);
  });

  it("does NOT satisfy a floor of the final 0.9.0", () => {
    // A manifest that asked for the release must not be activated on the beta.
    expect(runtimeVersionSatisfies("0.9.0-beta", "0.9.0")).toBe(false);
  });

  it("does not satisfy an earlier-numbered floor it precedes", () => {
    expect(runtimeVersionSatisfies("0.9.0-beta", "0.9.1")).toBe(false);
  });
});

describe("semver precedence rules", () => {
  it("decides on the numeric run first", () => {
    expect(order("1.0.0", "2.0.0")).toBe("<");
    expect(order("1.9.0", "1.10.0")).toBe("<");
    expect(order("1.0.1", "1.0.0")).toBe(">");
  });

  it("pads a shorter run with zeros", () => {
    expect(order("1.2", "1.2.0")).toBe("=");
    expect(order("1.2", "1.2.1")).toBe("<");
  });

  it("orders prerelease identifiers numerically where they are numeric", () => {
    expect(order("1.0.0-2", "1.0.0-10")).toBe("<");
    // String comparison would put "10" before "2" here, which is the bug this
    // rule exists to avoid.
    expect(order("1.0.0-10", "1.0.0-2")).toBe(">");
  });

  it("puts a numeric identifier below an alphanumeric one", () => {
    expect(order("1.0.0-1", "1.0.0-alpha")).toBe("<");
  });

  it("orders alphanumeric identifiers lexically", () => {
    expect(order("1.0.0-alpha", "1.0.0-beta")).toBe("<");
    expect(order("1.0.0-beta", "1.0.0-rc")).toBe("<");
  });

  it("puts a shorter identifier list first when the shared ones are equal", () => {
    expect(order("1.0.0-beta", "1.0.0-beta.1")).toBe("<");
    expect(order("1.0.0-beta.1", "1.0.0-beta.2")).toBe("<");
  });

  it("walks the published example chain", () => {
    const chain = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let i = 0; i < chain.length - 1; i += 1) {
      expect(order(chain[i], chain[i + 1])).toBe("<");
    }
  });
});

describe("unparseable in, refusal out", () => {
  it.each([
    ["nightly", "0.9.0"],
    ["0.9.0", "nightly"],
    [null, "0.9.0"],
    ["0.9.0", null],
  ])("reports null rather than a verdict for %p vs %p", (have, need) => {
    // Null is a THIRD answer and the caller refuses on it
    // (`engine-version-unknown`). It is never read as satisfied or unsatisfied.
    expect(runtimeVersionSatisfies(have as string, need as string)).toBeNull();
  });
});
