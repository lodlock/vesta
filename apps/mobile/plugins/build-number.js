// The Android build counter: read it, advance it, persist it — or fail loudly.
//
// TWO FILES, TWO JOBS
//
//   apps/mobile/version.properties.seed   TRACKED. The repository's floor. It
//                                         answers "what is the lowest build
//                                         number a clone of this repo may
//                                         issue", and it moves rarely and by
//                                         hand.
//   apps/mobile/version.properties        GITIGNORED. The live counter for
//                                         this machine. It is rewritten by
//                                         every build, which is exactly why it
//                                         is not tracked: a file that changes
//                                         on every build would make every
//                                         build after the first report a dirty
//                                         working tree, and `Dirty: no` would
//                                         stop meaning anything.
//
//   Both are the same one-key format, parsed by the same strict parser:
//
//       VERSION_CODE=1000
//
//   app.json carries NO `android.versionCode`. There is one number, and these
//   two files are where it comes from.
//
// THE RULE, IN ONE LINE
//
//   The next build number issued is  max(local counter, tracked seed) + 1.
//
//   That single expression covers the three cases worth naming:
//
//     fresh clone       no local counter at all → it is created from the seed,
//                       so the first build is seed + 1. Automatic: nothing to
//                       run, nothing to look up, nothing to invent.
//     ordinary build    local counter is at or above the seed → plain +1.
//     stale clone       local counter is BELOW the seed, because this machine
//                       last built before the seed moved → the seed wins and
//                       the next number is seed + 1. Continuing below a
//                       committed floor is how a second machine produces an
//                       APK that will not install over one already on the
//                       device (Android refuses a lower versionCode), so the
//                       floor is raised rather than respected.
//
//   The seed is never written. Only the local counter moves.
//
// WHO ADVANCES IT, AND WHEN
//
//   `--for-invocation` is called once per Gradle invocation, from the block
//   plugins/with-build-number.js appends to android/app/build.gradle, at
//   CONFIGURATION time. That timing is the whole design:
//
//     gradle configuration     → --for-invocation → 1000 becomes 1001, persisted
//                                → android.defaultConfig.versionCode = 1001
//                                → the APK's manifest says 1001
//     ...task execution...
//     expo-constants'          → getConfig() → with-build-number.js READS 1001
//     createExpoConfig task      → app.config asset says 1001 → Diagnostics 1001
//
//   Configuration finishes before any task executes, so the counter is already
//   at its final value when the config plugin reads it. That is why the number
//   in the manifest and the number on the Diagnostics screen cannot disagree.
//
//   The reverse arrangement — the config plugin incrementing — was the obvious
//   design and does not work: `expo prebuild` and `createExpoConfig` are two
//   separate Node processes, so prebuild would burn N into build.gradle and
//   gradle would then stamp N+1 into the APK's config. The APK would report a
//   build number it does not have.
//
//   NOTHING ELSE INCREMENTS. Reading the config — `npx expo config --json`,
//   Metro, `expo prebuild` — only ever reads, so inspecting the build does not
//   consume a number.
//
// WHICH INVOCATIONS CONSUME A NUMBER
//
//   See {@link shouldConsumeBuildNumber}. Short version: an invocation whose
//   requested tasks are ALL known to be read-only (help, tasks, properties,
//   dependencies, clean, an IDE sync, a --dry-run) does not consume one;
//   anything else does. The default direction is deliberate — an unrecognised
//   task consumes a number, because a spare gap costs nothing and a missed
//   increment means two APKs claiming one build number.
//
// GAPS ARE FINE, REUSE IS NOT
//
//   A failed build, an aborted build, an unrecognised task: all consume a
//   number. 1001 → 1004 → 1005 → 1009 is expected and harmless. The invariant
//   that matters is that two distinct APKs never share a number, so every
//   failure here is loud: a missing seed, a malformed seed, a malformed local
//   counter, an unwritable or unverifiable counter all throw and the build
//   stops. There is no fallback value, because a fabricated one is exactly how
//   two APKs come to claim the same build number.
//
// WHAT THIS CANNOT DO
//
//   Guarantee global uniqueness across machines. Two clones that each build
//   without committing will both issue seed + 1, seed + 2, … and produce
//   different APKs carrying the same numbers. The seed bounds the damage (no
//   clone starts below the committed floor, so a new machine cannot produce an
//   APK that refuses to install over an older one) but it does not remove it.
//   Raising the seed at a checkpoint is the lever. Accepted for a
//   single-developer repository; see CLAUDE.md.

const fs = require("fs");
const path = require("path");

/** The live, per-machine counter. Gitignored; rewritten by every build. */
const COUNTER_FILENAME = "version.properties";

/** The tracked floor. Committed; read on bootstrap and on every increment. */
const SEED_FILENAME = "version.properties.seed";

/** Written while replacing the counter, then renamed over it. */
const TEMP_FILENAME = "version.properties.tmp";

/** The only key either file carries. */
const KEY = "VERSION_CODE";

/**
 * Android's hard ceiling for versionCode (the platform and Play both refuse
 * more). Authoritative: nothing here promotes to another numeric type to slip
 * past it. Reaching it is not a real risk at one per build, but wrapping
 * quietly or emitting a rejected APK would be worse than saying so.
 */
const MAX_VERSION_CODE = 2100000000;

/**
 * Gradle invocations that are known not to produce, package or install an app
 * artifact. An invocation whose requested tasks are ALL in this set does not
 * consume a build number.
 *
 * A denylist and not an allowlist, on purpose. Getting this list wrong in the
 * "should have skipped" direction costs a gap, which is free. Getting it wrong
 * in the "should have incremented" direction means an APK reuses a number,
 * which is the one outcome this module exists to prevent. So anything not
 * named here consumes a number.
 *
 * `clean` is here because it deletes outputs and produces none. `lint` is
 * deliberately NOT here: it compiles, it is build-adjacent, and a spare number
 * is cheaper than the argument.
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

/**
 * Whether this Gradle invocation should consume a build number.
 *
 * Decided from `gradle.startParameter` — the tasks as the user typed them, and
 * the dry-run flag — because that is the only description of the invocation
 * available during the configuration phase, and the number has to be assigned
 * during configuration for the manifest to carry it. The task GRAPH, which
 * would say precisely what is about to run, is not ready until configuration
 * is over; by then `defaultConfig.versionCode` has already been read.
 *
 * Skipping is always safe for consistency: the config plugin reads whatever
 * the counter holds, so a skipped invocation has the manifest and the embedded
 * Expo config agreeing on the unchanged number. The only cost of skipping is
 * reuse, which is why the skip set is small, explicit and closed.
 *
 * @param {string[]} taskNames `gradle.startParameter.taskNames`, e.g.
 *   ["clean", ":app:assembleRelease"]
 * @param {{dryRun?: boolean}} [options]
 * @returns {boolean}
 */
function shouldConsumeBuildNumber(taskNames, options = {}) {
  // `gradlew --dry-run assembleRelease` prints the task graph and runs none of
  // it. Nothing is produced, so nothing is consumed.
  if (options.dryRun) return false;

  const names = (taskNames || []).map((name) => simpleTaskName(name)).filter(Boolean);

  // No requested task: Gradle falls back to `help`, and an IDE sync fetches
  // models without asking for a task at all. Neither produces an artifact.
  if (names.length === 0) return false;

  // Every requested task known to produce nothing. One unrecognised name in
  // the list is enough to consume a number — `clean assembleRelease` builds.
  return !names.every((name) => READ_ONLY_TASKS.has(name));
}

/** ":app:assembleRelease" → "assembleRelease". Path, flags and all stripped. */
function simpleTaskName(name) {
  if (typeof name !== "string") return "";
  const trimmed = name.trim();
  const colon = trimmed.lastIndexOf(":");
  return colon === -1 ? trimmed : trimmed.slice(colon + 1);
}

/**
 * The live counter file's exact contents for a given number.
 *
 * Fixed header, one key, trailing newline — deterministic, so the file only
 * ever differs by the digits. `Properties.store()`-style output was rejected
 * because it stamps a date comment, which makes every write differ twice.
 */
function formatCounterFile(value) {
  return [
    "# Vesta Android build counter — this machine's live build number.",
    "#",
    "# Advanced automatically by plugins/build-number.js, once per artifact-",
    "# producing Gradle invocation. Not tracked by git: a build-number bump is",
    "# bookkeeping, not source, and tracking it would make every build after",
    "# the first report a dirty working tree.",
    "#",
    "# Delete this file and the next build recreates it from",
    "# version.properties.seed, which IS tracked and is the repository's floor.",
    "#",
    "# versionName lives in app.json (expo.version) and is still moved by hand.",
    KEY + "=" + value,
    "",
  ].join("\n");
}

/**
 * Parses either file's text into a number, or explains what is wrong.
 *
 * Strict on purpose. Every rejection here becomes a failed build, and that is
 * the intended outcome: the alternative to "this file is malformed" is a
 * guessed number, and a guessed number is a reused number.
 *
 * LEADING ZEROES ARE REJECTED. `0` is valid; `0008` is not. Nothing writes a
 * padded number, so one means the file was hand-edited or produced by
 * something else — which is precisely the state worth stopping on rather than
 * quietly reading as 8 (or, in another language's parser, as octal 8).
 *
 * @param {string} text  file contents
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
      throw new BuildNumberError(
        where + ": line is not KEY=VALUE: " + JSON.stringify(rawLine),
      );
    }
    const key = line.slice(0, eq).trim();
    if (key !== KEY) {
      throw new BuildNumberError(
        where +
          ": unexpected key " +
          JSON.stringify(key) +
          "; the file holds " +
          KEY +
          " and nothing else.",
      );
    }
    values.push(line.slice(eq + 1).trim());
  }

  if (values.length === 0) {
    throw new BuildNumberError(where + ": no " + KEY + " line.");
  }
  // Two values is not a typo, it is a file two things have written. Picking
  // one would pick silently.
  if (values.length > 1) {
    throw new BuildNumberError(
      where +
        ": " +
        values.length +
        " " +
        KEY +
        " lines; which one is the build number is undecidable.",
    );
  }

  const raw = values[0];
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
    throw new BuildNumberError(
      where +
        ": " +
        KEY +
        " is " +
        JSON.stringify(raw) +
        ", which is not a non-negative integer written without leading zeroes.",
    );
  }
  const value = Number(raw);
  // Order matters: Android's ceiling is well below 2^53, so anything that is
  // not a safe integer is also over the ceiling, and the ceiling is the
  // authoritative reason to refuse it.
  if (value > MAX_VERSION_CODE || !Number.isSafeInteger(value)) {
    throw new BuildNumberError(
      where +
        ": " +
        KEY +
        "=" +
        raw +
        " is above Android's maximum versionCode (" +
        MAX_VERSION_CODE +
        ").",
    );
  }
  return value;
}

/**
 * The filesystem, injectable so the failure paths can be driven in a test.
 *
 * @typedef {{readFileSync: Function, writeFileSync: Function, renameSync: Function}} CounterIo
 */
const nodeIo = {
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};

/**
 * @typedef {Object} ResolveOptions
 * @property {CounterIo} [io]
 * @property {(note: string) => void} [onNote] told about bootstrap and floor
 *   raises, so Gradle can print them. Notes are for humans; the return value is
 *   the contract.
 */

/**
 * The tracked floor. Read on every resolution, written by nothing here.
 *
 * @param {string} projectRoot
 * @param {CounterIo} io
 * @returns {number}
 */
function readSeed(projectRoot, io) {
  const file = seedPath(projectRoot);
  let text;
  try {
    text = io.readFileSync(file, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw new BuildNumberError(
        file +
          " is missing.\n" +
          "It is tracked in git and is the repository's build-number floor — a clone " +
          "with no local counter starts from it. Restore it (`git checkout -- apps/mobile/" +
          SEED_FILENAME +
          "`) rather than creating a number by hand.",
      );
    }
    throw new BuildNumberError(file + " could not be read: " + describe(e));
  }
  return parseBuildNumber(text, file);
}

/**
 * The live counter, or null when this machine has never built.
 *
 * null is returned ONLY for a file that is not there. A file that exists and
 * does not parse throws: an authoritative counter that has been corrupted must
 * not be quietly replaced from the seed, because the number it held may be
 * higher than the seed and already on a device.
 *
 * @returns {number|null}
 */
function readLocalCounter(projectRoot, io) {
  const file = counterPath(projectRoot);
  try {
    return parseBuildNumber(io.readFileSync(file, "utf8"), file);
  } catch (e) {
    if (e instanceof BuildNumberError) throw e;
    if (e && e.code === "ENOENT") return null;
    throw new BuildNumberError(file + " could not be read: " + describe(e));
  }
}

/**
 * Writes the live counter, then proves it.
 *
 * Written to a sibling temp file and renamed over the counter, so a crash
 * mid-write leaves the old number intact rather than a truncated file; then
 * read back and re-parsed, so a number this module hands out is a number known
 * to be on disk. A build number issued but not persisted is the single failure
 * this module exists to prevent.
 */
function writeCounter(projectRoot, io, value, context) {
  const file = counterPath(projectRoot);
  const temp = path.join(projectRoot, TEMP_FILENAME);
  try {
    io.writeFileSync(temp, formatCounterFile(value), "utf8");
    io.renameSync(temp, file);
  } catch (e) {
    throw new BuildNumberError(
      file +
        ": build number " +
        value +
        " could not be persisted (" +
        describe(e) +
        "). Refusing to continue — " +
        context,
    );
  }

  // Trust nothing about the write. A full disk that reported success, or a
  // writeFileSync that wrote nothing, would otherwise hand out a number the
  // next build hands out again.
  let persisted;
  try {
    persisted = parseBuildNumber(io.readFileSync(file, "utf8"), file);
  } catch (e) {
    throw new BuildNumberError(
      file + ": could not be re-read after writing " + value + ": " + describe(e),
    );
  }
  if (persisted !== value) {
    throw new BuildNumberError(
      file +
        ": wrote build number " +
        value +
        " but the file reads " +
        persisted +
        ". Refusing to continue.",
    );
  }
}

/**
 * The one entry point. Everything else is a thin wrapper over it.
 *
 * `consume: false` answers "what number is this tree on"; `consume: true`
 * issues the next one and persists it before returning. Both bootstrap a
 * missing local counter from the seed, so a fresh clone works without anyone
 * being told to do anything — including the read that `expo prebuild` and
 * `npx expo config --json` perform.
 *
 * @param {string} projectRoot apps/mobile
 * @param {ResolveOptions & {consume?: boolean}} [options]
 * @returns {{value: number, previous: number, seed: number, bootstrapped: boolean,
 *   raisedToSeed: boolean, path: string}}
 */
function resolveBuildNumber(projectRoot, options = {}) {
  const io = options.io || nodeIo;
  const note = options.onNote || (() => {});
  const consume = options.consume === true;

  const seed = readSeed(projectRoot, io);
  let local = readLocalCounter(projectRoot, io);

  let bootstrapped = false;
  if (local === null) {
    writeCounter(
      projectRoot,
      io,
      seed,
      "a clone that cannot record its build number cannot be allowed to issue one.",
    );
    local = seed;
    bootstrapped = true;
    note(
      "Vesta build counter missing; initialized from repository seed " + seed + ".",
    );
  }

  if (!consume) {
    return {
      value: local,
      previous: local,
      seed,
      bootstrapped,
      raisedToSeed: false,
      path: counterPath(projectRoot),
    };
  }

  // The floor. A clone that last built before the seed moved must not carry on
  // below it — the APK it produced would refuse to install over one already on
  // the device.
  const floor = Math.max(local, seed);
  const raisedToSeed = floor > local;
  if (raisedToSeed) {
    note(
      "Vesta build counter " +
        local +
        " is below the repository seed " +
        seed +
        "; raising to the seed before issuing.",
    );
  }

  const next = floor + 1;
  if (next > MAX_VERSION_CODE) {
    throw new BuildNumberError(
      counterPath(projectRoot) +
        ": the next build number (" +
        next +
        ") would exceed Android's maximum versionCode (" +
        MAX_VERSION_CODE +
        ").",
    );
  }

  writeCounter(
    projectRoot,
    io,
    next,
    "reusing " + local + " would put two different APKs on the same build number.",
  );

  return {
    value: next,
    previous: local,
    seed,
    bootstrapped,
    raisedToSeed,
    path: counterPath(projectRoot),
  };
}

/**
 * This tree's current build number, without consuming one.
 *
 * Bootstraps a missing counter from the seed — see {@link resolveBuildNumber}.
 *
 * @param {string} projectRoot apps/mobile
 * @param {ResolveOptions} [options]
 * @returns {number}
 */
function readBuildNumber(projectRoot, options = {}) {
  return resolveBuildNumber(projectRoot, { ...options, consume: false }).value;
}

/**
 * Issues the next build number and persists it before returning.
 *
 * @param {string} projectRoot apps/mobile
 * @param {ResolveOptions} [options]
 * @returns {{previous: number, next: number, path: string, seed: number,
 *   bootstrapped: boolean, raisedToSeed: boolean}}
 */
function incrementBuildNumber(projectRoot, options = {}) {
  const result = resolveBuildNumber(projectRoot, { ...options, consume: true });
  return {
    previous: result.previous,
    next: result.value,
    path: result.path,
    seed: result.seed,
    bootstrapped: result.bootstrapped,
    raisedToSeed: result.raisedToSeed,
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
  KEY,
  MAX_VERSION_CODE,
  READ_ONLY_TASKS,
  BuildNumberError,
  counterPath,
  seedPath,
  formatCounterFile,
  parseBuildNumber,
  shouldConsumeBuildNumber,
  resolveBuildNumber,
  readBuildNumber,
  incrementBuildNumber,
};

// ---------------------------------------------------------------------------
// CLI — the half Gradle talks to.
//
//   node plugins/build-number.js --for-invocation [--dry-run] [-- <task>...]
//        Decide from the invocation whether to consume a number, then print
//        the number this build should use. This is what Gradle calls.
//   node plugins/build-number.js --increment
//        Consume unconditionally.
//   node plugins/build-number.js --read
//        Print the current number without consuming one.
//
// The NUMBER goes to stdout, alone, so the caller can take stdout verbatim.
// Notes for a human — bootstrap happened, the floor was raised, no number was
// consumed — go to stderr, which Gradle echoes as lifecycle output. Failure
// prints the reason on stderr and exits 1; Gradle turns that into a failed
// build, which is the intended outcome of every failure here.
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
      const consume = shouldConsumeBuildNumber(taskNames, {
        dryRun: flags.includes("--dry-run"),
      });
      const result = resolveBuildNumber(projectRoot, { consume, onNote });
      if (!consume) {
        // Deliberately does not repeat the number — Gradle prints it on the
        // next line either way, and saying it twice reads as two events.
        onNote(
          "Vesta build number unchanged: this Gradle invocation produces no app artifact.",
        );
      }
      process.stdout.write(result.value + "\n");
    } else if (mode === "--increment") {
      process.stdout.write(incrementBuildNumber(projectRoot, { onNote }).next + "\n");
    } else if (mode === "--read") {
      process.stdout.write(readBuildNumber(projectRoot, { onNote }) + "\n");
    } else {
      throw new BuildNumberError(
        "usage: node plugins/build-number.js --for-invocation [--dry-run] [-- <task>...] | --increment | --read (got " +
          JSON.stringify(mode === undefined ? null : mode) +
          ")",
      );
    }
  } catch (e) {
    const detail =
      e instanceof BuildNumberError ? e.message : String((e && e.stack) || e);
    process.stderr.write(detail + "\n");
    process.exit(1);
  }
}
