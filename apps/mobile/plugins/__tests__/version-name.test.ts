// MAJOR.MINOR.PATCH.BUILD has two copies of its rules — plugins/version-name.js
// for the build (Gradle block, APK verifier) and lib/build/version-name.ts for
// the app (Settings, Diagnostics). One table holds them together, and the
// Gradle block is checked to compose the same string from the same rule.

/* eslint-disable @typescript-eslint/no-require-imports */

import * as app from "../../lib/build/version-name";
import { GRADLE_BLOCK } from "../with-build-number";

const build = require("../version-name") as {
  BASE_VERSION_PATTERN: RegExp;
  BASE_VERSION_GROOVY: string;
  isBaseVersion: (v: unknown) => boolean;
  composeVersionName: (base: string, build: number) => string;
};

const BASES: [unknown, boolean][] = [
  ["0.4.0", true],
  ["0.4.1", true],
  ["10.20.30", true],
  ["1.0.0", true],
  ["0.4", false],
  ["0.4.0.1212", false], // already four-component: never composed twice
  ["00.4.0", false], // leading zero, not SemVer
  ["0.04.0", false],
  ["0.4.0-beta", false],
  ["0.4.0+1212", false],
  [" 0.4.0", false],
  ["", false],
  [null, false],
  [40, false],
];

describe("base version (strict SemVer core)", () => {
  it.each(BASES)("%p → %p in both copies", (value, ok) => {
    expect(build.isBaseVersion(value)).toBe(ok);
    expect(app.isBaseVersion(value)).toBe(ok);
  });

  it("the two copies carry the same pattern", () => {
    expect(app.BASE_VERSION_PATTERN.source).toBe(build.BASE_VERSION_PATTERN.source);
  });

  it("the Groovy operand is the same pattern without anchors", () => {
    const groovy = new RegExp(`^${build.BASE_VERSION_GROOVY}$`);
    for (const [value, ok] of BASES) {
      if (typeof value === "string") expect(groovy.test(value)).toBe(ok);
    }
  });
});

describe("composition", () => {
  it("appends the allocated build number", () => {
    expect(build.composeVersionName("0.4.1", 1213)).toBe("0.4.1.1213");
    expect(app.composeVersionName("0.4.1", 1213)).toBe("0.4.1.1213");
  });

  it("refuses rather than producing something that only looks right", () => {
    expect(() => build.composeVersionName("0.4", 1213)).toThrow(/MAJOR\.MINOR\.PATCH/);
    expect(() => build.composeVersionName("0.4.0", 0)).toThrow(/positive integer/);
    expect(() => build.composeVersionName("0.4.0", 12.5)).toThrow(/positive integer/);
    expect(app.composeVersionName("0.4", 1213)).toBeNull();
    expect(app.composeVersionName("0.4.0", null)).toBeNull();
  });

  it("displays what was recorded and names what was not", () => {
    expect(app.displayVersion("0.4.0", 1212)).toBe("0.4.0.1212");
    expect(app.displayVersion("0.4.0", null)).toBe("0.4.0 (build not recorded)");
    expect(app.displayVersion(null, 1212)).toBe("version not recorded (build 1212)");
    expect(app.displayVersion(null, null)).toBe("not recorded");
  });
});

describe("the Gradle block", () => {
  it("validates the prebuild base with the shared pattern and appends this invocation's number", () => {
    expect(GRADLE_BLOCK).toContain(`lodnarbBaseVersion ==~ /${build.BASE_VERSION_GROOVY}/`);
    expect(GRADLE_BLOCK).toContain(
      'android.defaultConfig.versionName = lodnarbBaseVersion + "." + lodnarbBuildNumber',
    );
  });

  it("composes after the versionCode assignment, from the same number", () => {
    const code = GRADLE_BLOCK.indexOf("android.defaultConfig.versionCode = lodnarbBuildNumber.toInteger()");
    const name = GRADLE_BLOCK.indexOf("android.defaultConfig.versionName = lodnarbBaseVersion");
    expect(code).toBeGreaterThan(-1);
    expect(name).toBeGreaterThan(code);
    // One allocation per invocation: the block calls the allocator once.
    expect(GRADLE_BLOCK.match(/--for-invocation/g)).toHaveLength(1);
  });
});
