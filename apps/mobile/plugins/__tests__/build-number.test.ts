// The build counter's contract, which is mostly about refusing.
//
// Numbers are allocated under a lock from state shared by every worktree of a
// clone (<git-common-dir>/vesta-build-numbers/), recorded in an append-only
// ledger before any counter moves, and never below the tracked seed or any
// checkout's old per-checkout counter. A returned number is a promise that no
// other APK on this machine carries it; when the state cannot be trusted the
// only way to keep that promise is to not return one.
//
// Most tests run against real temporary directories laid out like a clone
// (a .git directory, linked worktrees with .git files), because the git
// layout discovery and the O_EXCL lock are the parts worth proving on a real
// filesystem. Fault injection wraps the real filesystem.

/* eslint-disable @typescript-eslint/no-require-imports */

import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const MODULE = path.resolve(__dirname, "..", "build-number.js");
const counter = require(MODULE);

type Env = Record<string, string | undefined>;
const NO_ENV: Env = {};
const NOW = () => new Date("2026-12-02T12:00:00.000Z");

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-build-number-"));
  tempDirs.push(d);
  return d;
}

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

const SHA = "0123456789abcdef0123456789abcdef01234567";

// #106: a fixture's temporary directory may itself lie inside a real checkout
// (TEMP pointed into the project). Discovery walks up to the nearest .git, so a
// fixture without its own .git would find the real repository and allocate
// from its shared state. Such fixtures therefore run behind this fence: every
// path outside the fixture is reported missing to reads and refused to writes,
// so nothing above the fixture can be discovered or touched.
function fenced(fixture: string) {
  const top = path.resolve(fixture);
  const inside = (p: unknown) => {
    const rel = path.relative(top, path.resolve(String(p)));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const fail = (code: string, p: unknown) => Object.assign(new Error(`${code}: outside the test fixture: ${String(p)}`), { code });
  const guard =
    (code: string, f: (...a: never[]) => unknown) =>
    (p: unknown, ...rest: unknown[]) => {
      if (!inside(p)) throw fail(code, p);
      return (f as (...a: unknown[]) => unknown)(p, ...rest);
    };
  return {
    statSync: guard("ENOENT", fs.statSync),
    readFileSync: guard("ENOENT", fs.readFileSync),
    readdirSync: guard("ENOENT", fs.readdirSync),
    writeFileSync: guard("EACCES", fs.writeFileSync),
    appendFileSync: guard("EACCES", fs.appendFileSync),
    mkdirSync: guard("EACCES", fs.mkdirSync),
    unlinkSync: guard("EACCES", fs.unlinkSync),
    renameSync: (from: string, to: string) => {
      if (!inside(from)) throw fail("EACCES", from);
      if (!inside(to)) throw fail("EACCES", to);
      fs.renameSync(from, to);
    },
  };
}

/** A source tree with no .git of its own, fenced so it cannot see one above it. */
function makeTreeWithoutGit(seed = 1000) {
  const fixture = tmp();
  const mobile = path.join(fixture, "apps", "mobile");
  write(counter.seedPath(mobile), `VERSION_CODE=${seed}\n`);
  return { mobile, io: fenced(fixture) };
}

// Second line of defence for #106: whatever the fixtures do, the real
// repository's shared allocator state must be byte-identical afterwards.
function realAllocatorSnapshot(): Record<string, string | null> | null {
  let dir: string;
  try {
    dir = counter.locateSharedState(path.resolve(__dirname, "..", ".."), { env: NO_ENV }).dir;
  } catch {
    return null; // a source distribution without git has no shared state to protect
  }
  const snap: Record<string, string | null> = {};
  for (const name of [counter.SHARED_COUNTER_FILENAME, counter.LEDGER_FILENAME, counter.LOCK_FILENAME]) {
    const file = path.join(dir, name);
    snap[name] = fs.existsSync(file) ? fs.readFileSync(file, "latin1") : null;
  }
  return snap;
}
const realAllocatorBefore = realAllocatorSnapshot();
afterAll(() => {
  expect(realAllocatorSnapshot()).toEqual(realAllocatorBefore);
});

/** A main checkout: <root>/.git (directory) and <root>/apps/mobile with a seed. */
function makeRepo(seed = 1000): { root: string; mobile: string; git: string } {
  const root = tmp();
  const git = path.join(root, ".git");
  write(path.join(git, "HEAD"), "ref: refs/heads/main\n");
  write(path.join(git, "refs", "heads", "main"), SHA + "\n");
  const mobile = path.join(root, "apps", "mobile");
  write(counter.seedPath(mobile), `VERSION_CODE=${seed}\n`);
  return { root, mobile, git };
}

/** A linked worktree under <root>/.worktrees/<name>, registered as git does it. */
function addWorktree(root: string, name: string, seed = 1000): string {
  const wt = path.join(root, ".worktrees", name);
  const admin = path.join(root, ".git", "worktrees", name);
  write(path.join(wt, ".git"), `gitdir: ${admin.split(path.sep).join("/")}\n`);
  write(path.join(admin, "gitdir"), path.join(wt, ".git").split(path.sep).join("/") + "\n");
  write(path.join(admin, "commondir"), "../..\n");
  write(path.join(admin, "HEAD"), `ref: refs/heads/${name}\n`);
  const mobile = path.join(wt, "apps", "mobile");
  write(counter.seedPath(mobile), `VERSION_CODE=${seed}\n`);
  return mobile;
}

function sharedDir(root: string) {
  return path.join(root, ".git", counter.SHARED_DIRNAME);
}

function ledgerLines(dir: string): Record<string, unknown>[] {
  const file = path.join(dir, counter.LEDGER_FILENAME);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

function readCounter(file: string): number {
  return counter.parseBuildNumber(fs.readFileSync(file, "utf8"), file);
}

function allocate(mobile: string, extra: Record<string, unknown> = {}) {
  return counter.incrementBuildNumber(mobile, { env: NO_ENV, now: NOW, ...extra });
}

// ---------------------------------------------------------------------------

describe("parseBuildNumber", () => {
  const FILE = "version.properties";

  it("reads the number out of a file this module wrote", () => {
    expect(counter.parseBuildNumber(counter.formatCounterFile(1000), FILE)).toBe(1000);
  });

  it("ignores comments, blank lines and CRLF", () => {
    expect(counter.parseBuildNumber("# c\r\n\r\n!x\r\n  VERSION_CODE = 1041  \r\n", FILE)).toBe(1041);
  });

  it("accepts zero and Android's maximum", () => {
    expect(counter.parseBuildNumber("VERSION_CODE=0\n", FILE)).toBe(0);
    expect(counter.parseBuildNumber("VERSION_CODE=2100000000\n", FILE)).toBe(counter.MAX_VERSION_CODE);
  });

  it.each([
    ["VERSION_CODE=TWO\n", /not a non-negative integer/],
    ["VERSION_CODE=\n", /not a non-negative integer/],
    ["VERSION_CODE=-1000\n", /not a non-negative integer/],
    ["VERSION_CODE=1.5\n", /not a non-negative integer/],
    ["VERSION_CODE=0x10\n", /not a non-negative integer/],
    ["VERSION_CODE=0008\n", /not a non-negative integer/],
    ["VERSION_CODE\n", /not KEY=VALUE/],
    ["BUILD=3\n", /unexpected key/],
    ["# nothing here\n", /no VERSION_CODE line/],
    ["VERSION_CODE=3\nVERSION_CODE=9\n", /undecidable/],
    ["VERSION_CODE=2100000001\n", /maximum versionCode/],
    ["VERSION_CODE=99999999999999999999\n", /maximum versionCode/],
  ])("refuses %j", (text, message) => {
    expect(() => counter.parseBuildNumber(text, FILE)).toThrow(message);
  });
});

// ---------------------------------------------------------------------------

describe("task classification", () => {
  it.each([
    [[]], // no task: help, or an IDE sync
    [["help"]],
    [["tasks"]],
    [["tasks", "--all"]], // build 1204 was consumed by exactly this
    [[":app:tasks", "--all"]],
    [["properties"]],
    [["dependencies", "--configuration", "releaseRuntimeClasspath"]],
    [["app:dependencies"]],
    [["clean"]],
    [[":app:clean"]],
    [["signingReport"]],
    [["wrapper", "--gradle-version", "9.4.1"]],
    [["lint"]],
    [["lintDebug"]],
    [[":app:lintRelease"]],
    [["lintVitalRelease"]],
    [["lintFix"]],
    [["updateLintBaseline"]],
    [["test"]],
    [["testDebugUnitTest"]], // build 1205 was consumed by exactly this
    [[":app:testReleaseUnitTest"]], // build 1203
    [[":app:testDebugUnitTest", "--tests", "com.postcog.lodnarb.RouterSha256Test"]],
    [["testDebugUnitTest", "--tests=com.postcog.lodnarb.*"]],
    [["check"]],
    [["clean", "lint", "testDebugUnitTest"]],
  ])("does not consume for %j", (tasks) => {
    expect(counter.shouldConsumeBuildNumber(tasks)).toBe(false);
  });

  it.each([
    [["assembleRelease"]],
    [["assembleDebug"]],
    [[":app:assembleRelease"]],
    [["bundleRelease"]], // an AAB
    [["installDebug"]],
    [["packageRelease"]],
    [["build"]], // assembles
    [["connectedDebugAndroidTest"]], // installs an APK
    [["assembleDebugAndroidTest"]],
    [["connectedCheck"]],
    [["aR"]], // a Gradle abbreviation is not recognised, so it consumes
    [["clean", "assembleRelease"]],
    [["lint", "assembleRelease"]],
    [["assembleRelease", "-PlodnarbExpectedProfile=full"]],
    [["someTaskNobodyListed"]],
    [["testing"]], // not the unit-test family
  ])("consumes for %j", (tasks) => {
    expect(counter.shouldConsumeBuildNumber(tasks)).toBe(true);
  });

  it("does not consume on a dry run, whatever was asked for", () => {
    expect(counter.shouldConsumeBuildNumber(["assembleRelease"], { dryRun: true })).toBe(false);
  });

  it("strips options and their values, keeps task names", () => {
    expect(
      counter.requestedTasks([":app:testDebugUnitTest", "--tests", "Foo", "--all", "-PlodnarbX=1", ":app:assembleRelease"]),
    ).toEqual(["testDebugUnitTest", "assembleRelease"]);
  });

  // An unknown option's following token is read as a task: the safe direction.
  it("reads the token after an unknown option as a task", () => {
    expect(counter.requestedTasks(["lint", "--mystery", "value"])).toEqual(["lint", "value"]);
    expect(counter.shouldConsumeBuildNumber(["lint", "--mystery", "value"])).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe("locating the shared state", () => {
  it("uses <root>/.git/vesta-build-numbers in a main checkout", () => {
    const { root, mobile } = makeRepo();
    const state = counter.locateSharedState(mobile, { env: NO_ENV });
    expect(state).toMatchObject({ mode: "git", dir: sharedDir(root), mainRoot: root });
  });

  it("resolves a linked worktree to the SAME directory", () => {
    const { root } = makeRepo();
    const wt = addWorktree(root, "e58");
    const state = counter.locateSharedState(wt, { env: NO_ENV });
    expect(state.dir).toBe(sharedDir(root));
    expect(state.worktreeRoot).toBe(path.join(root, ".worktrees", "e58"));
  });

  it("refuses a common directory that is not a .git inside a working tree", () => {
    const outer = tmp();
    const mobile = path.join(outer, "src", "apps", "mobile");
    write(counter.seedPath(mobile), "VERSION_CODE=1000\n");
    const separate = path.join(outer, "gitdata");
    write(path.join(separate, "HEAD"), "ref: refs/heads/main\n");
    write(path.join(outer, "src", ".git"), `gitdir: ${separate}\n`);
    expect(() => counter.locateSharedState(mobile, { env: NO_ENV })).toThrow(/not a `.git` directory/);
  });

  it("refuses to allocate without git unless standalone mode is asked for", () => {
    const { mobile, io } = makeTreeWithoutGit();
    expect(() => counter.incrementBuildNumber(mobile, { env: NO_ENV, io })).toThrow(/LODNARB_BUILD_NUMBERS=standalone/);
    expect(fs.existsSync(counter.counterPath(mobile))).toBe(false);
  });

  it("allocates in standalone mode inside the source tree, and says so", () => {
    const { mobile, io } = makeTreeWithoutGit();
    const notes: string[] = [];
    const env = { LODNARB_BUILD_NUMBERS: "standalone" };
    const r = counter.incrementBuildNumber(mobile, { env, io, now: NOW, onNote: (n: string) => notes.push(n) });
    expect(r).toMatchObject({ next: 1001, mode: "standalone" });
    expect(counter.incrementBuildNumber(mobile, { env, io }).next).toBe(1002);
    const dir = path.join(mobile, counter.STANDALONE_DIRNAME);
    expect(ledgerLines(dir).map((l) => l.n)).toEqual([1001, 1002]);
    expect(notes.join("\n")).toMatch(/unique within this source tree only/);
  });

  it("refuses standalone mode inside a git checkout", () => {
    const { mobile } = makeRepo();
    expect(() => counter.incrementBuildNumber(mobile, { env: { LODNARB_BUILD_NUMBERS: "standalone" } })).toThrow(
      /for source trees without git/,
    );
  });

  it("refuses an unknown mode value", () => {
    const { mobile } = makeRepo();
    expect(() => counter.incrementBuildNumber(mobile, { env: { LODNARB_BUILD_NUMBERS: "shared" } })).toThrow(/not understood/);
  });

  // Prebuild and `expo config` only read: a source distribution with no git
  // can prebuild, and reading never touches the shared state.
  it("reads without git and without creating shared state", () => {
    const { mobile, io } = makeTreeWithoutGit();
    expect(counter.readBuildNumber(mobile, { env: NO_ENV, io })).toBe(1000);
    const { root, mobile: m2 } = makeRepo();
    expect(counter.readBuildNumber(m2, { env: NO_ENV })).toBe(1000);
    expect(fs.existsSync(sharedDir(root))).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("allocation", () => {
  it("bootstraps a fresh clone at seed + 1 and records it everywhere", () => {
    const { root, mobile } = makeRepo(1000);
    const r = allocate(mobile, { tasks: [":app:assembleRelease"] });
    expect(r).toMatchObject({ next: 1001, bootstrapped: true, mode: "git" });
    expect(readCounter(counter.counterPath(mobile))).toBe(1001);
    expect(readCounter(path.join(sharedDir(root), counter.SHARED_COUNTER_FILENAME))).toBe(1001);
    expect(ledgerLines(sharedDir(root))).toEqual([
      {
        v: 1,
        event: "allocate",
        n: 1001,
        at: "2026-12-02T12:00:00.000Z",
        mode: "git",
        checkout: "apps/mobile",
        ref: "refs/heads/main",
        commit: SHA,
        tasks: [":app:assembleRelease"],
        after: { source: "seed", value: 1000 },
      },
    ]);
    // the lock is released
    expect(fs.existsSync(path.join(sharedDir(root), counter.LOCK_FILENAME))).toBe(false);
  });

  it("hands out a different, increasing number every time", () => {
    const { mobile } = makeRepo(1000);
    expect([allocate(mobile).next, allocate(mobile).next, allocate(mobile).next]).toEqual([1001, 1002, 1003]);
  });

  it("never writes the tracked seed", () => {
    const { mobile } = makeRepo(1000);
    const before = fs.readFileSync(counter.seedPath(mobile), "utf8");
    allocate(mobile);
    allocate(mobile);
    expect(fs.readFileSync(counter.seedPath(mobile), "utf8")).toBe(before);
  });

  it("raises to a seed above every counter", () => {
    const { mobile } = makeRepo(1200);
    write(counter.counterPath(mobile), counter.formatCounterFile(850));
    expect(allocate(mobile)).toMatchObject({ next: 1201, raisedFrom: "seed" });
  });

  it("gives two worktrees of one clone distinct numbers", () => {
    const { root, mobile } = makeRepo(1000);
    const a = addWorktree(root, "a");
    const b = addWorktree(root, "b");
    const issued = [allocate(a).next, allocate(b).next, allocate(mobile).next, allocate(a).next];
    expect(issued).toEqual([1001, 1002, 1003, 1004]);
    // each checkout's counter is the number IT was given — what its config plugin reads
    expect(readCounter(counter.counterPath(a))).toBe(1004);
    expect(readCounter(counter.counterPath(b))).toBe(1002);
    expect(readCounter(counter.counterPath(mobile))).toBe(1003);
  });
});

// ---------------------------------------------------------------------------

describe("migration from per-checkout counters", () => {
  // This machine's real shape on 2026-12-02: main checkout 1116 (seed 1000),
  // the SDK 58 worktree 1205 (seed 1200), no shared state yet.
  it("continues above every existing checkout's counter", () => {
    const { root, mobile } = makeRepo(1000);
    write(counter.counterPath(mobile), counter.formatCounterFile(1116));
    const e58 = addWorktree(root, "e58", 1200);
    write(counter.counterPath(e58), counter.formatCounterFile(1205));

    // Allocating from the MAIN checkout must not reissue the worktree's numbers.
    const r = allocate(mobile);
    expect(r).toMatchObject({ next: 1206, previous: 1116, raisedFrom: expect.stringContaining("worktree") });
    expect(allocate(e58).next).toBe(1207);
  });

  it("keeps honouring an old-allocator checkout that advances on its own", () => {
    const { root, mobile } = makeRepo(1000);
    const old = addWorktree(root, "old");
    write(counter.counterPath(old), counter.formatCounterFile(1300)); // the old allocator ran
    expect(allocate(mobile).next).toBe(1301);
  });

  it("adopt records the high-water mark so it survives a removed worktree", () => {
    const { root, mobile } = makeRepo(1000);
    write(counter.counterPath(mobile), counter.formatCounterFile(1116));
    const e58 = addWorktree(root, "e58", 1200);
    write(counter.counterPath(e58), counter.formatCounterFile(1205));

    const adopted = counter.adoptExistingCounters(mobile, { env: NO_ENV, now: NOW });
    expect(adopted).toMatchObject({ highWater: 1205, changed: true });
    // idempotent
    expect(counter.adoptExistingCounters(mobile, { env: NO_ENV, now: NOW }).changed).toBe(false);
    expect(ledgerLines(sharedDir(root)).filter((l) => l.event === "adopt")).toHaveLength(1);

    // the worktree goes away — its counter with it
    fs.rmSync(path.join(root, ".worktrees"), { recursive: true });
    fs.rmSync(path.join(root, ".git", "worktrees"), { recursive: true });
    expect(allocate(mobile).next).toBe(1206);
  });

  it("skips a registered worktree whose directory is gone", () => {
    const { root, mobile } = makeRepo(1000);
    addWorktree(root, "gone");
    fs.rmSync(path.join(root, ".worktrees", "gone"), { recursive: true });
    expect(allocate(mobile).next).toBe(1001);
  });

  it("refuses when another checkout's counter is malformed", () => {
    const { root, mobile } = makeRepo(1000);
    const other = addWorktree(root, "other");
    write(counter.counterPath(other), "VERSION_CODE=???\n");
    expect(() => allocate(mobile)).toThrow(counter.counterPath(other));
    expect(fs.existsSync(counter.counterPath(mobile))).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("importing history", () => {
  it("parses numbers, ranges and notes", () => {
    expect(counter.parseHistory("# c\n1104-1106 polish\n1116\n", "h")).toEqual([
      { n: 1104, note: "polish" },
      { n: 1105, note: "polish" },
      { n: 1106, note: "polish" },
      { n: 1116, note: null },
    ]);
  });

  it.each([["11x4\n"], ["1110-1100\n"], ["0012\n"], ["1-99999\n"]])("refuses %j", (text) => {
    expect(() => counter.parseHistory(text, "h")).toThrow(counter.BuildNumberError);
  });

  it("records each number once, raises the shared counter, and consumes nothing", () => {
    const { root, mobile } = makeRepo(1000);
    const entries = counter.parseHistory("1104-1106 a\n1300 b\n", "h");
    expect(counter.importHistory(mobile, entries, { env: NO_ENV, now: NOW, source: "h" })).toMatchObject({
      added: 4,
      shared: 1300,
    });
    expect(counter.importHistory(mobile, entries, { env: NO_ENV, now: NOW, source: "h" })).toMatchObject({
      added: 0,
      skipped: 4,
    });
    expect(ledgerLines(sharedDir(root)).map((l) => l.n)).toEqual([1104, 1105, 1106, 1300]);
    expect(fs.existsSync(counter.counterPath(mobile))).toBe(false);
    expect(allocate(mobile).next).toBe(1301);
  });

  it("never lowers the shared counter", () => {
    const { root, mobile } = makeRepo(1000);
    allocate(mobile);
    allocate(mobile); // shared 1002
    counter.importHistory(mobile, [{ n: 900, note: null }], { env: NO_ENV });
    expect(readCounter(path.join(sharedDir(root), counter.SHARED_COUNTER_FILENAME))).toBe(1002);
  });
});

// ---------------------------------------------------------------------------

describe("failed builds keep their numbers", () => {
  // Allocation happens at configuration time; compilation fails later. The
  // number is already in the ledger and both counters.
  it("does not reissue a number whose build then failed", () => {
    const { root, mobile } = makeRepo(1000);
    const failed = allocate(mobile, { tasks: ["assembleRelease"] }).next;
    // ...compilation fails; nothing runs the allocator again...
    expect(allocate(mobile).next).toBe(failed + 1);
    expect(ledgerLines(sharedDir(root)).map((l) => l.n)).toEqual([1001, 1002]);
  });

  // The ledger is written first. A process that dies after the ledger line
  // and before the counters still leaves the number recorded.
  it("survives a crash between the ledger and the counters", () => {
    const { root, mobile } = makeRepo(1000);
    allocate(mobile); // 1001
    const crash = {
      renameSync: (from: string, to: string) => {
        if (to.endsWith(counter.SHARED_COUNTER_FILENAME)) throw new Error("killed");
        fs.renameSync(from, to);
      },
    };
    expect(() => allocate(mobile, { io: crash })).toThrow(/could not be persisted/);
    expect(ledgerLines(sharedDir(root)).map((l) => l.n)).toEqual([1001, 1002]);
    expect(readCounter(counter.counterPath(mobile))).toBe(1001); // never reached
    expect(fs.existsSync(path.join(sharedDir(root), counter.LOCK_FILENAME))).toBe(false); // released
    expect(allocate(mobile).next).toBe(1003); // 1002 is not reissued
  });

  it("refuses when the ledger append fails, and moves no counter", () => {
    const { root, mobile } = makeRepo(1000);
    allocate(mobile);
    const full = {
      appendFileSync: () => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      },
    };
    expect(() => allocate(mobile, { io: full })).toThrow(/ENOSPC/);
    expect(readCounter(counter.counterPath(mobile))).toBe(1001);
    expect(readCounter(path.join(sharedDir(root), counter.SHARED_COUNTER_FILENAME))).toBe(1001);
  });

  it("refuses a write that does not read back", () => {
    const { mobile } = makeRepo(1000);
    const lossy = {
      writeFileSync: (p: string, data: string, opts: fs.WriteFileOptions) => {
        if (String(p).endsWith(".tmp")) {
          fs.writeFileSync(p, "VERSION_CODE=1\n", "utf8"); // wrote something else
          return;
        }
        fs.writeFileSync(p, data, opts);
      },
    };
    expect(() => allocate(mobile, { io: lossy })).toThrow(/but the file reads/);
  });
});

// ---------------------------------------------------------------------------

describe("malformed state stops allocation", () => {
  function sharedFile(root: string, name: string) {
    return path.join(sharedDir(root), name);
  }

  it.each([
    ["a non-JSON ledger line", "not json\n", /not a JSON record/],
    ["a record of the wrong version", '{"v":2,"event":"allocate","n":5}\n', /not a version-1 ledger record/],
    ["an unknown event", '{"v":1,"event":"burn","n":5}\n', /not a version-1 ledger record/],
    ["a non-numeric n", '{"v":1,"event":"allocate","n":"5"}\n', /`n` is not a build number/],
    ["a blank line inside", '{"v":1,"event":"allocate","n":5}\n\n{"v":1,"event":"allocate","n":6}\n', /blank line/],
    ["a truncated last line", '{"v":1,"event":"allocate","n":5}\n{"v":1,"ev', /not a JSON record/],
  ])("refuses %s", (_label, ledger, message) => {
    const { root, mobile } = makeRepo(1000);
    write(sharedFile(root, counter.LEDGER_FILENAME), ledger);
    expect(() => allocate(mobile)).toThrow(message);
    expect(fs.existsSync(counter.counterPath(mobile))).toBe(false);
    expect(fs.readFileSync(sharedFile(root, counter.LEDGER_FILENAME), "utf8")).toBe(ledger);
    expect(fs.existsSync(sharedFile(root, counter.LOCK_FILENAME))).toBe(false);
  });

  it("refuses a malformed shared counter", () => {
    const { root, mobile } = makeRepo(1000);
    write(sharedFile(root, counter.SHARED_COUNTER_FILENAME), "VERSION_CODE=x\n");
    expect(() => allocate(mobile)).toThrow(/not a non-negative integer/);
  });

  it("refuses a malformed local counter instead of resetting it", () => {
    const { mobile } = makeRepo(1000);
    write(counter.counterPath(mobile), "VERSION_CODE=???\n");
    expect(() => allocate(mobile)).toThrow(counter.BuildNumberError);
    expect(fs.readFileSync(counter.counterPath(mobile), "utf8")).toBe("VERSION_CODE=???\n");
  });

  it("refuses a missing or malformed seed", () => {
    const { mobile } = makeRepo(1000);
    fs.rmSync(counter.seedPath(mobile));
    expect(() => allocate(mobile)).toThrow(/is missing/);
    write(counter.seedPath(mobile), "VERSION_CODE=TWO\n");
    expect(() => allocate(mobile)).toThrow(/not a non-negative integer/);
  });

  it("refuses to exceed Android's maximum", () => {
    const { mobile } = makeRepo(1000);
    write(counter.counterPath(mobile), counter.formatCounterFile(counter.MAX_VERSION_CODE));
    expect(() => allocate(mobile)).toThrow(/would exceed/);
  });

  it("waits for, then refuses, a lock it cannot take — and never breaks it", () => {
    const { root, mobile } = makeRepo(1000);
    const lock = sharedFile(root, counter.LOCK_FILENAME);
    write(lock, '{"pid":4242,"host":"h","at":"x"}\n');
    expect(() => allocate(mobile, { lockTimeoutMs: 0, sleep: () => undefined })).toThrow(/"pid":4242/);
    expect(fs.readFileSync(lock, "utf8")).toContain("4242"); // still there
    expect(fs.existsSync(counter.counterPath(mobile))).toBe(false);
    fs.rmSync(lock);
    expect(allocate(mobile).next).toBe(1001);
  });
});

// ---------------------------------------------------------------------------

describe("concurrent allocation", () => {
  // Real processes, real O_EXCL lock: every number distinct, none lost.
  it("never issues one number twice across processes and worktrees", async () => {
    const { root, mobile } = makeRepo(1000);
    const roots = [mobile, addWorktree(root, "w1"), addWorktree(root, "w2"), addWorktree(root, "w3")];
    const script = path.join(tmp(), "alloc.js");
    write(
      script,
      [
        "const c = require(process.argv[2]);",
        "const out = [];",
        "for (let i = 0; i < 5; i++) out.push(c.incrementBuildNumber(process.argv[3], { env: {} }).next);",
        "process.stdout.write(JSON.stringify(out));",
      ].join("\n"),
    );
    const run = (target: string) =>
      new Promise<number[]>((resolve, reject) => {
        const child = spawn(process.execPath, [script, MODULE, target]);
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
      });
    const results = await Promise.all([...roots, ...roots].map(run));
    const all = results.flat().sort((a, b) => a - b);
    expect(all).toHaveLength(40);
    expect(new Set(all).size).toBe(40);
    expect(all[0]).toBe(1001);
    expect(all[39]).toBe(1040);
    expect(
      ledgerLines(sharedDir(root))
        .map((l) => l.n as number)
        .sort((a, b) => a - b),
    ).toEqual(all);
    // every process's own numbers increase
    for (const r of results) expect([...r].sort((a, b) => a - b)).toEqual(r);
  }, 60000);
});

// ---------------------------------------------------------------------------

describe("the repository's own seed", () => {
  const MOBILE_ROOT = path.resolve(__dirname, "..", "..");

  const seed = () => counter.parseBuildNumber(fs.readFileSync(counter.seedPath(MOBILE_ROOT), "utf8"), counter.SEED_FILENAME);

  it("is tracked, parses, and is the documented floor", () => {
    // The last build made on the PC before the first one on GitHub; see the seed's comment.
    expect(seed()).toBe(14054);
  });

  it("keeps a first build on GitHub above every app made before, also with a wrong clock", () => {
    const env = { GITHUB_ACTIONS: "true", LODNARB_BUILD_NUMBERS: "github" };
    for (const now of ["2020-01-01", "2026-12-29T05:00Z", "2027-01-01"]) {
      const { next } = allocate(makeRepo(seed()).mobile, { env, now: () => new Date(now) });
      expect(next).toBeGreaterThan(14054);
      expect(next % 2).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------

describe("numbers from two places that cannot see each other", () => {
  const at = (minutes: number) => new Date(counter.LANE_EPOCH + minutes * 60000);
  const GITHUB = { GITHUB_ACTIONS: "true", LODNARB_BUILD_NUMBERS: "github" };

  it("the later build has the higher number, wherever it was made", () => {
    const pc = makeRepo(2000).mobile;
    let last = 1223; // the app on the phone when the rule began
    for (const [minutes, where] of [[600, "pc"], [640, "github"], [641, "pc"], [700, "github"], [9000, "github"], [9001, "pc"]] as const) {
      // Every GitHub run is a fresh checkout that knows only the seed.
      const mobile = where === "pc" ? pc : makeRepo(2000).mobile;
      const r = allocate(mobile, { env: where === "pc" ? NO_ENV : GITHUB, now: () => at(minutes) });
      expect(r.next).toBeGreaterThan(last);
      expect(r.next % 2).toBe(where === "pc" ? 0 : 1);
      last = r.next;
    }
  });

  it("never repeats a number within a minute, or when the clock runs back", () => {
    const { mobile } = makeRepo(2000);
    const issued = [600, 600, 600, 10].map((m) => allocate(mobile, { now: () => at(m) }).next);
    expect(issued).toEqual([3200, 3202, 3204, 3206]);
  });

  it("the PC keeps counting by one below the base", () => {
    expect(counter.nextLaneNumber(1223, at(600), false)).toBe(1224);
    expect(counter.nextLaneNumber(1223, at(600), true)).toBe(3201);
  });

  it("GitHub mode is refused elsewhere, and leaves a clone's shared numbering alone", () => {
    const { root, mobile } = makeRepo(2000);
    expect(() => allocate(mobile, { env: { LODNARB_BUILD_NUMBERS: "github" } })).toThrow(/GitHub Actions only/);
    allocate(mobile, { env: GITHUB, now: () => at(600) });
    expect(fs.existsSync(sharedDir(root))).toBe(false);
    expect(ledgerLines(path.join(mobile, counter.STANDALONE_DIRNAME)).map((l) => l.n)).toEqual([3201]);
  });
});
