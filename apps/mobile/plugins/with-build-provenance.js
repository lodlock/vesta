// Expo config plugin: stamp the build's source state into the app config.
//
// The question this answers is "which APK is that screenshot from?". A version
// name alone cannot answer it — several test builds share one — so the APK has
// to carry the commit it was built from, whether the tree was clean at the
// time, and when it was built.
//
// WHERE THIS RUNS, and why it is a config plugin rather than a script someone
// has to remember:
//
//   expo-constants ships `scripts/get-app-config-android.gradle`, which
//   registers a `createExpoConfig` task, marks it `outputs.upToDateWhen
//   { false }` — always out of date, so it always runs — and hangs it off
//   `preBuild`. That task runs `getAppConfig.js`, which calls `@expo/config`'s
//   `getConfig()` and writes the result to `app.config` in the APK's assets.
//   `getConfig()` applies the static (non-mod) plugins in the `plugins` array,
//   which is what this file is.
//
//   So this code runs on EVERY gradle build, at preBuild, on the build
//   machine, and what it returns is serialized into the APK. `Constants
//   .expoConfig.extra.buildProvenance` reads it back at runtime.
//
// What that buys, against the alternatives that were considered:
//
//   * Nothing is written into the repository, so the generated artefact cannot
//     make the next build look dirty. There is no self-poisoning to work
//     around because there is no generated file in the tree — the only output
//     is inside `android/app/build/`, which is gitignored.
//   * `expo prebuild --platform android --clean` cannot lose it. The clean
//     wipes generated native files; this lives in app.json's `plugins` array
//     and in this file, both of which are ours and both of which survive.
//   * No git call ever happens on the device. Git runs here, on the build
//     machine, and only a handful of plain strings cross into the APK.
//
// The timestamp is the moment this ran, i.e. the moment the APK's config was
// generated at preBuild. It is a fact about the build, frozen in the asset —
// opening Diagnostics, force-stopping, or relaunching cannot move it.
//
// DIRTY means: at the moment above, `git status --porcelain --untracked-files=all`
// printed at least one line. That is tracked modifications, staged changes,
// renames, conflicts AND untracked files — anything that makes the working
// tree differ from the recorded commit. Gitignored paths are excluded by git
// itself, which is why the build output, the models and `android/` do not
// count. The strict reading is deliberate: an untracked new source file is
// exactly the kind of change that ships in an APK while the commit SHA says it
// did not.
//
// Nothing here is ever fabricated. If git is absent, this is not a repository,
// or a command fails, every git-derived field is null and the reason is
// carried alongside so the screen can say "not recorded" instead of inventing
// a clean tree.

const { execFileSync } = require("child_process");

/** Bump when the shape of the injected object changes. Read by the app. */
const PROVENANCE_SCHEMA = 1;

/**
 * Whether `git status --porcelain` output describes a dirty tree.
 *
 * Pure, and separated out because the semantics above are the part worth
 * pinning in a test. Porcelain v1 prints one line per changed path and nothing
 * at all for a clean tree; whitespace-only output (a trailing newline) is
 * clean.
 */
function isDirtyPorcelain(stdout) {
  if (typeof stdout !== "string") return false;
  return stdout.split("\n").some((line) => line.trim().length > 0);
}

/**
 * Collects the git facts, or explains why it could not.
 *
 * `run` is injected so a test can drive every branch without a repository:
 * it takes an argv array and returns stdout, or throws the way execFileSync
 * does when git is missing or the command fails.
 *
 * @returns {{commit: string|null, commitShort: string|null, dirty: boolean|null, unavailable: string|null}}
 */
function collectGitState(run) {
  const missing = (reason) => ({
    commit: null,
    commitShort: null,
    dirty: null,
    unavailable: reason,
  });

  let commit;
  try {
    commit = run(["rev-parse", "HEAD"]).trim();
  } catch (e) {
    // Covers both "git is not installed" and "not a git repository". The
    // distinction does not change what the app can show, and git's own
    // sentence is more accurate than a guess at which one it was.
    return missing(describeGitFailure(e));
  }
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    return missing(`git rev-parse HEAD returned something that is not a SHA: ${commit}`);
  }

  let dirty;
  try {
    dirty = isDirtyPorcelain(run(["status", "--porcelain", "--untracked-files=all"]));
  } catch (e) {
    // The commit is known and the tree state is not. Say so rather than
    // claiming clean — a false "Dirty: no" is worse than no answer, because it
    // is the field a reader trusts to decide whether the SHA is the whole
    // story.
    return {
      commit,
      commitShort: commit.slice(0, 7),
      dirty: null,
      unavailable: `git status failed: ${describeGitFailure(e)}`,
    };
  }

  return { commit, commitShort: commit.slice(0, 7), dirty, unavailable: null };
}

/** git's own words where it has any, trimmed to one line. */
function describeGitFailure(e) {
  const stderr = e && e.stderr ? String(e.stderr).trim() : "";
  const first = (stderr || (e && e.message) || "git failed").split("\n")[0];
  return first.trim();
}

/**
 * The object injected under `extra.buildProvenance`.
 *
 * Pure apart from the two injected effects, so a test can assert the exact
 * shape the app will parse.
 */
function buildProvenanceValue(run, now) {
  const git = collectGitState(run);
  // Null-valued keys are OMITTED rather than written as null. Two reasons: the
  // reader treats a missing key and a null key identically (both become "not
  // recorded"), and `expo config --json` does not round-trip a null — it came
  // back as `{}`, which is neither null nor a string and would have to be
  // defended against on the far side anyway. An absent key has no such
  // ambiguity.
  return omitNullish({
    schema: PROVENANCE_SCHEMA,
    commit: git.commit,
    commitShort: git.commitShort,
    dirty: git.dirty,
    builtAt: now.toISOString(),
    builtAtMs: now.getTime(),
    gitUnavailableReason: git.unavailable,
  });
}

/** Drops keys whose value is null or undefined. `false` and `0` are kept. */
function omitNullish(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Memoized for the process, not for the build.
 *
 * gradle's `createExpoConfig` is a fresh node process per build, so this
 * caches nothing across builds. It matters for the dev server, where Metro
 * evaluates the config repeatedly in one long-lived process: without this the
 * timestamp would drift every time something re-read the config, and "the
 * build timestamp" would quietly become "the last time anything asked".
 */
let cached = null;

function withBuildProvenance(config) {
  if (!cached) {
    const cwd = (config._internal && config._internal.projectRoot) || process.cwd();
    const run = (args) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        // stderr is captured rather than inherited so a "not a git repository"
        // message lands in the reason field instead of the build log.
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    cached = buildProvenanceValue(run, new Date());
  }

  return {
    ...config,
    extra: { ...(config.extra ?? {}), buildProvenance: cached },
  };
}

module.exports = withBuildProvenance;
// Exported for the unit tests, which drive the git effects rather than needing
// a repository in a particular state.
module.exports.isDirtyPorcelain = isDirtyPorcelain;
module.exports.collectGitState = collectGitState;
module.exports.buildProvenanceValue = buildProvenanceValue;
module.exports.PROVENANCE_SCHEMA = PROVENANCE_SCHEMA;
