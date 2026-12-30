// Generated-feature provenance: which native features an Android tree was
// GENERATED with, recorded by the plugins that generated it.
//
// THE FAILURE THIS EXISTS FOR
//
//   LODNARB_ENABLE_NPU, LODNARB_ENABLE_ROUTER and LODNARB_SCHEDULING_ONLY are
//   PREBUILD inputs. They are read by config plugins while `expo prebuild`
//   writes android/, and by nothing that runs afterwards. Setting them before
//   `gradlew assembleRelease` over a tree prebuilt without them changes
//   nothing: Gradle packages whatever the generated tree contains. Several
//   valid-looking release APKs were produced exactly that way — same commit,
//   no Qualcomm bridge — and the Diagnostics Build card, which then carried
//   only a SHA and a build number, could not tell them apart from a full build.
//
//   same git SHA != same native capabilities
//
// THE RULE
//
//   Each feature plugin evaluates its flag ONCE per execution, applies or
//   withdraws the feature from that one value, and stamps the same value into
//   the generated android/gradle.properties:
//
//     lodnarb.features.npu=true|false             (plugins/with-system-actions.js)
//     lodnarb.features.router=true|false          (plugins/with-needle-router.js)
//     lodnarb.features.schedulingOnly=true|false  (plugins/with-permission-profile.js)
//
//   Everything downstream — build provenance in the APK, the Gradle report,
//   the build-profile script — reads the STAMP, never the environment. Reading
//   `process.env.LODNARB_*` after prebuild would ask the current shell what the
//   tree was generated with, which is the bug restated.
//
//   gradle.properties is the location because it is the one generated file
//   that every later phase already reads: Gradle loads it as project
//   properties, `expo prebuild` without `--clean` edits it in place (so a
//   re-prebuild rewrites the stamp rather than leaving a stale one), and the
//   provenance plugin can read it from disk inside expo-constants'
//   createExpoConfig task.
//
// THREE ANSWERS, NOT TWO
//
//   "on", "off", "not-recorded". A tree generated before stamping existed has
//   no keys, and that is NOT a tree generated with the feature off — an old
//   NPU tree would otherwise read as a confident "NPU: off". A value that is
//   neither "true" nor "false" is also not-recorded: guessing at it is how a
//   hand-edited file becomes a claim.
//
// This file is the one interpretation of the flags. A plugin asks
// `requestedFeature(id)`; nothing else parses a LODNARB_* variable.

/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("fs");
const path = require("path");
const { isBaseVersion, composeVersionName } = require("./version-name");

/** Every stamped feature, in display order. */
const FEATURES = [
  {
    id: "npu",
    env: "LODNARB_ENABLE_NPU",
    stampKey: "lodnarb.features.npu",
    label: "NPU",
    plugin: "plugins/with-system-actions.js",
  },
  {
    id: "router",
    env: "LODNARB_ENABLE_ROUTER",
    stampKey: "lodnarb.features.router",
    label: "Router",
    plugin: "plugins/with-needle-router.js",
  },
  {
    id: "schedulingOnly",
    env: "LODNARB_SCHEDULING_ONLY",
    stampKey: "lodnarb.features.schedulingOnly",
    label: "Scheduling-only",
    plugin: "plugins/with-permission-profile.js",
  },
  {
    id: "publicBuild",
    env: "LODNARB_PUBLIC_BUILD",
    stampKey: "lodnarb.features.publicBuild",
    label: "Public",
    plugin: "plugins/public-build.js",
    // Added 2026-12-25. A tree or APK without this stamp predates the feature
    // and cannot be a public build, so for this one "not recorded" satisfies a
    // profile that wants it off. It never satisfies one that wants it on.
    // Shown and embedded only when on, so that other builds do not change.
    addedLater: true,
  },
];

const ON = "on";
const OFF = "off";
const NOT_RECORDED = "not-recorded";

/**
 * Named build profiles.
 *
 * Only profiles with an actual use, and no restrictions between features: the
 * three flags are independent in the plugins (a router build without the NPU
 * compiles — the Needle CMake skips non-arm64 ABIs with a warning — and
 * scheduling-only removes one permission and touches nothing native), so no
 * combination is refused here.
 *
 *   full                 the complete LODNARB build used for physical testing.
 *   default              no flag set: what a bare prebuild produces, and what
 *                        README documents as the default working build.
 *   npu-scheduling-only  the sequence README documented as "in use on this
 *                        fork" before `full` existed (NPU + reduced
 *                        permissions, no router). Kept, not invented.
 *   public               what GitHub builds and publishes: no Qualcomm binary,
 *                        nothing built with the Hexagon SDK. See
 *                        plugins/public-build.js and public-apk-gate.js.
 */
const PROFILES = {
  full: { npu: true, router: true, schedulingOnly: false, publicBuild: false },
  default: { npu: false, router: false, schedulingOnly: false, publicBuild: false },
  "npu-scheduling-only": { npu: true, router: false, schedulingOnly: true, publicBuild: false },
  public: { npu: false, router: true, schedulingOnly: false, publicBuild: true },
};

function featureById(id) {
  const feature = FEATURES.find((f) => f.id === id);
  if (!feature) throw new Error(`Unknown LODNARB build feature: ${id}`);
  return feature;
}

/**
 * Whether a flag is set in an environment. `1` or `true`, as every plugin
 * accepted before this file existed; anything else, including absent, is off.
 */
function flagEnabled(env, id) {
  const value = env[featureById(id).env];
  return value === "1" || value === "true";
}

/**
 * What a plugin should apply, read from ITS OWN process environment.
 *
 * Call it once per plugin execution and pass the result to every mod and to
 * the stamp; calling it again from inside a later mod is a second
 * interpretation that can disagree with the first.
 */
function requestedFeature(id) {
  return flagEnabled(process.env, id);
}

/**
 * Writes one stamp into a withGradleProperties modResults array, in place.
 * Always written, true or false: an explicit false is the answer a legacy tree
 * cannot give.
 */
function setFeatureStamp(properties, id, enabled) {
  const key = featureById(id).stampKey;
  const value = enabled ? "true" : "false";
  const existing = properties.find((p) => p.type === "property" && p.key === key);
  if (existing) existing.value = value;
  else properties.push({ type: "property", key, value });
  return properties;
}

/**
 * A minimal java.util.Properties reader for the generated file: `key=value`
 * lines, `#`/`!` comments, whitespace trimmed. Prebuild writes nothing fancier.
 */
function parseGradleProperties(text) {
  const out = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    out.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return out;
}

function stampValue(raw) {
  if (raw === "true") return ON;
  if (raw === "false") return OFF;
  return NOT_RECORDED;
}

/**
 * The stamps of a generated tree.
 *
 * `treeFound: false` means there is no android/gradle.properties at all —
 * nothing has been generated — which is reported separately from a tree that
 * exists and predates stamping, although every feature is not-recorded in
 * both.
 *
 * @param {string} androidRoot the generated android/ directory
 * @returns {{treeFound: boolean, npu: string, router: string, schedulingOnly: string}}
 */
function readFeatureStamps(androidRoot, fsImpl = fs) {
  const file = path.join(androidRoot, "gradle.properties");
  let text = null;
  try {
    text = fsImpl.readFileSync(file, "utf8");
  } catch {
    text = null;
  }
  const props = text === null ? new Map() : parseGradleProperties(text);
  const out = { treeFound: text !== null };
  for (const f of FEATURES) out[f.id] = stampValue(props.get(f.stampKey));
  return out;
}

/**
 * The shape embedded in the APK under `extra.buildProvenance.features`.
 * Strings throughout: `expo config --json` does not round-trip a null, and
 * not-recorded must survive the trip as itself.
 */
function provenanceFeatures(stamps) {
  const out = { source: "android/gradle.properties", treeFound: stamps.treeFound };
  for (const f of FEATURES) if (!f.addedLater || stamps[f.id] === ON) out[f.id] = stamps[f.id];
  return out;
}

function describeValue(value) {
  if (value === ON) return "on";
  if (value === OFF) return "off";
  return "not recorded";
}

/** "NPU: on · Router: on · Scheduling-only: off" */
function describeStamps(stamps) {
  return FEATURES.filter((f) => !f.addedLater || stamps[f.id] === ON).map((f) => `${f.label}: ${describeValue(stamps[f.id])}`).join(" · ");
}

function profile(name) {
  const p = PROFILES[name];
  if (!p) {
    throw new Error(
      `Unknown LODNARB build profile '${name}'. Known: ${Object.keys(PROFILES).join(", ")}.`,
    );
  }
  return p;
}

/**
 * The environment a profile's prebuild must run with.
 *
 * Every flag is set or REMOVED explicitly — a profile that only set what it
 * wants on would inherit LODNARB_SCHEDULING_ONLY=1 from whatever shell ran it.
 * Removed keys come back as null so a caller (the PowerShell script) can clear
 * them rather than leave them alone.
 */
function profileEnv(name) {
  const p = profile(name);
  const out = {};
  for (const f of FEATURES) out[f.env] = p[f.id] ? "1" : null;
  return out;
}

/**
 * Every way a set of stamps differs from a profile, one exact sentence each.
 * Empty means they match. Not-recorded never matches anything — a full build
 * cannot be proven from a tree that does not say.
 */
function compareToProfile(stamps, name) {
  const p = profile(name);
  const mismatches = [];
  for (const f of FEATURES) {
    const expected = p[f.id] ? ON : OFF;
    const actual = stamps[f.id];
    if (f.addedLater && expected === OFF && (actual === NOT_RECORDED || actual === undefined)) continue;
    if (actual !== expected) {
      mismatches.push(
        `Expected ${f.label}=${describeValue(expected)}; generated stamp says ${describeValue(actual)}.`,
      );
    }
  }
  return mismatches;
}

// ---------------------------------------------------------------------------
// The exact-run proof.
//
// `expo prebuild --clean` can be declined — it asks before cleaning a dirty
// git tree, and answering "No" returns WITHOUT cleaning or regenerating and
// with exit code 0. An exit code is therefore not evidence that the tree was
// regenerated. The build-profile script hands every prebuild a fresh token in
// LODNARB_PREBUILD_RUN; plugins/with-build-provenance.js writes it as
// `lodnarb.prebuildRun` into gradle.properties in the SAME mod chain that writes
// the feature stamps; the script then requires exactly that token. A tree from
// any earlier run — however correctly stamped — carries a different token or
// none, and cannot pass. The token is a run identity only: it is never feature
// truth and never reaches the APK.

const PREBUILD_RUN_ENV = "LODNARB_PREBUILD_RUN";
const PREBUILD_RUN_KEY = "lodnarb.prebuildRun";
const PREBUILD_RUN_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * This prebuild's run token, or null. A value that does not look like a token
 * is ignored rather than written: nothing downstream should match on it.
 */
function requestedPrebuildRun(env = process.env) {
  const value = env[PREBUILD_RUN_ENV];
  return typeof value === "string" && PREBUILD_RUN_PATTERN.test(value) ? value : null;
}

// The signing stamp. Unlike the feature flags, this variable is not a shell
// input: plugins/lodnarb-signing.gradle sets it on each expo-constants
// create<Variant>ExpoConfig task (and removes any inherited copy) from the same
// Gradle invocation's lodnarbSigningMode, so inside that task it describes the
// build being packaged. It is read here so this file stays the one LODNARB_*
// reader; with-build-provenance.js validates it (parseSigningStamp).
const SIGNING_STAMP_ENV = "LODNARB_SIGNING_STAMP";

/** The raw signing stamp Gradle handed this process, or null. Unvalidated. */
function requestedSigningStamp(env = process.env) {
  const value = env[SIGNING_STAMP_ENV];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * Writes the token into a withGradleProperties modResults array, or REMOVES a
 * previous one when this prebuild has none — so a plain prebuild never leaves a
 * stale token behind for a later script run to mistake for its own.
 */
function setPrebuildRun(properties, token) {
  const kept = properties.filter((p) => !(p.type === "property" && p.key === PREBUILD_RUN_KEY));
  if (token) kept.push({ type: "property", key: PREBUILD_RUN_KEY, value: token });
  properties.length = 0;
  properties.push(...kept);
  return properties;
}

// ---------------------------------------------------------------------------
// What each stamp stands for in the generated tree.

const JAVA_DIR = path.join("app", "src", "main", "java", "com", "postcog", "lodnarb");
const AIDL_DIR = path.join("app", "src", "main", "aidl", "com", "postcog", "lodnarb");
const CPP_DIR = path.join("app", "src", "main", "cpp");

function tagAttributes(attrText) {
  const attrs = {};
  for (const m of attrText.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) attrs[m[1]] = m[2];
  return attrs;
}

function tags(xml, name) {
  const out = [];
  for (const m of xml.matchAll(new RegExp(`<${name}\\b([^>]*)>`, "g"))) out.push(tagAttributes(m[1]));
  return out;
}

/** The parts of a generated tree the markers read. Missing files read as empty. */
function readGeneratedTree(androidRoot, fsImpl = fs) {
  const read = (rel) => {
    try {
      return fsImpl.readFileSync(path.join(androidRoot, rel), "utf8");
    } catch {
      return "";
    }
  };
  const manifest = read(path.join("app", "src", "main", "AndroidManifest.xml"));
  return {
    props: parseGradleProperties(read("gradle.properties")),
    buildGradle: read(path.join("app", "build.gradle")),
    permissions: tags(manifest, "uses-permission"),
    services: tags(manifest, "service"),
    nativeLibraries: tags(manifest, "uses-native-library"),
    exists: (rel) => fsImpl.existsSync(path.join(androidRoot, rel)),
  };
}

/**
 * The marker table: ONE place that says what each feature plugin's output
 * looks like, built from the plugins' own exported constants so the facts
 * cannot drift from the code that produces them.
 *
 * Each marker is `{feature, what, present(tree), on, off}`: `on`/`off` say
 * whether the marker must be present (true), absent (false) or is not
 * consulted (undefined) when the stamp says on/off. Required lazily: the
 * plugins require this file, and this table is only needed at verification.
 */
function generatedMarkers() {
  const npu = require("./with-system-actions");
  const router = require("./with-needle-router");
  const perms = require("./with-permission-profile");
  const pub = require("./public-build");
  const music = require("./with-music-engine");
  const hasMusic = (t) => t.props.get(music.PROPERTY) === "true";
  const musicMinSdk = (t) => t.props.get(music.MIN_SDK_PROPERTY) === String(music.MUSIC_MIN_SDK);
  // A public build is arm64-only with compressed libraries too, without the NPU.
  const isPublic = (t) => t.props.get(featureById("publicBuild").stampKey) === "true";
  const markers = [];

  // NPU — with-system-actions.js: bridge copy, Maven dependency, three
  // gradle properties, all moved by one boolean in one plugin execution.
  const bridgeDir = path.resolve(__dirname, "..", "native", "android-npu");
  const bridgeFiles = fs.existsSync(bridgeDir)
    ? fs.readdirSync(bridgeDir).filter((f) => f.endsWith(".kt"))
    : ["LodnarbNpuModule.kt"];
  for (const file of bridgeFiles) {
    markers.push({ feature: "npu", what: file, present: (t) => t.exists(path.join(JAVA_DIR, file)), on: true, off: false });
  }
  const geniex = `com.qualcomm.qti:geniex-android:${npu.GENIEX_VERSION}`;
  markers.push({ feature: "npu", what: `${geniex} dependency`, present: (t) => t.buildGradle.includes(geniex), on: true });
  markers.push({
    feature: "npu",
    what: "a geniex-android dependency",
    present: (t) => t.buildGradle.includes("com.qualcomm.qti:geniex-android"),
    off: false,
  });
  markers.push({
    feature: "npu",
    what: `${npu.MIN_SDK_PROPERTY}=${npu.GENIEX_MIN_SDK}`,
    present: (t) => t.props.get(npu.MIN_SDK_PROPERTY) === String(npu.GENIEX_MIN_SDK),
    on: true,
  });
  markers.push({
    feature: "npu",
    what: `an ${npu.MIN_SDK_PROPERTY} override`,
    // The music engine needs exactly its own floor, also without the NPU bridge.
    present: (t) => t.props.has(npu.MIN_SDK_PROPERTY) && !(hasMusic(t) && musicMinSdk(t)),
    off: false,
  });

  // Music (with-music-engine.js) is no profile feature: its switch is the engine manifest. So its own
  // mark decides, whatever the profile's features are.
  markers.push({
    feature: "npu",
    what: `${music.MIN_SDK_PROPERTY}=${music.MUSIC_MIN_SDK} and the AAR, which its music mark asks for`,
    present: (t) => !hasMusic(t) || (musicMinSdk(t) && t.exists(music.AAR_DEST)),
    on: true,
    off: true,
  });
  markers.push({
    feature: "npu",
    what: "the music engine's AAR without its mark",
    present: (t) => !hasMusic(t) && t.exists(music.AAR_DEST),
    on: false,
    off: false,
  });
  markers.push({
    feature: "npu",
    what: `${npu.ABI_PROPERTY}=${npu.NPU_ABIS}`,
    present: (t) => t.props.get(npu.ABI_PROPERTY) === npu.NPU_ABIS && !isPublic(t),
    on: true,
    off: false,
  });
  markers.push({
    feature: "npu",
    what: `${npu.LEGACY_PACKAGING_PROPERTY}=true`,
    present: (t) => t.props.get(npu.LEGACY_PACKAGING_PROPERTY) === "true" && !isPublic(t),
    on: true,
    off: false,
  });

  // Router — with-needle-router.js: Kotlin, AIDL, C++, the fenced Gradle
  // block and the :router service, every one removed when the flag is off.
  for (const file of router.KOTLIN_FILES) {
    markers.push({ feature: "router", what: file, present: (t) => t.exists(path.join(JAVA_DIR, file)), on: true, off: false });
  }
  for (const file of router.AIDL_FILES) {
    markers.push({ feature: "router", what: file, present: (t) => t.exists(path.join(AIDL_DIR, file)), on: true, off: false });
  }
  for (const file of router.CPP_FILES) {
    markers.push({
      feature: "router",
      what: `cpp/${file.replace(/\\/g, "/")}`,
      present: (t) => t.exists(path.join(CPP_DIR, file)),
      on: true,
      off: false,
    });
  }
  markers.push({
    feature: "router",
    what: "needle-router Gradle block",
    present: (t) => t.buildGradle.includes(router.BLOCK_START) && t.buildGradle.includes(router.BLOCK_END),
    on: true,
    off: false,
  });
  markers.push({
    feature: "router",
    what: `${router.SERVICE_NAME} service in process ${router.ROUTER_PROCESS}`,
    present: (t) =>
      t.services.some(
        (s) => s["android:name"] === router.SERVICE_NAME && s["android:process"] === router.ROUTER_PROCESS,
      ),
    on: true,
  });
  markers.push({
    feature: "router",
    what: `a ${router.SERVICE_NAME} service declaration`,
    present: (t) => t.services.some((s) => s["android:name"] === router.SERVICE_NAME),
    off: false,
  });

  // Public — public-build.js: llama.rn from source, its DSP libraries not
  // copied, the phone's DSP library not declared.
  markers.push({
    feature: "publicBuild",
    what: `${pub.FROM_SOURCE_PROPERTY}=true`,
    present: (t) => t.props.get(pub.FROM_SOURCE_PROPERTY) === "true",
    on: true,
    off: false,
  });
  markers.push({
    feature: "publicBuild",
    what: `${npu.ABI_PROPERTY}=${npu.NPU_ABIS}`,
    present: (t) => t.props.get(npu.ABI_PROPERTY) === npu.NPU_ABIS,
    on: true,
  });
  markers.push({
    feature: "publicBuild",
    what: "public-build Gradle block",
    present: (t) => t.buildGradle.includes(pub.GRADLE_BLOCK),
    on: true,
    off: false,
  });
  markers.push({
    feature: "publicBuild",
    what: "llama.rn's DSP libraries in the assets",
    present: (t) => t.exists(pub.HTP_ASSETS_DIR),
    on: false,
  });
  markers.push({
    feature: "publicBuild",
    what: `a declaration of ${pub.DSP_LIBRARY}`,
    // The Bestagon engine needs it; the gate then demands the engine itself.
    present: (t) =>
      t.props.get(pub.ENGINE_PROPERTY) !== "true" &&
      t.nativeLibraries.some((l) => l["android:name"] === pub.DSP_LIBRARY && l["tools:node"] !== "remove"),
    on: false,
  });

  // Scheduling-only — with-permission-profile.js: the permission's own
  // declaration is dropped and a tools:node="remove" entry added; otherwise
  // the declaration app.json asks for stays and no removal entry exists.
  for (const permission of perms.SCHEDULING_ONLY_REMOVED) {
    const short = permission.replace("android.permission.", "");
    markers.push({
      feature: "schedulingOnly",
      what: `${short} tools:node="remove" entry`,
      present: (t) => t.permissions.some((p) => p["android:name"] === permission && p["tools:node"] === "remove"),
      on: true,
      off: false,
    });
    markers.push({
      feature: "schedulingOnly",
      what: `${short} permission declaration`,
      present: (t) => t.permissions.some((p) => p["android:name"] === permission && p["tools:node"] !== "remove"),
      on: false,
      off: true,
    });
  }
  return markers;
}

/**
 * Cross-checks the stamps against what the generated tree physically contains.
 * A not-recorded stamp has nothing to compare with and is skipped here — it
 * already fails every profile comparison on its own.
 */
function checkGeneratedMarkers(androidRoot, stamps, fsImpl = fs) {
  const tree = readGeneratedTree(androidRoot, fsImpl);
  const problems = [];
  for (const marker of generatedMarkers()) {
    const value = stamps[marker.feature];
    if (value === NOT_RECORDED) continue;
    const expected = value === ON ? marker.on : marker.off;
    if (expected === undefined) continue;
    const present = marker.present(tree);
    if (present === expected) continue;
    const label = featureById(marker.feature).label;
    const word = describeValue(value);
    problems.push(
      expected
        ? `${label} stamp says ${word}, but the generated tree has no ${marker.what}.`
        : `${label} stamp says ${word}, but the generated tree still has ${marker.what}.`,
    );
  }
  return problems;
}

/**
 * Verifies a generated tree against a profile: run token (when given), stamps,
 * then markers.
 *
 * @param {{expectedRun?: string|null}} [options] the token THIS prebuild was
 *   handed; when present, a tree carrying any other token (or none) fails.
 * @returns {{ok: boolean, stamps: object, problems: string[]}}
 */
function verifyTree(androidRoot, name, options = {}, fsImpl = fs) {
  const stamps = readFeatureStamps(androidRoot, fsImpl);
  const problems = [];
  if (!stamps.treeFound) {
    problems.push(`No generated Android tree at ${androidRoot} (gradle.properties is missing).`);
  }
  if (options.expectedRun) {
    const found = readGeneratedTree(androidRoot, fsImpl).props.get(PREBUILD_RUN_KEY);
    if (found !== options.expectedRun) {
      problems.push(
        `The generated tree was not regenerated by this prebuild run: expected ${PREBUILD_RUN_KEY}=` +
          `${options.expectedRun}, found ${found === undefined ? "none" : found}.`,
      );
    }
  }
  problems.push(...compareToProfile(stamps, name));
  problems.push(...checkGeneratedMarkers(androidRoot, stamps, fsImpl));
  return { ok: problems.length === 0, stamps, problems };
}

/**
 * Verifies the provenance an APK embedded (its `app.config` asset, parsed)
 * against a profile, and — when given — against THIS run's identity: the build
 * number the run allocated and the commit it built. An APK with no `features`
 * block predates stamping and fails like any other not-recorded value.
 *
 * The embedded `version` must be the strict MAJOR.MINOR.PATCH base whenever
 * the caller asserts a build number: the four-component version is composed
 * from it (plugins/version-name.js), so a malformed base is a malformed
 * version.
 *
 * @param {{versionCode?: number|null, commit?: string|null}} [identity]
 */
function verifyEmbeddedConfig(config, name, identity = {}) {
  const provenance = config && config.extra && config.extra.buildProvenance;
  const features = provenance && provenance.features;
  const stamps = {};
  for (const f of FEATURES) {
    const v = features && typeof features === "object" ? features[f.id] : undefined;
    stamps[f.id] = v === ON || v === OFF ? v : NOT_RECORDED;
  }
  const problems = [];
  if (!features) problems.push("The APK's embedded build provenance carries no feature stamps.");
  problems.push(...compareToProfile(stamps, name).map((m) => `APK: ${m}`));
  if (identity.versionCode !== undefined && identity.versionCode !== null) {
    const base = config ? config.version : undefined;
    if (!isBaseVersion(base)) {
      problems.push(
        `APK: base version is ${base === undefined ? "not recorded" : `'${base}'`}, not MAJOR.MINOR.PATCH (strict SemVer).`,
      );
    }
    const actual = config && config.android ? config.android.versionCode : undefined;
    if (actual !== identity.versionCode) {
      problems.push(
        `APK: build number is ${actual === undefined ? "not recorded" : actual}, but this run allocated ${identity.versionCode}.`,
      );
    }
  }
  if (identity.commit) {
    const actual = provenance ? provenance.commit : undefined;
    if (actual !== identity.commit) {
      problems.push(
        `APK: built from commit ${actual || "not recorded"}, but this run built ${identity.commit}.`,
      );
    }
  }
  return { ok: problems.length === 0, stamps, problems };
}

/**
 * The last build number issued before the four-component scheme (BUGS #117). APKs up to and
 * including it were built with a three-component manifest versionName equal to the base
 * (`0.4.0`); every later number gets MAJOR.MINOR.PATCH.BUILD. Build numbers are never reused,
 * so an APK's OWN embedded build number says which rule it was built under — a historical APK
 * verifies under its original rule without any rule for new APKs being relaxed. Fixed history:
 * never raise it.
 */
const LAST_PRE_SCHEME_BUILD = 1212;

/**
 * Which manifest-version rule an APK was built under, from its embedded build number.
 *
 * @param {unknown} versionCode
 * @returns {"four-component" | "pre-scheme-three-component"}
 */
function versionRuleFor(versionCode) {
  return Number.isSafeInteger(versionCode) && /** @type {number} */ (versionCode) > 0 &&
    /** @type {number} */ (versionCode) <= LAST_PRE_SCHEME_BUILD
    ? "pre-scheme-three-component"
    : "four-component";
}

/**
 * Verifies Gradle's `output-metadata.json` for the APK — the versionCode and
 * versionName AGP wrote into the manifest, i.e. what Android App Info shows —
 * against the APK's embedded config: versionCode equal, versionName exactly
 * MAJOR.MINOR.PATCH.BUILD composed from the embedded base and that number — or, for an APK
 * built before that scheme (build number <= LAST_PRE_SCHEME_BUILD), exactly the base, its
 * original rule. The rule applied is returned so the caller can state it.
 * Pure; the caller reads the file.
 *
 * `expectedOutputFile` names the file Gradle wrote when the APK being checked is a renamed
 * archive copy (`output-metadata.json` records Gradle's own name); without it the APK's own
 * file name is expected.
 *
 * @param {unknown} metadata parsed output-metadata.json
 * @param {any} config the APK's embedded app.config
 * @param {string} apkName the APK's file name
 * `requiredRule` "four-component" pins the rule instead of choosing it by era: a NEW build
 * (the release script) is never judged by the historical rule, whatever its number.
 *
 * @param {{expectedOutputFile?: string|null, requiredRule?: string|null}} [options]
 * @returns {{problems: string[], versionName: string|null, rule: string|null}}
 */
function verifyOutputMetadata(metadata, config, apkName, options = {}) {
  const problems = [];
  const elements =
    metadata && typeof metadata === "object" && Array.isArray(/** @type {any} */ (metadata).elements)
      ? /** @type {any} */ (metadata).elements
      : null;
  if (!elements || elements.length !== 1) {
    return {
      problems: ["output-metadata.json does not describe exactly one APK; the manifest version cannot be checked."],
      versionName: null,
      rule: null,
    };
  }
  const element = elements[0];
  const outputFile = options.expectedOutputFile || apkName;
  if (element.outputFile !== outputFile) {
    problems.push(`output-metadata.json describes ${element.outputFile}, not ${outputFile}.`);
  }
  const embeddedCode = config && config.android ? config.android.versionCode : undefined;
  if (element.versionCode !== embeddedCode) {
    problems.push(
      `Manifest versionCode ${element.versionCode} differs from the APK's embedded build number ${embeddedCode === undefined ? "(not recorded)" : embeddedCode}.`,
    );
  }
  const rule = options.requiredRule === "four-component" ? "four-component" : versionRuleFor(embeddedCode);
  const base = config ? config.version : undefined;
  let expected = null;
  if (rule === "pre-scheme-three-component") {
    if (isBaseVersion(base)) expected = base;
    else problems.push(`The expected version cannot be composed: the base version must be MAJOR.MINOR.PATCH (strict SemVer), got '${base}'.`);
  } else {
    try {
      expected = composeVersionName(base, embeddedCode);
    } catch (e) {
      problems.push(`The expected version cannot be composed: ${e.message}`);
    }
  }
  if (expected !== null && element.versionName !== expected) {
    problems.push(
      rule === "pre-scheme-three-component"
        ? `Manifest versionName is '${element.versionName}', expected '${expected}' (pre-scheme build <= ${LAST_PRE_SCHEME_BUILD}: MAJOR.MINOR.PATCH).`
        : `Manifest versionName is '${element.versionName}', expected '${expected}' (MAJOR.MINOR.PATCH.BUILD).`,
    );
  }
  return { problems, versionName: typeof element.versionName === "string" ? element.versionName : null, rule };
}

/**
 * Reads `assets/app.config` out of an APK and verifies it. With
 * `identity.outputMetadata` (a path), also verifies the manifest version that
 * file records; a missing or unreadable file is a failure, not a skip.
 */
async function verifyApk(apkPath, name, identity = {}, fsImpl = fs) {
  const JSZip = require("jszip");
  let bytes;
  try {
    bytes = fsImpl.readFileSync(apkPath);
  } catch {
    return { ok: false, stamps: null, problems: [`No APK at ${apkPath}.`] };
  }
  const zip = await JSZip.loadAsync(bytes);
  const entry = zip.file("assets/app.config");
  if (!entry) {
    return {
      ok: false,
      stamps: null,
      problems: [`${apkPath} contains no assets/app.config; its provenance cannot be read.`],
    };
  }
  let config;
  try {
    config = JSON.parse(await entry.async("string"));
  } catch (e) {
    return { ok: false, stamps: null, problems: [`assets/app.config is not JSON: ${e.message}`] };
  }
  const result = verifyEmbeddedConfig(config, name, identity);
  if (!identity.outputMetadata) return result;
  let metadata;
  try {
    metadata = JSON.parse(fsImpl.readFileSync(identity.outputMetadata, "utf8"));
  } catch (e) {
    return {
      ...result,
      ok: false,
      problems: [...result.problems, `Cannot read ${identity.outputMetadata}: ${e.message}`],
    };
  }
  const checked = verifyOutputMetadata(metadata, config, path.basename(apkPath), {
    expectedOutputFile: identity.expectedOutputFile || null,
    requiredRule: identity.requiredRule || null,
  });
  const problems = [...result.problems, ...checked.problems];
  return { ...result, ok: problems.length === 0, problems, versionName: checked.versionName, versionRule: checked.rule };
}

/**
 * The build number a counter file holds, read with the counter's OWN parser
 * (plugins/build-number.js `parseBuildNumber`, which is pure). Read-only: this
 * never resolves, bootstraps or increments anything.
 *
 * @returns {{state: "absent"} | {state: "ok", value: number} | {state: "malformed", reason: string}}
 */
function readVersionCode(file, fsImpl = fs) {
  let text;
  try {
    text = fsImpl.readFileSync(file, "utf8");
  } catch {
    return { state: "absent" };
  }
  try {
    const { parseBuildNumber } = require("./build-number");
    return { state: "ok", value: parseBuildNumber(text, file) };
  } catch (e) {
    return { state: "malformed", reason: e && e.message ? e.message : String(e) };
  }
}

/**
 * The Gradle configuration-time report. Never fails without an explicit
 * expectation: a raw `gradlew assembleRelease` over an already-generated tree
 * is legitimate, it just has to say what that tree is.
 *
 * @returns {{exitCode: number, lines: string[]}}
 */
function gradleReport(androidRoot, expectedProfile, fsImpl = fs) {
  const stamps = readFeatureStamps(androidRoot, fsImpl);
  const lines = [`LODNARB generated features: ${describeStamps(stamps)}`];
  const unrecorded = FEATURES.filter((f) => !f.addedLater && stamps[f.id] === NOT_RECORDED);
  if (unrecorded.length > 0) {
    lines.push(
      "WARNING: this Android tree does not record " +
        unrecorded.map((f) => f.label).join(", ") +
        " — it was generated before feature stamping, or without the plugin that stamps it. " +
        "Use scripts/build-release.ps1 for a reproducible build.",
    );
  }
  if (!expectedProfile) return { exitCode: 0, lines };
  if (!PROFILES[expectedProfile]) {
    lines.push(`Unknown LODNARB build profile '${expectedProfile}'. Known: ${Object.keys(PROFILES).join(", ")}.`);
    return { exitCode: 1, lines };
  }
  const result = verifyTree(androidRoot, expectedProfile, {}, fsImpl);
  if (result.ok) {
    lines.push(`Generated tree matches build profile '${expectedProfile}'.`);
    return { exitCode: 0, lines };
  }
  lines.push(`Generated tree does NOT match build profile '${expectedProfile}':`);
  for (const p of result.problems) lines.push(`  ${p}`);
  return { exitCode: 1, lines };
}

// ---------------------------------------------------------------------------
// CLI. Read-only on every path: nothing here prebuilds, builds, writes a file
// or advances the build counter.
//
//   node plugins/build-features.js profiles
//   node plugins/build-features.js profile-env <profile>
//   node plugins/build-features.js verify-tree <profile> [androidRoot] [--run <token>]
//   node plugins/build-features.js verify-apk <profile> <apk> [--version-code <n>] [--commit <sha>] [--output-metadata <json> [--output-file <name>] [--version-rule four-component|by-era]]
//   node plugins/build-features.js read-version-code <version.properties>
//   node plugins/build-features.js gradle-report <androidRoot> [profile]

/** Splits `--name value` options from positional arguments. */
function splitOptions(args) {
  const positional = [];
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      options[args[i].slice(2)] = args[i + 1];
      i++;
    } else {
      positional.push(args[i]);
    }
  }
  return { positional, options };
}

async function main(argv, out = console) {
  const [command, ...rest] = argv;
  const { positional: args, options } = splitOptions(rest);
  const defaultAndroid = path.resolve(__dirname, "..", "android");
  switch (command) {
    case "profiles":
      out.log(JSON.stringify(PROFILES, null, 2));
      return 0;
    case "profile-env":
      out.log(JSON.stringify(profileEnv(args[0])));
      return 0;
    case "verify-tree": {
      const androidRoot = args[1] ? path.resolve(args[1]) : defaultAndroid;
      const result = verifyTree(androidRoot, args[0], { expectedRun: options.run || null });
      out.error(`Generated features: ${describeStamps(result.stamps)}`);
      for (const p of result.problems) out.error(`MISMATCH: ${p}`);
      return result.ok ? 0 : 1;
    }
    case "verify-apk": {
      const versionCode =
        options["version-code"] !== undefined ? Number(options["version-code"]) : null;
      if (versionCode !== null && !Number.isSafeInteger(versionCode)) {
        out.error(`MISMATCH: --version-code is not a build number: ${options["version-code"]}`);
        return 1;
      }
      const ruleOption = options["version-rule"];
      if (ruleOption !== undefined && ruleOption !== "four-component" && ruleOption !== "by-era") {
        out.error(`MISMATCH: --version-rule must be four-component or by-era, got ${ruleOption}`);
        return 1;
      }
      const result = await verifyApk(path.resolve(args[1]), args[0], {
        versionCode,
        commit: options.commit || null,
        outputMetadata: options["output-metadata"] ? path.resolve(options["output-metadata"]) : null,
        expectedOutputFile: options["output-file"] || null,
        requiredRule: options["version-rule"] || null,
      });
      if (result.stamps) out.error(`APK features: ${describeStamps(result.stamps)}`);
      if (result.versionName) out.error(`APK version: ${result.versionName}`);
      if (result.versionRule) {
        out.error(
          result.versionRule === "pre-scheme-three-component"
            ? `Version rule: pre-scheme (build <= ${LAST_PRE_SCHEME_BUILD}), manifest versionName MAJOR.MINOR.PATCH`
            : "Version rule: MAJOR.MINOR.PATCH.BUILD",
        );
      }
      for (const p of result.problems) out.error(`MISMATCH: ${p}`);
      return result.ok ? 0 : 1;
    }
    case "read-version-code": {
      const result = readVersionCode(path.resolve(args[0]));
      if (result.state === "ok") {
        out.log(String(result.value));
        return 0;
      }
      if (result.state === "absent") return 3;
      out.error(result.reason);
      return 1;
    }
    case "gradle-report": {
      const report = gradleReport(path.resolve(args[0]), args[1] || null);
      for (const line of report.lines) out.error(line);
      return report.exitCode;
    }
    default:
      out.error(
        "usage: build-features.js profiles | profile-env <profile> | " +
          "verify-tree <profile> [androidRoot] [--run <token>] | " +
          "verify-apk <profile> <apk> [--version-code <n>] [--commit <sha>] [--output-metadata <json> [--output-file <name>] [--version-rule four-component|by-era]] | " +
          "read-version-code <file> | gradle-report <androidRoot> [profile]",
      );
      return 2;
  }
}

module.exports = {
  FEATURES,
  PROFILES,
  ON,
  OFF,
  NOT_RECORDED,
  flagEnabled,
  requestedFeature,
  setFeatureStamp,
  parseGradleProperties,
  readFeatureStamps,
  provenanceFeatures,
  describeStamps,
  profileEnv,
  compareToProfile,
  PREBUILD_RUN_ENV,
  PREBUILD_RUN_KEY,
  requestedPrebuildRun,
  setPrebuildRun,
  SIGNING_STAMP_ENV,
  requestedSigningStamp,
  readGeneratedTree,
  generatedMarkers,
  checkGeneratedMarkers,
  verifyTree,
  verifyEmbeddedConfig,
  verifyApk,
  verifyOutputMetadata,
  versionRuleFor,
  LAST_PRE_SCHEME_BUILD,
  readVersionCode,
  gradleReport,
  main,
};

// AFTER module.exports, deliberately: verification lazily requires the
// plugins, which require this file back. Run as a CLI with the exports not
// yet assigned, they would capture an empty object through the cycle.
if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e && e.message ? e.message : String(e));
      process.exit(2);
    },
  );
}
