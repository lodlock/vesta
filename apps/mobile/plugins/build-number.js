// The Android build counter: allocate a build number no other APK on this
// machine has carried, record that it was allocated, or fail loudly.
//
// GAPS ARE FINE, REUSE IS NOT
//
//   A failed build, an aborted build, an unrecognised task: all consume a
//   number. 1201 → 1204 → 1205 is expected and harmless. The invariant that
//   matters is that two distinct APKs never share a number, so every doubt
//   here — a malformed file, a lock that cannot be taken, a write that does not
//   read back — throws, and the build stops. There is no fallback value: a
//   fabricated one is exactly how two APKs come to claim one build number.
//
// THE STATE
//
//   apps/mobile/version.properties.seed   TRACKED. The repository's floor: the
//                                         lowest number any clone may issue.
//                                         Moved rarely and by hand. Never
//                                         written here.
//   apps/mobile/version.properties        GITIGNORED, per checkout. "The
//                                         number THIS tree was last given."
//                                         The Expo config plugin reads it, so
//                                         the manifest and the Diagnostics
//                                         screen agree (see below).
//   <git-common-dir>/vesta-build-numbers/ SHARED by every worktree of this
//       counter.properties                clone, never tracked (it lives in
//       ledger.jsonl                      the repository's .git directory,
//       lock                              which is inside the project root).
//                                         The machine-wide high-water mark, an
//                                         append-only record of every number
//                                         allocated, and the allocation lock.
//
//   All counters use one strict one-key format, `VERSION_CODE=1205`.
//
// THE RULE
//
//   next = 1 + max( tracked seed,          (from 2000 on also at least the
//                                           clock's number, and even; see
//                                           LANE_BASE)
//                   this checkout's counter,
//                   the shared counter,
//                   the highest number in the ledger,
//                   every other registered worktree's counter )
//
//   taken under an exclusive lock, written to the ledger FIRST, then to the
//   shared counter, then to this checkout's counter. The ledger is the record
//   of truth: if the process dies after the ledger line and before the
//   counters, the next allocation still sees the number in the ledger.
//
//   Reading the other worktrees' old per-checkout counters is the transition
//   rule. A branch that still runs the previous allocator (max(local, seed)+1,
//   no shared state) advances only its own version.properties; the shared
//   allocator reads that file on every allocation, so it never issues a number
//   such a branch has already used. The reverse is NOT protected — the old
//   allocator cannot see the shared counter — which is why old-allocator
//   checkouts must adopt this file before they build again. See
//   docs/build-numbers.md.
//
// WHO ADVANCES IT, AND WHEN
//
//   `--for-invocation` is called once per Gradle invocation, from the block
//   plugins/with-build-number.js appends to android/app/build.gradle, at
//   CONFIGURATION time:
//
//     gradle configuration  → --for-invocation → allocate 1206, persist
//                             → android.defaultConfig.versionCode = 1206
//     ...task execution...
//     createExpoConfig task → getConfig() → with-build-number.js READS this
//                             checkout's counter: 1206
//
//   Configuration finishes before any task executes, so the manifest and the
//   embedded Expo config carry the same number. That is why the config plugin
//   reads THIS checkout's counter and never the shared one: another worktree
//   may allocate 1207 while this build is still packaging 1206.
//
//   Nothing else increments. `expo prebuild`, `npx expo config`, Metro: they
//   only read, and reading never touches the shared state, so a source
//   distribution with no git can still prebuild.
//
// WHICH INVOCATIONS CONSUME A NUMBER
//
//   See {@link shouldConsumeBuildNumber}. An invocation consumes no number when
//   every requested task is known to produce no app artifact: listings and
//   reports, clean, lint, JVM unit tests, `check`, a --dry-run. Command-line
//   options (`--all`, `--tests Foo`) are not task names. Any other task —
//   assemble*, bundle*, install*, an abbreviation, a name nobody listed —
//   consumes one, because a spare gap costs nothing and a missed increment
//   means two APKs claiming one number.
//
// SOURCE DISTRIBUTIONS WITHOUT GIT
//
//   With no .git there is no common directory to share. Allocation then
//   refuses unless LODNARB_BUILD_NUMBERS=standalone, which keeps the same
//   ledger, counter and lock in apps/mobile/.build-numbers/ (gitignored). The
//   numbers are then unique within that one source tree only, and the build
//   says so. Standalone mode is refused inside a git checkout: it would split
//   the machine's numbering in two.
//
// WHAT THIS CANNOT DO
//
//   Guarantee uniqueness across machines or across separate clones. Each clone
//   has its own .git and so its own shared state. The tracked seed bounds the
//   damage; raising it at a checkpoint is the lever.

const fs = require("fs");
const os = require("os");
const path = require("path");

/** The live, per-checkout counter. Gitignored; rewritten by every allocation. */
const COUNTER_FILENAME = "version.properties";

/** The tracked floor. Committed; read on every resolution. */
const SEED_FILENAME = "version.properties.seed";

/** Written while replacing a counter, then renamed over it. */
const TEMP_FILENAME = "version.properties.tmp";

/** The shared state directory's name, inside the git common directory. */
const SHARED_DIRNAME = "vesta-build-numbers";

/** The shared state directory for a standalone (no-git) source tree. */
const STANDALONE_DIRNAME = ".build-numbers";

const SHARED_COUNTER_FILENAME = "counter.properties";
const LEDGER_FILENAME = "ledger.jsonl";
const LOCK_FILENAME = "lock";

/** The environment variable that opts a no-git source tree into standalone mode. */
const MODE_ENV = "LODNARB_BUILD_NUMBERS";

/** The only key a counter file carries. */
const KEY = "VERSION_CODE";

/** Ledger record format version. */
const LEDGER_VERSION = 1;
const LEDGER_EVENTS = new Set(["allocate", "import", "adopt"]);

/** How long an allocation waits for another one to finish before refusing. */
const DEFAULT_LOCK_TIMEOUT_MS = 60000;
const LOCK_POLL_MS = 25;

/**
 * TWO PLACES THAT BUILD: the PC and GitHub. They cannot see each other's
 * numbers, so from LANE_BASE on both take them from the clock:
 *
 *   floor = LANE_BASE + 2 * (whole minutes since LANE_EPOCH)
 *
 * The later build always gets the higher number, wherever it was made. PC
 * numbers are even and GitHub's are odd, so the two never issue the same one.
 * On the PC the rule starts once its high-water mark reaches LANE_BASE, which
 * the tracked seed does. About a million numbers a year; Android's limit is
 * 2,000 years away.
 */
const LANE_BASE = 2000;
const LANE_EPOCH = Date.UTC(2026, 11, 25);
const GITHUB_MODE = "github";

/** The next number after `high` for a lane, at a time. */
function nextLaneNumber(high, now, github) {
  if (!github && high < LANE_BASE) return high + 1;
  const floor = LANE_BASE + 2 * Math.floor((now.getTime() - LANE_EPOCH) / 60000);
  const next = Math.max(high + 1, floor);
  return Math.abs(next % 2) === (github ? 1 : 0) ? next : next + 1;
}

/**
 * Android's hard ceiling for versionCode. Authoritative: nothing here promotes
 * to another numeric type to slip past it.
 */
const MAX_VERSION_CODE = 2100000000;

/**
 * Gradle tasks that produce, package or install no app artifact. An invocation
 * whose requested tasks are ALL in this set (or match
 * {@link NON_ARTIFACT_PATTERNS}) consumes no build number.
 *
 * Getting this wrong in the "should have skipped" direction costs a gap, which
 * is free. Getting it wrong in the other direction means an APK reuses a
 * number. So it is closed: anything not named here consumes a number.
 */
const READ_ONLY_TASKS = new Set([
  "help",
  "tasks",
  "projects",
  "properties",
  "dependencies",
  "dependencyInsight",
  "dependentComponents",
  "buildEnvironment",
  "components",
  "model",
  "outgoingVariants",
  "resolvableConfigurations",
  "javaToolchains",
  "wrapper",
  "init",
  "clean",
  // AGP's reporting tasks.
  "signingReport",
  "androidDependencies",
  "sourceSets",
  // Gradle/Kotlin tooling-API chatter, seen during an IDE sync.
  "prepareKotlinBuildScriptModel",
  "kotlinDslAccessorsReport",
  // Verification that packages nothing: `check` runs lint and the JVM unit
  // tests (connectedCheck, which installs, is NOT here).
  "check",
  "updateLintBaseline",
]);

/**
 * Task-name families that produce no app artifact.
 *
 *   lint, lintDebug, lintRelease, lintFix, lintVitalRelease,
 *   lintAnalyzeDebug, lintReportRelease, …
 *   test, testDebugUnitTest, testReleaseUnitTest, …   (JVM unit tests only;
 *   connected*AndroidTest and assemble*AndroidTest install or build APKs and
 *   are NOT matched.)
 */
const NON_ARTIFACT_PATTERNS = [/^lint([A-Z][A-Za-z0-9]*)?$/, /^test$/, /^test[A-Z][A-Za-z0-9]*UnitTest$/];

/**
 * Task options that take their value as the NEXT command-line token. Gradle
 * leaves task options in `startParameter.taskNames`, so `tasks --all` arrives
 * as ["tasks", "--all"] and `test --tests Foo` as ["test", "--tests", "Foo"].
 * An option is never a task; the value after one of these is never a task.
 * An unlisted option's following token is read as a task name — the safe
 * direction.
 */
const VALUE_TAKING_OPTIONS = new Set([
  "--tests",
  "--configuration",
  "--dependency",
  "--task",
  "--variant",
  "--group",
  "--type",
  "--distribution-type",
  "--gradle-version",
  "--dsl",
  "--project-name",
  "--package",
]);

/** Thrown for every failure here, so callers can recognise them as one class. */
class BuildNumberError extends Error {
  constructor(message) {
    super(message);
    this.name = "BuildNumberError";
  }
}

/** Where the live counter lives for a given project root (apps/mobile). */
function counterPath(projectRoot) {
  return path.join(projectRoot, COUNTER_FILENAME);
}

/** Where the tracked floor lives for a given project root (apps/mobile). */
function seedPath(projectRoot) {
  return path.join(projectRoot, SEED_FILENAME);
}

// ---------------------------------------------------------------------------
// Task classification
// ---------------------------------------------------------------------------

/**
 * The task names in a Gradle command line, with options and their values
 * removed and project paths stripped (":app:assembleRelease" →
 * "assembleRelease").
 *
 * @param {string[]} tokens `gradle.startParameter.taskNames`
 * @returns {string[]}
 */
function requestedTasks(tokens) {
  const names = [];
  const list = tokens || [];
  for (let i = 0; i < list.length; i++) {
    const token = typeof list[i] === "string" ? list[i].trim() : "";
    if (token.length === 0) continue;
    if (token.startsWith("-")) {
      if (!token.includes("=") && VALUE_TAKING_OPTIONS.has(token)) i++;
      continue;
    }
    const colon = token.lastIndexOf(":");
    const name = colon === -1 ? token : token.slice(colon + 1);
    if (name.length > 0) names.push(name);
  }
  return names;
}

/** Whether one simple task name is known to produce no app artifact. */
function isNonArtifactTask(name) {
  return READ_ONLY_TASKS.has(name) || NON_ARTIFACT_PATTERNS.some((re) => re.test(name));
}

/**
 * Whether this Gradle invocation should consume a build number.
 *
 * Decided from `gradle.startParameter` because that is the only description of
 * the invocation available during configuration, and the number has to be
 * assigned during configuration for the manifest to carry it.
 *
 * @param {string[]} taskNames e.g. ["clean", ":app:assembleRelease"]
 * @param {{dryRun?: boolean}} [options]
 * @returns {boolean}
 */
function shouldConsumeBuildNumber(taskNames, options = {}) {
  // `gradlew --dry-run assembleRelease` runs nothing.
  if (options.dryRun) return false;
  const names = requestedTasks(taskNames);
  // No task: Gradle runs `help`; an IDE sync fetches models.
  if (names.length === 0) return false;
  // One artifact-producing (or unrecognised) task is enough.
  return !names.every(isNonArtifactTask);
}

// ---------------------------------------------------------------------------
// The counter file format
// ---------------------------------------------------------------------------

/** This checkout's counter file, for a given number. Deterministic. */
function formatCounterFile(value) {
  return [
    "# LODNARB Android build counter — the build number this checkout was last given.",
    "#",
    "# Written by plugins/build-number.js when a Gradle invocation that produces",
    "# an app artifact allocates a number. Numbers are allocated from the state",
    "# shared by every worktree of this clone (<git-common-dir>/" + SHARED_DIRNAME + "/),",
    "# so two worktrees never receive the same one. Not tracked by git.",
    "#",
    "# Do not edit by hand. Deleting it is safe: the shared ledger still holds",
    "# every number already issued. See docs/build-numbers.md.",
    "#",
    "# versionName lives in app.json (expo.version) and is still moved by hand.",
    KEY + "=" + value,
    "",
  ].join("\n");
}

/** The shared high-water mark file. */
function formatSharedCounterFile(value) {
  return [
    "# LODNARB shared build counter — the highest build number allocated by any",
    "# worktree of this clone. Maintained by apps/mobile/plugins/build-number.js",
    "# under the lock beside it; ledger.jsonl records each allocation.",
    "# Do not edit by hand. See docs/build-numbers.md.",
    KEY + "=" + value,
    "",
  ].join("\n");
}

/**
 * Parses a counter file into a number, or explains what is wrong.
 *
 * Strict on purpose: the alternative to "this file is malformed" is a guessed
 * number, and a guessed number is a reused number. Leading zeroes are
 * rejected.
 *
 * @param {string} text
 * @param {string} where the path, for the message
 * @returns {number}
 */
function parseBuildNumber(text, where) {
  if (typeof text !== "string") {
    throw new BuildNumberError(where + ": expected text, got " + typeof text + ".");
  }

  const values = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith("!")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) {
      throw new BuildNumberError(where + ": line is not KEY=VALUE: " + JSON.stringify(rawLine));
    }
    const key = line.slice(0, eq).trim();
    if (key !== KEY) {
      throw new BuildNumberError(
        where + ": unexpected key " + JSON.stringify(key) + "; the file holds " + KEY + " and nothing else.",
      );
    }
    values.push(line.slice(eq + 1).trim());
  }

  if (values.length === 0) {
    throw new BuildNumberError(where + ": no " + KEY + " line.");
  }
  if (values.length > 1) {
    throw new BuildNumberError(
      where + ": " + values.length + " " + KEY + " lines; which one is the build number is undecidable.",
    );
  }
  return parseNumberToken(values[0], where + ": " + KEY);
}

/** A non-negative integer within Android's ceiling, written canonically. */
function parseNumberToken(raw, where) {
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
    throw new BuildNumberError(
      where + " is " + JSON.stringify(raw) + ", which is not a non-negative integer written without leading zeroes.",
    );
  }
  const value = Number(raw);
  if (value > MAX_VERSION_CODE || !Number.isSafeInteger(value)) {
    throw new BuildNumberError(where + "=" + raw + " is above Android's maximum versionCode (" + MAX_VERSION_CODE + ").");
  }
  return value;
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

/**
 * The filesystem, injectable so failure paths can be driven in a test.
 *
 * @typedef {Object} CounterIo
 * @property {Function} readFileSync
 * @property {Function} writeFileSync  also called with {flag: "wx"} for the lock
 * @property {Function} renameSync
 * @property {Function} appendFileSync
 * @property {Function} mkdirSync
 * @property {Function} unlinkSync
 * @property {Function} readdirSync
 * @property {Function} statSync
 */
const nodeIo = {
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
  appendFileSync: fs.appendFileSync,
  mkdirSync: fs.mkdirSync,
  unlinkSync: fs.unlinkSync,
  readdirSync: fs.readdirSync,
  statSync: fs.statSync,
};

function withDefaults(io) {
  return io ? { ...nodeIo, ...io } : nodeIo;
}

function isMissing(e) {
  return Boolean(e && (e.code === "ENOENT" || e.code === "ENOTDIR"));
}

/** File text, or null when the file does not exist. Any other failure throws. */
function readOptional(io, file) {
  try {
    return io.readFileSync(file, "utf8");
  } catch (e) {
    if (isMissing(e)) return null;
    throw new BuildNumberError(file + " could not be read: " + describe(e));
  }
}

/** "file" | "dir" | null. */
function kindOf(io, p) {
  try {
    const s = io.statSync(p);
    if (s.isDirectory()) return "dir";
    if (s.isFile()) return "file";
    return "other";
  } catch (e) {
    if (isMissing(e)) return null;
    throw new BuildNumberError(p + " could not be inspected: " + describe(e));
  }
}

/** Synchronous sleep, so allocation stays a plain function Gradle can call. */
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------------------------------------------------------------------------
// Locating the shared state
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} SharedState
 * @property {"git"|"standalone"|"github"} mode
 * @property {string} dir            the shared state directory
 * @property {string|null} mainRoot  the main worktree root (git mode)
 * @property {string|null} worktreeRoot this checkout's worktree root (git mode)
 * @property {string|null} gitDir    this worktree's private git directory
 * @property {string|null} commonDir the repository's common git directory
 */

/** The nearest `.git` (file or directory) at or above `start`, or null. */
function findDotGit(io, start) {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, ".git");
    const kind = kindOf(io, candidate);
    if (kind === "dir" || kind === "file") return { worktreeRoot: dir, dotGit: candidate, kind };
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Where the shared state lives for this checkout. Pure filesystem reads — no
 * git binary — so it works wherever Node does, including Android Studio's
 * Gradle daemon with no git on PATH.
 *
 * @param {string} projectRoot apps/mobile
 * @param {{io?: CounterIo, env?: Record<string, string|undefined>}} [options]
 * @returns {SharedState}
 */
function locateSharedState(projectRoot, options = {}) {
  const io = withDefaults(options.io);
  const env = options.env || process.env;
  const requested = env[MODE_ENV];
  if (requested === GITHUB_MODE) {
    // A fresh runner has no shared state worth reading: the clock orders its
    // numbers. Its ledger stays in the source tree, so that running this mode
    // anywhere else cannot touch the numbering shared by a PC's worktrees.
    if (env.GITHUB_ACTIONS !== "true") {
      throw new BuildNumberError(MODE_ENV + "=github is for GitHub Actions only; unset it to build here.");
    }
    return {
      mode: GITHUB_MODE,
      dir: path.join(projectRoot, STANDALONE_DIRNAME),
      mainRoot: null,
      worktreeRoot: null,
      gitDir: null,
      commonDir: null,
    };
  }
  if (requested !== undefined && requested !== "" && requested !== "standalone") {
    throw new BuildNumberError(
      MODE_ENV + "=" + JSON.stringify(requested) + " is not understood. Accepted: \"standalone\", for a source tree with no git, and \"github\", in GitHub Actions.",
    );
  }

  const found = findDotGit(io, projectRoot);
  if (found === null) {
    if (requested !== "standalone") {
      throw new BuildNumberError(
        "No git repository was found above " +
          projectRoot +
          ", so build numbers cannot be shared with other checkouts of this clone.\n" +
          "If this is a source distribution without git, allocate from this tree alone by setting " +
          MODE_ENV +
          "=standalone. Its numbers are then unique within this source tree only — see docs/build-numbers.md.",
      );
    }
    return {
      mode: "standalone",
      dir: path.join(projectRoot, STANDALONE_DIRNAME),
      mainRoot: null,
      worktreeRoot: null,
      gitDir: null,
      commonDir: null,
    };
  }

  if (requested === "standalone") {
    throw new BuildNumberError(
      MODE_ENV +
        "=standalone is for source trees without git, and " +
        found.dotGit +
        " exists. A git checkout allocates from the state shared by all its worktrees; unset " +
        MODE_ENV +
        ".",
    );
  }

  let gitDir;
  let commonDir;
  if (found.kind === "dir") {
    gitDir = found.dotGit;
    commonDir = found.dotGit;
  } else {
    const text = readOptional(io, found.dotGit) || "";
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
    if (!m) throw new BuildNumberError(found.dotGit + " is a file but has no `gitdir:` line.");
    gitDir = path.resolve(found.worktreeRoot, m[1]);
    const common = readOptional(io, path.join(gitDir, "commondir"));
    commonDir = common === null ? gitDir : path.resolve(gitDir, common.trim());
  }

  // The shared state must stay inside the project. A standard clone's common
  // directory is <project>/.git; a bare repository or a --separate-git-dir
  // layout puts it somewhere else, possibly outside the project root.
  if (path.basename(commonDir) !== ".git") {
    throw new BuildNumberError(
      "The git common directory " +
        commonDir +
        " is not a `.git` directory inside a working tree (a bare repository or --separate-git-dir layout?). " +
        "The shared build-number state must live inside the project root, so this layout is not supported.",
    );
  }

  return {
    mode: "git",
    dir: path.join(commonDir, SHARED_DIRNAME),
    mainRoot: path.dirname(commonDir),
    worktreeRoot: found.worktreeRoot,
    gitDir,
    commonDir,
  };
}

/**
 * Every OTHER checkout's per-checkout counter that the old allocator may have
 * advanced: the main worktree and each registered linked worktree, at the same
 * relative path as this one. Missing worktrees and missing counters are
 * skipped; a counter that exists and does not parse throws.
 *
 * @returns {{path: string, value: number}[]}
 */
function readWorktreeCounters(io, state, projectRoot) {
  if (state.mode !== "git") return [];
  const relative = path.relative(state.worktreeRoot, path.resolve(projectRoot));
  const roots = [state.mainRoot];
  const registry = path.join(state.commonDir, "worktrees");
  let names = [];
  try {
    names = io.readdirSync(registry);
  } catch (e) {
    if (!isMissing(e)) throw new BuildNumberError(registry + " could not be listed: " + describe(e));
  }
  for (const name of names) {
    const pointer = readOptional(io, path.join(registry, name, "gitdir"));
    if (pointer === null || pointer.trim() === "") continue;
    roots.push(path.dirname(path.resolve(registry, name, pointer.trim())));
  }

  const own = path.resolve(counterPath(projectRoot)).toLowerCase();
  const seen = new Set([own]);
  const out = [];
  for (const root of roots) {
    const file = path.resolve(root, relative, COUNTER_FILENAME);
    const keyed = file.toLowerCase();
    if (seen.has(keyed)) continue;
    seen.add(keyed);
    const text = readOptional(io, file);
    if (text === null) continue;
    out.push({ path: file, value: parseBuildNumber(text, file) });
  }
  return out;
}

/** The ref and commit this worktree is on, best effort (null when unknown). */
function readHead(io, state) {
  if (state.mode !== "git") return { ref: null, commit: null };
  const head = readOptional(io, path.join(state.gitDir, "HEAD"));
  if (head === null) return { ref: null, commit: null };
  const text = head.trim();
  if (/^[0-9a-f]{40}$/.test(text)) return { ref: null, commit: text };
  const m = /^ref:\s*(\S+)$/.exec(text);
  if (!m) return { ref: null, commit: null };
  const ref = m[1];
  const loose = readOptional(io, path.join(state.commonDir, ...ref.split("/")));
  if (loose !== null && /^[0-9a-f]{40}$/.test(loose.trim())) return { ref, commit: loose.trim() };
  const packed = readOptional(io, path.join(state.commonDir, "packed-refs"));
  if (packed !== null) {
    for (const line of packed.split(/\r?\n/)) {
      const parts = line.split(" ");
      if (parts.length === 2 && parts[1] === ref && /^[0-9a-f]{40}$/.test(parts[0])) {
        return { ref, commit: parts[0] };
      }
    }
  }
  return { ref, commit: null };
}

// ---------------------------------------------------------------------------
// The shared counter, ledger and lock
// ---------------------------------------------------------------------------

function sharedCounterPath(state) {
  return path.join(state.dir, SHARED_COUNTER_FILENAME);
}

function ledgerPath(state) {
  return path.join(state.dir, LEDGER_FILENAME);
}

function lockPath(state) {
  return path.join(state.dir, LOCK_FILENAME);
}

/**
 * Parses the ledger. Every line must be a well-formed record; a damaged line
 * stops allocation, because the number it held cannot be known.
 *
 * @returns {{entries: object[], max: number|null}}
 */
function parseLedger(text, where) {
  const entries = [];
  let max = null;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, "");
    if (raw.trim() === "") {
      if (i === lines.length - 1) continue; // the final newline
      throw new BuildNumberError(where + ":" + (i + 1) + ": blank line inside the ledger.");
    }
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      throw new BuildNumberError(
        where + ":" + (i + 1) + ": not a JSON record (a truncated write?). The number it held cannot be known, so allocation stops. " +
          "Inspect the line; see docs/build-numbers.md.",
      );
    }
    if (!record || typeof record !== "object" || record.v !== LEDGER_VERSION || !LEDGER_EVENTS.has(record.event)) {
      throw new BuildNumberError(where + ":" + (i + 1) + ": not a version-" + LEDGER_VERSION + " ledger record.");
    }
    if (!Number.isSafeInteger(record.n) || record.n < 0 || record.n > MAX_VERSION_CODE) {
      throw new BuildNumberError(where + ":" + (i + 1) + ": `n` is not a build number.");
    }
    entries.push(record);
    if (max === null || record.n > max) max = record.n;
  }
  return { entries, max };
}

function readLedger(io, state) {
  const file = ledgerPath(state);
  const text = readOptional(io, file);
  if (text === null) return { entries: [], max: null };
  return parseLedger(text, file);
}

function readSharedCounter(io, state) {
  const file = sharedCounterPath(state);
  const text = readOptional(io, file);
  return text === null ? null : parseBuildNumber(text, file);
}

/** Appends one record, then proves it is the ledger's last line. */
function appendLedger(io, state, record) {
  const file = ledgerPath(state);
  const line = JSON.stringify(record);
  const before = readOptional(io, file);
  if (before !== null && before.length > 0 && !before.endsWith("\n")) {
    throw new BuildNumberError(file + ": the last line has no newline (a truncated write?). Refusing to append after it.");
  }
  try {
    io.appendFileSync(file, line + "\n", "utf8");
  } catch (e) {
    throw new BuildNumberError(file + ": could not record build number " + record.n + " (" + describe(e) + ").");
  }
  const after = readOptional(io, file);
  if (after === null || !after.endsWith(line + "\n")) {
    throw new BuildNumberError(file + ": build number " + record.n + " does not read back from the ledger. Refusing to continue.");
  }
}

/**
 * Takes the allocation lock: a file created with O_EXCL ("wx"), which is
 * atomic on every platform Node supports. Waits for another allocation to
 * finish; refuses after `timeoutMs`, naming the holder. A lock is never broken
 * automatically — deciding that its holder is dead is a guess, and a wrong
 * guess lets two processes allocate at once.
 */
function acquireLock(io, state, options) {
  const file = lockPath(state);
  const timeoutMs = options.lockTimeoutMs === undefined ? DEFAULT_LOCK_TIMEOUT_MS : options.lockTimeoutMs;
  const now = options.now || (() => new Date());
  const sleep = options.sleep || sleepMs;
  const holder = JSON.stringify({ pid: process.pid, host: os.hostname(), at: now().toISOString() });
  const started = Date.now();
  for (;;) {
    try {
      io.writeFileSync(file, holder + "\n", { encoding: "utf8", flag: "wx" });
      return;
    } catch (e) {
      if (!e || e.code !== "EEXIST") {
        throw new BuildNumberError(file + ": could not take the build-number lock (" + describe(e) + ").");
      }
    }
    if (Date.now() - started >= timeoutMs) {
      const current = readOptional(io, file);
      throw new BuildNumberError(
        file +
          " is held by another allocation" +
          (current ? " (" + current.trim() + ")" : "") +
          " and was not released within " +
          timeoutMs +
          " ms.\nIf no Gradle build or build-number command is running on this machine, the holder died; delete that file and retry.",
      );
    }
    sleep(LOCK_POLL_MS);
  }
}

function releaseLock(io, state) {
  try {
    io.unlinkSync(lockPath(state));
  } catch (e) {
    throw new BuildNumberError(
      lockPath(state) + ": the build number was recorded, but the lock could not be released (" + describe(e) + "). Delete it before the next build.",
    );
  }
}

function withLock(io, state, options, fn) {
  try {
    io.mkdirSync(state.dir, { recursive: true });
  } catch (e) {
    throw new BuildNumberError(state.dir + " could not be created: " + describe(e));
  }
  acquireLock(io, state, options);
  let result;
  try {
    result = fn();
  } catch (e) {
    try {
      io.unlinkSync(lockPath(state));
    } catch {
      // The original failure is the one worth reporting.
    }
    throw e;
  }
  releaseLock(io, state);
  return result;
}

// ---------------------------------------------------------------------------
// Counters
// ---------------------------------------------------------------------------

function readSeed(projectRoot, io) {
  const file = seedPath(projectRoot);
  const text = readOptional(io, file);
  if (text === null) {
    throw new BuildNumberError(
      file +
        " is missing.\nIt is tracked in git and is the repository's build-number floor. Restore it (`git checkout -- apps/mobile/" +
        SEED_FILENAME +
        "`) rather than creating a number by hand.",
    );
  }
  return parseBuildNumber(text, file);
}

/** This checkout's counter, or null when it has never been written. */
function readLocalCounter(projectRoot, io) {
  const file = counterPath(projectRoot);
  const text = readOptional(io, file);
  return text === null ? null : parseBuildNumber(text, file);
}

/** Temp file, rename, read back. A number issued but not persisted is the failure this exists to prevent. */
function writeCounterFile(io, file, text, value, context) {
  const temp = path.join(path.dirname(file), path.basename(file) + ".tmp");
  try {
    io.writeFileSync(temp, text, "utf8");
    io.renameSync(temp, file);
  } catch (e) {
    throw new BuildNumberError(
      file + ": build number " + value + " could not be persisted (" + describe(e) + "). Refusing to continue — " + context,
    );
  }
  let persisted;
  try {
    persisted = parseBuildNumber(io.readFileSync(file, "utf8"), file);
  } catch (e) {
    throw new BuildNumberError(file + ": could not be re-read after writing " + value + ": " + describe(e));
  }
  if (persisted !== value) {
    throw new BuildNumberError(file + ": wrote build number " + value + " but the file reads " + persisted + ". Refusing to continue.");
  }
}

function writeLocalCounter(projectRoot, io, value, context) {
  // Same temp-and-rename path; its temp file is version.properties.tmp.
  writeCounterFile(io, counterPath(projectRoot), formatCounterFile(value), value, context);
}

/**
 * Every source of "highest number already used", read under the lock.
 */
function gatherSources(projectRoot, io, state) {
  const seed = readSeed(projectRoot, io);
  const local = readLocalCounter(projectRoot, io);
  const shared = readSharedCounter(io, state);
  const ledger = readLedger(io, state);
  const worktrees = readWorktreeCounters(io, state, projectRoot);
  const candidates = [
    { source: "seed", value: seed },
    { source: "local", value: local },
    { source: "shared", value: shared },
    { source: "ledger", value: ledger.max },
    ...worktrees.map((w) => ({ source: "worktree " + w.path, value: w.value })),
  ].filter((c) => c.value !== null);
  let high = candidates[0];
  for (const c of candidates) if (c.value > high.value) high = c;
  return { seed, local, shared, ledger, worktrees, high };
}

function relativeTo(root, p) {
  if (!root || !p) return null;
  const rel = path.relative(root, p).split(path.sep).join("/");
  return rel === "" ? "." : rel;
}

/**
 * @typedef {Object} ResolveOptions
 * @property {CounterIo} [io]
 * @property {(note: string) => void} [onNote]
 * @property {Record<string, string|undefined>} [env]
 * @property {SharedState} [state]  skip discovery (tests)
 * @property {string[]} [tasks]     recorded in the ledger
 * @property {() => Date} [now]
 * @property {number} [lockTimeoutMs]
 * @property {(ms: number) => void} [sleep]
 */

/**
 * The one entry point.
 *
 * `consume: false` answers "what number is this checkout on" from this
 * checkout's counter alone, bootstrapping a missing one from the seed. It
 * never touches the shared state, so prebuild works without git.
 *
 * `consume: true` allocates the next number under the shared lock.
 *
 * @param {string} projectRoot apps/mobile
 * @param {ResolveOptions & {consume?: boolean}} [options]
 */
function resolveBuildNumber(projectRoot, options = {}) {
  const io = withDefaults(options.io);
  const note = options.onNote || (() => {});

  if (options.consume !== true) {
    const seed = readSeed(projectRoot, io);
    let local = readLocalCounter(projectRoot, io);
    let bootstrapped = false;
    if (local === null) {
      writeLocalCounter(projectRoot, io, seed, "a checkout that cannot record its build number cannot be allowed to report one.");
      local = seed;
      bootstrapped = true;
      note("LODNARB build counter missing; initialized from repository seed " + seed + ".");
    }
    return { value: local, previous: local, seed, bootstrapped, raisedFrom: null, path: counterPath(projectRoot), mode: null };
  }

  const state = options.state || locateSharedState(projectRoot, { io, env: options.env });
  const now = options.now || (() => new Date());

  return withLock(io, state, options, () => {
    const s = gatherSources(projectRoot, io, state);
    const next = nextLaneNumber(s.high.value, now(), state.mode === GITHUB_MODE);
    if (next > MAX_VERSION_CODE) {
      throw new BuildNumberError(
        "The next build number (" + next + ") would exceed Android's maximum versionCode (" + MAX_VERSION_CODE + ").",
      );
    }

    const head = readHead(io, state);
    appendLedger(io, state, {
      v: LEDGER_VERSION,
      event: "allocate",
      n: next,
      at: now().toISOString(),
      mode: state.mode,
      checkout: state.mode === "git" ? relativeTo(state.mainRoot, path.resolve(projectRoot)) : ".",
      ref: head.ref,
      commit: head.commit,
      tasks: options.tasks || null,
      after: { source: s.high.source.startsWith("worktree ") ? "worktree" : s.high.source, value: s.high.value },
    });
    writeCounterFile(io, sharedCounterPath(state), formatSharedCounterFile(next), next, "the ledger already records " + next + ".");
    writeLocalCounter(projectRoot, io, next, "the ledger already records " + next + ".");

    if (state.mode === "standalone") {
      note("LODNARB build numbers: standalone mode (" + MODE_ENV + "=standalone) — unique within this source tree only.");
    }
    if (s.local === null) {
      note("LODNARB build counter missing in this checkout; allocated from the shared state.");
    } else if (s.high.value > s.local) {
      note("LODNARB build counter " + s.local + " in this checkout is behind the " + s.high.source + " (" + s.high.value + "); continuing above it.");
    }

    return {
      value: next,
      previous: s.local === null ? s.seed : s.local,
      seed: s.seed,
      bootstrapped: s.local === null,
      raisedFrom: s.local !== null && s.high.value > s.local ? s.high.source : null,
      path: counterPath(projectRoot),
      mode: state.mode,
    };
  });
}

/** This checkout's current build number, without consuming one. */
function readBuildNumber(projectRoot, options = {}) {
  return resolveBuildNumber(projectRoot, { ...options, consume: false }).value;
}

/** Allocates the next build number and persists it before returning. */
function incrementBuildNumber(projectRoot, options = {}) {
  const result = resolveBuildNumber(projectRoot, { ...options, consume: true });
  return {
    previous: result.previous,
    next: result.value,
    path: result.path,
    seed: result.seed,
    bootstrapped: result.bootstrapped,
    raisedFrom: result.raisedFrom,
    mode: result.mode,
  };
}

/**
 * Parses a history file for {@link importHistory}: one number or inclusive
 * range per line, optionally followed by a note.
 *
 *   # comment
 *   1104-1107  polish branch, pre-commit tree
 *   1116       main checkout counter
 *
 * @returns {{n: number, note: string|null}[]}
 */
function parseHistory(text, where) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^(\S+?)(?:-(\S+))?(?:\s+(.*))?$/.exec(line);
    const at = where + ":" + (i + 1);
    const from = parseNumberToken(m ? m[1] : line, at);
    const to = m && m[2] !== undefined ? parseNumberToken(m[2], at) : from;
    if (to < from) throw new BuildNumberError(at + ": range " + from + "-" + to + " runs backwards.");
    if (to - from > 10000) throw new BuildNumberError(at + ": range " + from + "-" + to + " is implausibly large.");
    const note = m && m[3] ? m[3].trim() : null;
    for (let n = from; n <= to; n++) out.push({ n, note });
  }
  return out;
}

/**
 * Records numbers consumed elsewhere (an older ledger, a handoff record) so the
 * allocator never issues them. Numbers the ledger already holds are skipped;
 * the shared counter is raised, never lowered. Consumes nothing.
 */
function importHistory(projectRoot, entries, options = {}) {
  const io = withDefaults(options.io);
  const state = options.state || locateSharedState(projectRoot, { io, env: options.env });
  const now = options.now || (() => new Date());
  const source = options.source || null;
  return withLock(io, state, options, () => {
    const ledger = readLedger(io, state);
    const known = new Set(ledger.entries.filter((e) => e.event !== "adopt").map((e) => e.n));
    let added = 0;
    let max = null;
    for (const { n, note } of entries) {
      if (max === null || n > max) max = n;
      if (known.has(n)) continue;
      known.add(n);
      appendLedger(io, state, { v: LEDGER_VERSION, event: "import", n, at: now().toISOString(), source, note });
      added++;
    }
    const shared = readSharedCounter(io, state);
    const target = Math.max(shared === null ? -1 : shared, max === null ? -1 : max, ledger.max === null ? -1 : ledger.max);
    if (target >= 0 && target !== shared) {
      writeCounterFile(io, sharedCounterPath(state), formatSharedCounterFile(target), target, "the ledger already records it.");
    }
    return { added, skipped: entries.length - added, shared: target >= 0 ? target : null, dir: state.dir };
  });
}

/**
 * Records the current high-water mark of every source (seed, every
 * checkout's old counter, the ledger) as one "adopt" record and raises the
 * shared counter to it. Consumes nothing. Run once when a clone moves to the
 * shared allocator, so the mark survives a worktree being removed.
 */
function adoptExistingCounters(projectRoot, options = {}) {
  const io = withDefaults(options.io);
  const state = options.state || locateSharedState(projectRoot, { io, env: options.env });
  const now = options.now || (() => new Date());
  return withLock(io, state, options, () => {
    const s = gatherSources(projectRoot, io, state);
    const observed = {
      seed: s.seed,
      local: s.local,
      shared: s.shared,
      ledger: s.ledger.max,
      worktrees: s.worktrees.map((w) => ({ checkout: relativeTo(state.mainRoot, w.path), value: w.value })),
    };
    const changed = s.shared !== s.high.value;
    if (changed) {
      appendLedger(io, state, { v: LEDGER_VERSION, event: "adopt", n: s.high.value, at: now().toISOString(), observed });
      writeCounterFile(io, sharedCounterPath(state), formatSharedCounterFile(s.high.value), s.high.value, "the ledger already records it.");
    }
    return { highWater: s.high.value, from: s.high.source, changed, observed, dir: state.dir, mode: state.mode };
  });
}

/** Read-only summary: what the next allocation would issue, and why. No lock, no writes. */
function describeState(projectRoot, options = {}) {
  const io = withDefaults(options.io);
  const state = options.state || locateSharedState(projectRoot, { io, env: options.env });
  const s = gatherSources(projectRoot, io, state);
  const now = options.now || (() => new Date());
  return {
    mode: state.mode,
    dir: state.dir,
    seed: s.seed,
    local: s.local,
    shared: s.shared,
    ledgerMax: s.ledger.max,
    ledgerEntries: s.ledger.entries.length,
    worktrees: s.worktrees,
    next: nextLaneNumber(s.high.value, now(), state.mode === GITHUB_MODE),
    nextAbove: s.high.source,
  };
}

/** One line of whatever the failure had to say. */
function describe(e) {
  const message = (e && (e.message || e.code)) || String(e);
  return String(message).split("\n")[0].trim();
}

module.exports = {
  COUNTER_FILENAME,
  SEED_FILENAME,
  TEMP_FILENAME,
  SHARED_DIRNAME,
  STANDALONE_DIRNAME,
  SHARED_COUNTER_FILENAME,
  LEDGER_FILENAME,
  LOCK_FILENAME,
  MODE_ENV,
  LANE_BASE,
  LANE_EPOCH,
  nextLaneNumber,
  KEY,
  MAX_VERSION_CODE,
  READ_ONLY_TASKS,
  BuildNumberError,
  counterPath,
  seedPath,
  formatCounterFile,
  parseBuildNumber,
  parseLedger,
  parseHistory,
  requestedTasks,
  shouldConsumeBuildNumber,
  locateSharedState,
  resolveBuildNumber,
  readBuildNumber,
  incrementBuildNumber,
  importHistory,
  adoptExistingCounters,
  describeState,
};

// ---------------------------------------------------------------------------
// CLI
//
//   node plugins/build-number.js --for-invocation [--dry-run] [-- <task>...]
//        What Gradle calls. Decide from the invocation whether to allocate,
//        then print the number this build uses.
//   node plugins/build-number.js --increment     allocate unconditionally
//   node plugins/build-number.js --read          this checkout's number
//   node plugins/build-number.js --status        the shared state, read-only
//   node plugins/build-number.js --adopt         record existing counters'
//                                                high-water mark (consumes none)
//   node plugins/build-number.js --import-history <file>
//                                                record numbers consumed
//                                                elsewhere (consumes none)
//
// The number goes to stdout alone; notes go to stderr. Failure exits 1.
// ---------------------------------------------------------------------------
if (require.main === module) {
  const projectRoot = path.resolve(__dirname, "..");
  const argv = process.argv.slice(2);
  const mode = argv[0];
  const onNote = (note) => process.stderr.write(note + "\n");

  try {
    if (mode === "--for-invocation") {
      const rest = argv.slice(1);
      const separator = rest.indexOf("--");
      const flags = separator === -1 ? rest : rest.slice(0, separator);
      const taskNames = separator === -1 ? [] : rest.slice(separator + 1);
      const consume = shouldConsumeBuildNumber(taskNames, { dryRun: flags.includes("--dry-run") });
      const result = resolveBuildNumber(projectRoot, { consume, onNote, tasks: taskNames });
      if (!consume) {
        onNote("LODNARB build number unchanged: this Gradle invocation produces no app artifact.");
      }
      process.stdout.write(result.value + "\n");
    } else if (mode === "--increment") {
      process.stdout.write(incrementBuildNumber(projectRoot, { onNote, tasks: ["--increment"] }).next + "\n");
    } else if (mode === "--read") {
      process.stdout.write(readBuildNumber(projectRoot, { onNote }) + "\n");
    } else if (mode === "--status") {
      process.stdout.write(JSON.stringify(describeState(projectRoot), null, 2) + "\n");
    } else if (mode === "--adopt") {
      process.stdout.write(JSON.stringify(adoptExistingCounters(projectRoot), null, 2) + "\n");
    } else if (mode === "--import-history") {
      const file = argv[1];
      if (!file) throw new BuildNumberError("usage: --import-history <file>");
      const entries = parseHistory(fs.readFileSync(file, "utf8"), file);
      const result = importHistory(projectRoot, entries, { source: path.basename(file) });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else {
      throw new BuildNumberError(
        "usage: node plugins/build-number.js --for-invocation [--dry-run] [-- <task>...] | --increment | --read | --status | --adopt | --import-history <file> (got " +
          JSON.stringify(mode === undefined ? null : mode) +
          ")",
      );
    }
  } catch (e) {
    const detail = e instanceof BuildNumberError ? e.message : String((e && e.stack) || e);
    process.stderr.write(detail + "\n");
    process.exit(1);
  }
}
