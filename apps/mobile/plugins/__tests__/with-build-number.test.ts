// Where the build number reaches the APK, and where it must not come from.
//
// Four properties are worth pinning, and they are the four that would fail
// silently if they broke:
//
//   1. The effective `android.versionCode` is the counter's value and nothing
//      else. Not app.json's, not a default, not whatever was already in the
//      config — a stale number that survives is indistinguishable from a
//      working mechanism until two APKs collide.
//   2. Reading the config does not consume a number. `expo prebuild`,
//      `npx expo config --json` and Metro all evaluate this plugin, and only
//      an artifact-producing Gradle invocation is allowed to consume one.
//   3. A fresh clone needs no setup: the read that prebuild performs creates
//      the local counter from the tracked seed.
//   4. Advancing the counter does not make the tree dirty. The live counter is
//      not tracked, so `git status` never sees it — which is why provenance can
//      still say "Dirty: no" on a clean tree after an automatic bump. The seed
//      IS tracked, and is not written by a build.

/* eslint-disable @typescript-eslint/no-require-imports */

import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

import { readBuildProvenance } from "../../lib/build/provenance";

const plugin = require("../with-build-number") as {
  (config: Record<string, unknown>): Record<string, unknown>;
  injectBuildNumberBlock: (contents: string) => string;
  BLOCK_START: string;
  BLOCK_END: string;
  GRADLE_BLOCK: string;
  resetMemoForTests: () => void;
};
const provenancePlugin = require("../with-build-provenance") as (
  config: Record<string, unknown>,
) => Record<string, unknown>;
const counter = require("../build-number") as {
  COUNTER_FILENAME: string;
  SEED_FILENAME: string;
  counterPath: (root: string) => string;
  seedPath: (root: string) => string;
  formatCounterFile: (n: number) => string;
  readBuildNumber: (root: string) => number;
};

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const MOBILE_ROOT = path.resolve(__dirname, "..", "..");

/** A throwaway project root with a seed and, optionally, a live counter. */
function projectWith(seed: number, local?: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-with-build-number-"));
  fs.writeFileSync(counter.seedPath(dir), `VERSION_CODE=${seed}\n`, "utf8");
  if (local !== undefined) {
    fs.writeFileSync(counter.counterPath(dir), counter.formatCounterFile(local), "utf8");
  }
  return dir;
}

function run(config: Record<string, unknown>, projectRoot: string) {
  return plugin({ ...config, _internal: { projectRoot } }) as {
    android?: { versionCode?: number; package?: string };
    mods?: { android?: { appBuildGradle?: unknown } };
  };
}

describe("the effective versionCode", () => {
  let dir: string;

  beforeEach(() => {
    plugin.resetMemoForTests();
    dir = projectWith(1000, 1041);
  });
  afterEach(() => {
    plugin.resetMemoForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is the counter's value", () => {
    expect(run({}, dir).android?.versionCode).toBe(1041);
  });

  // The failure this mechanism was built to remove: a number that keeps
  // working because something upstream still supplies the old one.
  it("replaces a versionCode already in the config rather than deferring to it", () => {
    const out = run({ android: { versionCode: 3, package: "com.postcog.lodnarb" } }, dir);
    expect(out.android?.versionCode).toBe(1041);
    expect(out.android?.package).toBe("com.postcog.lodnarb");
  });

  it("does not consume a number — reading a config is not a build", () => {
    const before = fs.readFileSync(counter.counterPath(dir), "utf8");
    run({}, dir);
    run({}, dir);
    run({}, dir);
    expect(fs.readFileSync(counter.counterPath(dir), "utf8")).toBe(before);
    expect(counter.readBuildNumber(dir)).toBe(1041);
  });

  it("reports the same number every time within one process", () => {
    expect(run({}, dir).android?.versionCode).toBe(1041);
    // Something else advanced the file underneath us — a Gradle build running
    // while Metro holds the config. One config generation still reports one
    // number.
    fs.writeFileSync(counter.counterPath(dir), counter.formatCounterFile(9999), "utf8");
    expect(run({}, dir).android?.versionCode).toBe(1041);
  });

  it("registers the Gradle mod that does the advancing", () => {
    expect(typeof run({}, dir).mods?.android?.appBuildGradle).toBe("function");
  });
});

describe("a fresh clone", () => {
  let dir: string;

  beforeEach(() => {
    plugin.resetMemoForTests();
    dir = projectWith(1000); // seed only — nothing local, as after a clone
  });
  afterEach(() => {
    plugin.resetMemoForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // `expo prebuild` on a machine that has never built. Nothing to run, nothing
  // to look up, nothing to invent.
  it("creates its counter from the seed when the config is read", () => {
    expect(run({}, dir).android?.versionCode).toBe(1000);
    expect(counter.readBuildNumber(dir)).toBe(1000);
    expect(fs.existsSync(counter.counterPath(dir))).toBe(true);
  });

  it("leaves the tracked seed exactly as committed", () => {
    const seedBefore = fs.readFileSync(counter.seedPath(dir), "utf8");
    run({}, dir);
    expect(fs.readFileSync(counter.seedPath(dir), "utf8")).toBe(seedBefore);
  });

  it("fails rather than guessing when even the seed is gone", () => {
    fs.rmSync(counter.seedPath(dir));
    expect(() => run({}, dir)).toThrow(/is missing/);
  });
});

describe("the app.json side of the contract", () => {
  it("carries a versionName and no versionCode", () => {
    const appJson = JSON.parse(
      fs.readFileSync(path.join(MOBILE_ROOT, "app.json"), "utf8"),
    ) as { expo: { version: string; android: Record<string, unknown>; plugins: string[] } };

    expect(appJson.expo.version).toMatch(/^\d+\.\d+\.\d+$/);
    // The point of the whole exercise: one source of truth. A number here
    // would be a second one, and the two would drift the moment either moved.
    expect(appJson.expo.android).not.toHaveProperty("versionCode");
    expect(appJson.expo.plugins).toContain("./plugins/with-build-number");
  });
});

describe("the Gradle block", () => {
  const BUILD_GRADLE = "android {\n    defaultConfig {\n        versionCode 3\n    }\n}\n";

  it("appends once, after the android block, so it overrides defaultConfig", () => {
    const out = plugin.injectBuildNumberBlock(BUILD_GRADLE);
    expect(out.startsWith(BUILD_GRADLE)).toBe(true);
    expect(out).toContain("android.defaultConfig.versionCode = lodnarbBuildNumber.toInteger()");
    expect(out.split(plugin.BLOCK_START)).toHaveLength(2);
  });

  // The narrowed trigger, as Gradle sees it: the block reports the invocation
  // and build-number.js decides. The decision must not be duplicated in Groovy,
  // where it cannot be unit-tested.
  it("hands the invocation to build-number.js rather than deciding in Groovy", () => {
    const out = plugin.injectBuildNumberBlock(BUILD_GRADLE);
    expect(out).toContain("'plugins/build-number.js', '--for-invocation'");
    expect(out).toContain("gradle.startParameter.taskNames.each");
    expect(out).toContain("gradle.startParameter.dryRun");
    expect(out).not.toContain("--increment");
  });

  it("echoes the notes it is given instead of swallowing them", () => {
    const out = plugin.injectBuildNumberBlock(BUILD_GRADLE);
    expect(out).toContain("lodnarbBuildNumberNotes.eachLine { logger.lifecycle(it) }");
  });

  it("fails the build on a non-zero exit or unparseable output", () => {
    const out = plugin.injectBuildNumberBlock(BUILD_GRADLE);
    expect(out).toContain("exitValue() != 0");
    expect(out).toContain("throw new GradleException");
  });

  // prebuild without --clean re-runs the mod over a file that already has the
  // block. Appending a second one would resolve the number twice per build, and
  // the second would win over the one the config plugin reports.
  it("replaces an existing block instead of adding another", () => {
    const once = plugin.injectBuildNumberBlock(BUILD_GRADLE);
    const twice = plugin.injectBuildNumberBlock(once);
    expect(twice).toBe(once);
    expect(twice.split(plugin.BLOCK_START)).toHaveLength(2);
    expect(twice.split(plugin.BLOCK_END)).toHaveLength(2);
  });

  it("refuses to guess at a half-written block", () => {
    expect(() =>
      plugin.injectBuildNumberBlock(`${BUILD_GRADLE}${plugin.BLOCK_START}\ndef x = 1\n`),
    ).toThrow(/not its end/);
  });
});

describe("dirty state is not poisoned by the counter", () => {
  // The design decision, stated as a test. The live counter is rewritten by
  // every build; if it were tracked, every build after the first would report a
  // dirty tree and "Dirty: no" would stop meaning anything. It is ignored
  // instead, which is narrower than teaching the dirty check to skip a path —
  // git never reports it, so there is no exception to get wrong.
  it("ignores the live counter, so git status cannot see a bump", () => {
    const relative = `apps/mobile/${counter.COUNTER_FILENAME}`;
    const ignored = execFileSync("git", ["check-ignore", relative], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(ignored.trim()).toBe(relative);

    const status = execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(status).not.toContain(`${counter.COUNTER_FILENAME}\n`);
  });

  // The seed is the opposite: it must be tracked, because a clone reads it.
  // It is also never written by a build, so tracking it costs no dirtiness.
  it("tracks the seed, which no build writes", () => {
    const relative = `apps/mobile/${counter.SEED_FILENAME}`;
    let ignored = false;
    try {
      execFileSync("git", ["check-ignore", "-q", relative], { cwd: REPO_ROOT });
      ignored = true;
    } catch {
      ignored = false;
    }
    expect(ignored).toBe(false);
    expect(fs.existsSync(path.join(MOBILE_ROOT, counter.SEED_FILENAME))).toBe(true);
  });
});

describe("what the device ends up reading", () => {
  let dir: string;

  beforeEach(() => {
    plugin.resetMemoForTests();
    dir = projectWith(1000, 1041);
  });
  afterEach(() => {
    plugin.resetMemoForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Both plugins write into the same config, and Diagnostics reads that config
  // back. The build number and the source stamp have to describe one build.
  it("shows the counter's number alongside the commit that built it", () => {
    const config = provenancePlugin(
      run({ version: "0.2.0" }, dir) as Record<string, unknown>,
    );
    const provenance = readBuildProvenance(config);

    expect(provenance.versionCode).toBe(1041);
    expect(provenance.versionName).toBe("0.2.0");
    expect(provenance.stamped).toBe(true);
    expect(provenance.builtAtMs).not.toBeNull();
  });

  // The timestamp is a fact about the build, frozen in the asset. Two reads of
  // one config generation are one instant, so relaunching cannot move "Built".
  it("freezes one build timestamp per config generation", () => {
    const first = readBuildProvenance(
      provenancePlugin(run({ version: "0.2.0" }, dir) as Record<string, unknown>),
    );
    const second = readBuildProvenance(
      provenancePlugin(run({ version: "0.2.0" }, dir) as Record<string, unknown>),
    );
    expect(second.builtAtMs).toBe(first.builtAtMs);
    expect(second.commit).toBe(first.commit);
    expect(second.versionCode).toBe(first.versionCode);
  });
});
