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
//
// GENERATED FEATURES (schema 2)
//
// A commit does not determine what an APK can do: LODNARB_ENABLE_NPU,
// LODNARB_ENABLE_ROUTER and LODNARB_SCHEDULING_ONLY are PREBUILD inputs, and two
// APKs from one SHA have differed in whether the Qualcomm bridge was in them at
// all. So the stamp also carries `features`, read from the stamps the feature
// plugins wrote into the GENERATED android/gradle.properties when prebuild ran
// (plugins/build-features.js). It is never read from `process.env`: this code
// runs inside createExpoConfig, a Node process Gradle spawns with whatever
// environment the developer's shell has NOW, and asking that environment what
// the tree was generated with is exactly how a stale tree passed for a full
// build. A tree with no stamps reports "not-recorded", never "off".
//
// The mod half below appends a short Gradle block that prints the same stamps
// at configuration time, so a raw `gradlew assembleRelease` says what tree it
// is packaging, and fails only when a build profile was explicitly requested
// (`-PlodnarbExpectedProfile=full`) and the tree does not match it.
//
// SIGNING (schema 3)
//
// Which signing mode the APK was packaged under — official (PostCog key),
// community (a developer's own key) or development (debug key) — plus the
// build type and, for official/community, the PUBLIC certificate fingerprint
// the build verified the key against before packaging. It arrives in
// LODNARB_SIGNING_STAMP, which plugins/lodnarb-signing.gradle sets on each
// expo-constants create<Variant>ExpoConfig task from the same Gradle
// invocation's lodnarbSigningMode property (and removes for any variant it
// cannot classify), so it describes this build, not a shell. Outside Gradle
// (Metro, `expo config`) it is absent and the block is omitted: "not
// recorded". It never carries a credential; the APK's real signer is checked
// separately by plugins/release-signing.js.

const { execFileSync } = require("child_process");
const path = require("path");
const { withAppBuildGradle, withGradleProperties } = require("expo/config-plugins");
const {
  readFeatureStamps,
  provenanceFeatures,
  requestedPrebuildRun,
  setPrebuildRun,
  requestedSigningStamp,
} = require("./build-features");

/** Bump when the shape of the injected object changes. Read by the app. */
const PROVENANCE_SCHEMA = 3;

const SIGNING_MODES = ["official", "community", "development", "not-selected"];

/**
 * The signing stamp Gradle handed this process, validated; null when absent
 * or malformed. Only whitelisted public fields survive.
 */
function parseSigningStamp(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let s;
  try {
    s = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!s || typeof s !== "object") return null;
  if (!SIGNING_MODES.includes(s.mode)) return null;
  if (s.buildType !== "release" && s.buildType !== "debug") return null;
  const cert = typeof s.certSha256 === "string" && /^[0-9a-f]{64}$/.test(s.certSha256) ? s.certSha256 : null;
  return omitNullish({ mode: s.mode, buildType: s.buildType, certSha256: cert });
}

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
function buildProvenanceValue(run, now, stamps, signingStamp = null) {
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
    // From the generated tree's stamps, handed in by the caller — see header.
    features: stamps ? provenanceFeatures(stamps) : null,
    // From Gradle, for this variant — see header. Public facts only.
    signing: parseSigningStamp(signingStamp),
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

/** Fences the Gradle report block so it is replaced, never duplicated. */
const BLOCK_START = "// >>> lodnarb generated features (plugins/with-build-provenance.js) >>>";
const BLOCK_END = "// <<< lodnarb generated features <<<";

/**
 * The configuration-time report. Groovy, and as dull as the build-number
 * block beside it: every decision is in plugins/build-features.js
 * (`gradle-report`), which reads the stamps from this tree's own
 * gradle.properties and is unit-tested.
 *
 * Without `-PlodnarbExpectedProfile` it only prints — a raw Gradle build over an
 * already-generated tree is legitimate. With it, a tree that does not match the
 * profile stops the build at configuration, before anything is packaged. The
 * expectation is a Gradle property, never a LODNARB_* variable: the shell's
 * flags say what someone wants now, not what the tree contains.
 */
const GRADLE_BLOCK = [
  BLOCK_START,
  "// Generated by apps/mobile/plugins/with-build-provenance.js — do not edit here.",
  "// Prints the LODNARB features this tree was GENERATED with (the stamps in",
  "// gradle.properties). Fails only when -PlodnarbExpectedProfile=<name> is given",
  "// and the tree does not match. LODNARB_* variables set now change nothing here.",
  "def lodnarbFeatureCommand = ['node', 'plugins/build-features.js', 'gradle-report', rootDir.absolutePath]",
  "def lodnarbExpectedProfile = findProperty('lodnarbExpectedProfile')",
  "if (lodnarbExpectedProfile != null && !lodnarbExpectedProfile.toString().trim().isEmpty()) {",
  "    lodnarbFeatureCommand.add(lodnarbExpectedProfile.toString().trim())",
  "}",
  "def lodnarbFeatureOut = new StringBuffer()",
  "def lodnarbFeatureErr = new StringBuffer()",
  "def lodnarbFeatureProc = lodnarbFeatureCommand.execute(null, new File(projectRoot))",
  "lodnarbFeatureProc.waitForProcessOutput(lodnarbFeatureOut, lodnarbFeatureErr)",
  "def lodnarbFeatureNotes = lodnarbFeatureErr.toString().trim()",
  "if (lodnarbFeatureProc.exitValue() != 0) {",
  '    throw new GradleException("LODNARB generated features: this Android tree does not match the requested build profile.\\n" + lodnarbFeatureNotes)',
  "}",
  "lodnarbFeatureNotes.eachLine { line ->",
  "    if (line.startsWith('WARNING')) {",
  "        logger.warn(line)",
  "    } else {",
  "        logger.lifecycle(line)",
  "    }",
  "}",
  BLOCK_END,
  "",
].join("\n");

/** Same shape as with-build-number's injector, half-block check included. */
function injectFeatureReportBlock(contents) {
  const start = contents.indexOf(BLOCK_START);
  if (start !== -1) {
    const end = contents.indexOf(BLOCK_END, start);
    if (end === -1) {
      throw new Error(
        "android/app/build.gradle contains the start of the LODNARB generated-features block but not its end. " +
          "Re-run `npx expo prebuild --platform android --clean`.",
      );
    }
    const after = contents.slice(end + BLOCK_END.length).replace(/^\r?\n/, "");
    return contents.slice(0, start) + GRADLE_BLOCK + after;
  }
  const separator = contents.endsWith("\n") ? "\n" : "\n\n";
  return contents + separator + GRADLE_BLOCK;
}

function withBuildProvenance(config) {
  if (!cached) {
    const cwd =
      (config._internal && config._internal.projectRoot) || path.resolve(__dirname, "..");
    const run = (args) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        // stderr is captured rather than inherited so a "not a git repository"
        // message lands in the reason field instead of the build log.
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    // The generated tree, read from disk. Inside createExpoConfig this is the
    // tree Gradle is about to package; features never consult the environment.
    // The signing stamp is the one value Gradle sets on this very task (see
    // header), read through build-features.js, the single LODNARB_* reader.
    cached = buildProvenanceValue(
      run,
      new Date(),
      readFeatureStamps(path.join(cwd, "android")),
      requestedSigningStamp(),
    );
  }

  const next = {
    ...config,
    extra: { ...(config.extra ?? {}), buildProvenance: cached },
  };

  // The exact-run proof (plugins/build-features.js): the token this prebuild
  // was handed, written into gradle.properties in the same mod chain as the
  // feature stamps — or removed, when this prebuild was handed none. Read once
  // here, like every flag. It is a run identity, not provenance: it is not part
  // of `cached`, so it never reaches the APK.
  const prebuildRun = requestedPrebuildRun();
  const withRun = withGradleProperties(next, (cfg) => {
    setPrebuildRun(cfg.modResults, prebuildRun);
    return cfg;
  });

  return withAppBuildGradle(withRun, (cfg) => {
    if (cfg.modResults.language !== "groovy") {
      throw new Error(
        `with-build-provenance expects a Groovy app/build.gradle, got ${cfg.modResults.language}.`,
      );
    }
    cfg.modResults.contents = injectFeatureReportBlock(cfg.modResults.contents);
    return cfg;
  });
}

module.exports = withBuildProvenance;
// Exported for the unit tests, which drive the git effects rather than needing
// a repository in a particular state.
module.exports.isDirtyPorcelain = isDirtyPorcelain;
module.exports.collectGitState = collectGitState;
module.exports.buildProvenanceValue = buildProvenanceValue;
module.exports.PROVENANCE_SCHEMA = PROVENANCE_SCHEMA;
module.exports.parseSigningStamp = parseSigningStamp;
module.exports.injectFeatureReportBlock = injectFeatureReportBlock;
module.exports.GRADLE_BLOCK = GRADLE_BLOCK;
module.exports.BLOCK_START = BLOCK_START;
module.exports.BLOCK_END = BLOCK_END;
/** Drops the per-process memo. Tests only; nothing in a build calls it. */
module.exports.resetMemoForTests = () => {
  cached = null;
};
