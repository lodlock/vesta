// The build counter's contract, which is mostly about refusing.
//
// One number, from two files: a tracked floor (version.properties.seed) and a
// gitignored live counter (version.properties). The rule is one expression —
// the next number is max(local, seed) + 1 — and everything here is either that
// expression or a case where the counter cannot be trusted and the required
// answer is to throw.
//
// A returned number is a promise that no other APK will carry it. The only way
// to keep that promise when the state is unreadable is to not return one, so
// there is deliberately no default, no repair of a corrupt counter, and no
// "start again from 1": those are the three ways two APKs come to share a
// build number. The one automatic repair that IS allowed is creating a counter
// that does not exist at all, from the tracked floor — that adds a number, it
// does not replace one.

/* eslint-disable @typescript-eslint/no-require-imports */

import fs from "fs";
import os from "os";
import path from "path";

const counter = require("../build-number") as {
  COUNTER_FILENAME: string;
  SEED_FILENAME: string;
  TEMP_FILENAME: string;
  KEY: string;
  MAX_VERSION_CODE: number;
  READ_ONLY_TASKS: Set<string>;
  BuildNumberError: new (m: string) => Error;
  counterPath: (root: string) => string;
  seedPath: (root: string) => string;
  formatCounterFile: (n: number) => string;
  parseBuildNumber: (text: unknown, where: string) => number;
  shouldConsumeBuildNumber: (
    taskNames: string[],
    options?: { dryRun?: boolean },
  ) => boolean;
  resolveBuildNumber: (
    root: string,
    options?: ResolveOptions & { consume?: boolean },
  ) => {
    value: number;
    previous: number;
    seed: number;
    bootstrapped: boolean;
    raisedToSeed: boolean;
    path: string;
  };
  readBuildNumber: (root: string, options?: ResolveOptions) => number;
  incrementBuildNumber: (
    root: string,
    options?: ResolveOptions,
  ) => {
    previous: number;
    next: number;
    path: string;
    seed: number;
    bootstrapped: boolean;
    raisedToSeed: boolean;
  };
};

interface CounterIo {
  readFileSync: (p: string, enc: string) => string;
  writeFileSync: (p: string, data: string, enc: string) => void;
  renameSync: (from: string, to: string) => void;
}
interface ResolveOptions {
  io?: CounterIo;
  onNote?: (note: string) => void;
}

const ROOT = path.join("C:", "repo", "apps", "mobile");
const FILE = path.join(ROOT, "version.properties");
const SEED = path.join(ROOT, "version.properties.seed");
const TEMP = path.join(ROOT, "version.properties.tmp");

function enoent(): NodeJS.ErrnoException {
  const e: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory");
  e.code = "ENOENT";
  return e;
}

/**
 * An in-memory filesystem, so the failure paths — a write that throws, a
 * rename that silently keeps the old bytes — can be driven directly. Those are
 * the paths that matter and the ones a real disk will not produce on demand.
 */
function memoryIo(
  files: Record<string, string>,
  faults: { write?: Error; rename?: Error; loseWrite?: boolean } = {},
): CounterIo & { files: Record<string, string> } {
  return {
    files,
    readFileSync: (p) => {
      if (!(p in files)) throw enoent();
      return files[p];
    },
    writeFileSync: (p, data) => {
      if (faults.write) throw faults.write;
      if (faults.loseWrite) return; // reported success, wrote nothing
      files[p] = data;
    },
    renameSync: (from, to) => {
      if (faults.rename) throw faults.rename;
      if (!(from in files)) throw enoent();
      files[to] = files[from];
      delete files[from];
    },
  };
}

/** A tree with a seed and, optionally, a live counter. */
function tree(seed: number, local?: number): Record<string, string> {
  const files: Record<string, string> = { [SEED]: `VERSION_CODE=${seed}\n` };
  if (local !== undefined) files[FILE] = counter.formatCounterFile(local);
  return files;
}

function notesOf(fn: (onNote: (n: string) => void) => void): string[] {
  const notes: string[] = [];
  fn((n) => notes.push(n));
  return notes;
}

describe("parseBuildNumber", () => {
  it("reads the number out of a file this module wrote", () => {
    expect(counter.parseBuildNumber(counter.formatCounterFile(1000), FILE)).toBe(1000);
  });

  it("ignores comments, blank lines and CRLF", () => {
    const text = "# a comment\r\n\r\n!another\r\n  VERSION_CODE = 1041  \r\n";
    expect(counter.parseBuildNumber(text, FILE)).toBe(1041);
  });

  it("accepts zero", () => {
    expect(counter.parseBuildNumber("VERSION_CODE=0\n", FILE)).toBe(0);
  });

  it("accepts Android's maximum", () => {
    expect(counter.parseBuildNumber("VERSION_CODE=2100000000\n", FILE)).toBe(
      counter.MAX_VERSION_CODE,
    );
  });

  it.each([
    ["VERSION_CODE=TWO\n", /not a non-negative integer/],
    ["VERSION_CODE=\n", /not a non-negative integer/],
    ["VERSION_CODE=1 2\n", /not a non-negative integer/],
    ["VERSION_CODE=-1000\n", /not a non-negative integer/],
    ["VERSION_CODE=1.5\n", /not a non-negative integer/],
    ["VERSION_CODE=0x10\n", /not a non-negative integer/],
    ["VERSION_CODE=1e3\n", /not a non-negative integer/],
    // Leading zeroes are REJECTED. Nothing writes a padded number, so one means
    // the file was hand-edited or produced by something else — and 0008 read as
    // octal by another parser is a different number than read as decimal.
    ["VERSION_CODE=0008\n", /not a non-negative integer/],
    ["VERSION_CODE\n", /not KEY=VALUE/],
    ["BUILD=3\n", /unexpected key/],
    ["VERSION_CODE=3\nBUILD_NUMBER=4\n", /unexpected key/],
    ["# nothing here\n", /no VERSION_CODE line/],
    ["VERSION_CODE=3\nVERSION_CODE=9\n", /undecidable/],
  ])("refuses %j", (text, message) => {
    expect(() => counter.parseBuildNumber(text, FILE)).toThrow(message);
  });

  // Android's ceiling is authoritative, and nothing promotes to another
  // numeric type to slip past it.
  it.each([
    "VERSION_CODE=2100000001\n",
    "VERSION_CODE=2147483647\n", // Java's Integer.MAX_VALUE — still too big
    "VERSION_CODE=9007199254740993\n", // beyond JS's safe integers
    "VERSION_CODE=99999999999999999999\n",
  ])("refuses %j as above Android's maximum", (text) => {
    expect(() => counter.parseBuildNumber(text, FILE)).toThrow(/maximum versionCode/);
  });

  it("names the file it is complaining about", () => {
    expect(() => counter.parseBuildNumber("nope\n", FILE)).toThrow(FILE);
  });
});

describe("shouldConsumeBuildNumber", () => {
  // Read-only invocations. Skipping is always safe for consistency — the
  // config plugin reads whatever the counter holds, so a skipped invocation
  // has the manifest and the embedded config agreeing on the unchanged number.
  it.each([
    [["help"]],
    [["tasks"]],
    [["properties"]],
    [["dependencies"]],
    [["clean"]],
    [[":app:clean"]],
    [["app:dependencies"]],
    [["clean", "tasks"]],
    [["signingReport"]],
    [["wrapper"]],
    [[]], // no task: Gradle runs help, an IDE sync asks for models
  ])("does not consume for %j", (tasks) => {
    expect(counter.shouldConsumeBuildNumber(tasks)).toBe(false);
  });

  it.each([
    [["assembleRelease"]],
    [["assembleDebug"]],
    [[":app:assembleRelease"]],
    [["bundleRelease"]],
    [["installDebug"]],
    [["installRelease"]],
    [["build"]],
    [["packageRelease"]],
    [[":expo-constants:createExpoConfig"]],
    [["lint"]], // build-adjacent; a spare number is cheaper than the argument
    [["clean", "assembleRelease"]], // one building task is enough
    [["someTaskNobodyListed"]], // the default direction: unknown consumes
  ])("consumes for %j", (tasks) => {
    expect(counter.shouldConsumeBuildNumber(tasks)).toBe(true);
  });

  it("does not consume on a dry run, whatever was asked for", () => {
    expect(
      counter.shouldConsumeBuildNumber(["assembleRelease"], { dryRun: true }),
    ).toBe(false);
  });

  // The direction that matters. An unrecognised name has to consume: a spare
  // gap costs nothing, a missed increment means two APKs on one number.
  it("treats anything it does not recognise as a build", () => {
    expect(counter.shouldConsumeBuildNumber(["assembleFooBarRelease"])).toBe(true);
    expect(counter.shouldConsumeBuildNumber(["help", "assembleRelease"])).toBe(true);
  });
});

describe("bootstrap from the tracked seed", () => {
  it("creates the local counter and issues seed + 1", () => {
    const io = memoryIo(tree(1000));
    const result = counter.incrementBuildNumber(ROOT, { io });

    expect(result.bootstrapped).toBe(true);
    expect(result.next).toBe(1001);
    expect(counter.parseBuildNumber(io.files[FILE], FILE)).toBe(1001);
  });

  it("says out loud that it bootstrapped", () => {
    const io = memoryIo(tree(1000));
    const notes = notesOf((onNote) => counter.incrementBuildNumber(ROOT, { io, onNote }));
    expect(notes).toContain(
      "Vesta build counter missing; initialized from repository seed 1000.",
    );
  });

  // The read path bootstraps too, so `expo prebuild` and `npx expo config
  // --json` work on a fresh clone with nothing set up by hand — while still
  // consuming no build number.
  it("happens on a read as well, without consuming a number", () => {
    const io = memoryIo(tree(1000));
    expect(counter.readBuildNumber(ROOT, { io })).toBe(1000);
    expect(counter.parseBuildNumber(io.files[FILE], FILE)).toBe(1000);
  });

  it("never writes the tracked seed", () => {
    const io = memoryIo(tree(1000));
    const seedBefore = io.files[SEED];
    counter.incrementBuildNumber(ROOT, { io });
    counter.incrementBuildNumber(ROOT, { io });
    counter.readBuildNumber(ROOT, { io });
    expect(io.files[SEED]).toBe(seedBefore);
  });

  it("leaves the live counter as the only file it mutates", () => {
    const io = memoryIo(tree(1000, 1200));
    counter.incrementBuildNumber(ROOT, { io });
    expect(Object.keys(io.files).sort()).toEqual([FILE, SEED].sort());
  });

  it("does not bootstrap from 1 — the seed is the only floor", () => {
    const io = memoryIo(tree(4242));
    expect(counter.incrementBuildNumber(ROOT, { io }).next).toBe(4243);
  });

  it("fails loudly and names the path when the seed is missing", () => {
    const io = memoryIo({});
    expect(() => counter.readBuildNumber(ROOT, { io })).toThrow(counter.BuildNumberError);
    expect(() => counter.readBuildNumber(ROOT, { io })).toThrow(SEED);
    expect(() => counter.readBuildNumber(ROOT, { io })).toThrow(/is missing/);
  });

  it("fails loudly when the seed is malformed", () => {
    const io = memoryIo({ [SEED]: "VERSION_CODE=TWO\n" });
    expect(() => counter.incrementBuildNumber(ROOT, { io })).toThrow(
      /not a non-negative integer/,
    );
    expect(io.files[FILE]).toBeUndefined();
  });

  // The case where a silent repair would be actively harmful: the corrupt file
  // may have held a number higher than the seed, and that number may be on a
  // device. Overwriting it from the seed would re-issue it.
  it("refuses a malformed local counter instead of resetting it from the seed", () => {
    const io = memoryIo({ ...tree(1000), [FILE]: "VERSION_CODE=???\n" });
    expect(() => counter.incrementBuildNumber(ROOT, { io })).toThrow(
      counter.BuildNumberError,
    );
    expect(io.files[FILE]).toBe("VERSION_CODE=???\n");
  });
});

describe("the floor: max(local, seed) + 1", () => {
  it("advances by one when the counter is above the seed", () => {
    const io = memoryIo(tree(1000, 1500));
    const result = counter.incrementBuildNumber(ROOT, { io });
    expect(result).toMatchObject({ previous: 1500, next: 1501, raisedToSeed: false });
  });

  it("advances by one when the counter equals the seed", () => {
    const io = memoryIo(tree(1000, 1000));
    expect(counter.incrementBuildNumber(ROOT, { io })).toMatchObject({
      next: 1001,
      raisedToSeed: false,
    });
  });

  // A clone that last built before the seed moved. Carrying on from 851 would
  // produce an APK Android refuses to install over the 1000-series build
  // already on the device.
  it("raises a counter below the seed rather than continuing under it", () => {
    const io = memoryIo(tree(1000, 850));
    const result = counter.incrementBuildNumber(ROOT, { io });
    expect(result.next).toBe(1001);
    expect(result.raisedToSeed).toBe(true);
    expect(counter.parseBuildNumber(io.files[FILE], FILE)).toBe(1001);
  });

  it("says out loud that it raised the floor", () => {
    const io = memoryIo(tree(1000, 850));
    const notes = notesOf((onNote) => counter.incrementBuildNumber(ROOT, { io, onNote }));
    expect(notes).toContain(
      "Vesta build counter 850 is below the repository seed 1000; raising to the seed before issuing.",
    );
  });

  // A read reports where the tree actually is. Raising is an act of issuing a
  // number, and a read issues none.
  it("does not raise on a read", () => {
    const io = memoryIo(tree(1000, 850));
    expect(counter.readBuildNumber(ROOT, { io })).toBe(850);
    expect(counter.parseBuildNumber(io.files[FILE], FILE)).toBe(850);
  });
});

describe("issuing a number", () => {
  it("persists it before returning it", () => {
    const io = memoryIo(tree(1000, 1200));
    const { next } = counter.incrementBuildNumber(ROOT, { io });
    expect(counter.parseBuildNumber(io.files[FILE], FILE)).toBe(next);
  });

  it("leaves no temp file behind", () => {
    const io = memoryIo(tree(1000, 1200));
    counter.incrementBuildNumber(ROOT, { io });
    expect(io.files[TEMP]).toBeUndefined();
  });

  // The invariant the whole module exists for.
  it("hands out a different number every time", () => {
    const io = memoryIo(tree(1000, 1200));
    const handed = [
      counter.incrementBuildNumber(ROOT, { io }).next,
      counter.incrementBuildNumber(ROOT, { io }).next,
      counter.incrementBuildNumber(ROOT, { io }).next,
    ];
    expect(handed).toEqual([1201, 1202, 1203]);
    expect(new Set(handed).size).toBe(handed.length);
  });

  it("refuses when the write fails, and leaves the old number alone", () => {
    const io = memoryIo(tree(1000, 1200), {
      write: Object.assign(new Error("ENOSPC: no space left on device"), {
        code: "ENOSPC",
      }),
    });
    expect(() => counter.incrementBuildNumber(ROOT, { io })).toThrow(
      /could not be persisted/,
    );
    expect(() => counter.incrementBuildNumber(ROOT, { io })).toThrow(/ENOSPC/);
    expect(counter.parseBuildNumber(io.files[FILE], FILE)).toBe(1200);
  });

  it("refuses when the rename fails", () => {
    const io = memoryIo(tree(1000, 1200), {
      rename: new Error("EPERM: operation not permitted"),
    });
    expect(() => counter.incrementBuildNumber(ROOT, { io })).toThrow(
      /could not be persisted/,
    );
    expect(counter.parseBuildNumber(io.files[FILE], FILE)).toBe(1200);
  });

  // A write that reports success and stores nothing. Without the read-back
  // this returns 1201, the build stamps 1201, and the next build stamps 1201.
  it("refuses when the file does not read back as what was written", () => {
    const io = memoryIo(tree(1000, 1200), { loseWrite: true });
    expect(() => counter.incrementBuildNumber(ROOT, { io })).toThrow(
      counter.BuildNumberError,
    );
  });

  it("refuses to hand out a number above Android's maximum", () => {
    const io = memoryIo(tree(1000, counter.MAX_VERSION_CODE));
    expect(() => counter.incrementBuildNumber(ROOT, { io })).toThrow(/would exceed/);
    // and the counter it could not advance is left exactly as it was
    expect(counter.parseBuildNumber(io.files[FILE], FILE)).toBe(counter.MAX_VERSION_CODE);
  });

  // Never a quiet fallback: one error type for every failure, so a caller
  // cannot accidentally treat one of them as "use the old number".
  it("throws BuildNumberError on every failure path", () => {
    for (const io of [
      memoryIo({}), // no seed
      memoryIo({ [SEED]: "garbage\n" }), // bad seed
      memoryIo({ ...tree(1000), [FILE]: "garbage\n" }), // bad counter
      memoryIo(tree(1000, 1200), { write: new Error("x") }),
      memoryIo(tree(1000, 1200), { rename: new Error("x") }),
      memoryIo(tree(1000, 1200), { loseWrite: true }),
      memoryIo(tree(1000, counter.MAX_VERSION_CODE)),
    ]) {
      expect(() => counter.incrementBuildNumber(ROOT, { io })).toThrow(
        counter.BuildNumberError,
      );
    }
  });
});

describe("on a real filesystem", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vesta-build-number-"));
    fs.writeFileSync(counter.seedPath(dir), "VERSION_CODE=1000\n", "utf8");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("bootstraps, then round-trips through the temp-file-and-rename path", () => {
    expect(fs.existsSync(counter.counterPath(dir))).toBe(false);

    expect(counter.incrementBuildNumber(dir).next).toBe(1001);
    expect(counter.readBuildNumber(dir)).toBe(1001);
    expect(counter.incrementBuildNumber(dir).next).toBe(1002);
    expect(counter.readBuildNumber(dir)).toBe(1002);

    expect(fs.existsSync(path.join(dir, counter.TEMP_FILENAME))).toBe(false);
    expect(fs.readFileSync(counter.counterPath(dir), "utf8")).toBe(
      counter.formatCounterFile(1002),
    );
    // and the tracked floor is exactly as committed
    expect(fs.readFileSync(counter.seedPath(dir), "utf8")).toBe("VERSION_CODE=1000\n");
  });

  it("refuses a directory with no seed in it", () => {
    fs.rmSync(counter.seedPath(dir));
    expect(() => counter.readBuildNumber(dir)).toThrow(/is missing/);
  });
});

describe("the repository's own seed", () => {
  const MOBILE_ROOT = path.resolve(__dirname, "..", "..");

  it("is tracked, parses, and is the documented floor", () => {
    const text = fs.readFileSync(counter.seedPath(MOBILE_ROOT), "utf8");
    // Raised from 1000 to 1200 on 2026-12-01 (SDK 58 migration): builds through
    // 1116 had been consumed, and a fresh worktree must never reissue them.
    expect(counter.parseBuildNumber(text, counter.SEED_FILENAME)).toBe(1200);
  });
});
