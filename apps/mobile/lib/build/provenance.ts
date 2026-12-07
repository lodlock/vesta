// Which APK is this, and what source produced it.
//
// One accessor, read by Diagnostics and by nothing else. In particular it is
// read by nothing on the prompt path: build metadata is app-side state, the
// same category as generation metadata, and the rule there applies here for
// the same reasons — see lib/orchestrator/__tests__/generation-metadata-isolation.test.ts
// and __tests__/prompt-isolation.test.ts next to this file. A commit SHA in
// the prompt would cost context on every turn and change the prefix bytes on
// every build, which is a KV-cache change for no benefit to the user.
//
// The values arrive two ways, both of them decided at build time:
//
//   versionName                 from app.json (`expo.version`), moved by hand
//                               at checkpoints: the BASE MAJOR.MINOR.PATCH.
//                               The version shown is MAJOR.MINOR.PATCH.BUILD,
//                               composed from this and versionCode by
//                               lib/build/version-name.ts, the same string
//                               Gradle puts in the manifest. app.json carries
//                               no versionCode at all.
//   versionCode                 from apps/mobile/version.properties, the build
//                               counter, via plugins/with-build-number.js.
//                               Gradle advances that counter at CONFIGURATION
//                               time and assigns the result to
//                               android.defaultConfig.versionCode; the config
//                               plugin then READS the same counter when
//                               expo-constants' createExpoConfig task runs, in
//                               the execution phase that follows. So the
//                               number in the manifest and the number in this
//                               config are one number, read twice.
//   commit / dirty / builtAt    from plugins/with-build-provenance.js, which
//                               runs git on the BUILD MACHINE at preBuild and
//                               injects the result into `extra`. Nothing here
//                               shells out, and nothing here reads the clock:
//                               `builtAt` is a stored instant, so relaunching
//                               the app cannot move it.
//   features (NPU / Router /    from the stamps the feature plugins wrote into
//   scheduling-only)            the GENERATED android/gradle.properties at
//                               prebuild (plugins/build-features.js), read by
//                               the same provenance plugin at preBuild. Never
//                               from the build shell's LODNARB_* variables, which
//                               are prebuild inputs and say nothing about a
//                               tree generated earlier.
//   signing (schema 3)          the signing mode the APK was packaged under —
//                               official (PostCog key), community (a
//                               developer's own key) or development (debug
//                               key) — handed to the provenance plugin by the
//                               same Gradle invocation that selected it
//                               (plugins/lodnarb-signing.gradle). A build-time
//                               statement: the APK does not attest its own
//                               signature, so this is never shown as proof.
//
// Three separate facts, deliberately not merged anywhere:
//   source provenance            commit + dirty: what source this came from.
//   generated-feature provenance features: what the Android tree was generated
//                                WITH. Two APKs from one SHA can differ here.
//   runtime capability           what the device can do NOW (the Qualcomm
//                                runtime probe, the router probe) — answered by
//                                other Diagnostics sections, never inferred
//                                from, or used to fill in, a build feature.
//
// Nothing is invented. A field the build could not determine stays null and is
// rendered as "not recorded" — never as a zero, an empty SHA, or a clean tree.

// Not declared in package.json on purpose: `expo` depends on expo-constants
// directly (`~55.0.7`), so it is installed and version-managed by the SDK.
// Adding it as a top-level dependency made npm re-resolve it to 55.0.17, which
// has dropped `@expo/config` from its own dependencies — and `@expo/config` is
// what expo-constants' own gradle task uses to serialize the app config into
// the APK, i.e. the mechanism this file depends on.
import Constants from "expo-constants";

/** The shape the config plugin injects. Everything nullable; see the header. */
export interface RawBuildProvenance {
  schema?: number;
  commit?: string | null;
  commitShort?: string | null;
  dirty?: boolean | null;
  builtAt?: string | null;
  builtAtMs?: number | null;
  gitUnavailableReason?: string | null;
  /** Schema 2. Strings, because `expo config --json` drops nulls. */
  features?: {
    source?: string;
    treeFound?: boolean;
    npu?: string;
    router?: string;
    schedulingOnly?: string;
  } | null;
  /** Schema 3. Public facts only; never a credential. */
  signing?: {
    mode?: string;
    buildType?: string;
    certSha256?: string;
  } | null;
}

/**
 * The signing mode a build was packaged under.
 *
 * `not-selected` is a release-variant config generated without a mode (no
 * APK can be packaged that way, but the config task can still run);
 * `not-recorded` is an APK built before signing provenance existed, or outside
 * Gradle. Neither is "development".
 */
export type SigningMode = "official" | "community" | "development" | "not-selected" | "not-recorded";

export interface SigningProvenance {
  mode: SigningMode;
  /** The Android build type the config was generated for, or null. */
  buildType: "release" | "debug" | null;
  /**
   * The PUBLIC certificate fingerprint the build checked the key against
   * before packaging (official/community), 64 lowercase hex. Null otherwise.
   */
  certSha256: string | null;
}

/**
 * A generated feature, three ways.
 *
 * `not-recorded` is NOT `off`: an APK built from a tree generated before
 * feature stamping existed carries no answer, and reading that as "off" would
 * claim an old NPU build lacks the NPU.
 */
export type GeneratedFeatureState = "on" | "off" | "not-recorded";

export interface GeneratedFeatures {
  npu: GeneratedFeatureState;
  router: GeneratedFeatureState;
  schedulingOnly: GeneratedFeatureState;
  /**
   * The stamp carried a `features` block at all. False for every APK built
   * before generated-feature provenance existed (schema 1).
   */
  recorded: boolean;
  /**
   * Whether the provenance plugin found a generated android/ tree when it ran.
   * Null when the block itself is absent.
   */
  treeFound: boolean | null;
}

export interface BuildProvenance {
  /**
   * app.json `expo.version`: the BASE version, MAJOR.MINOR.PATCH. The displayed
   * version is `displayVersion(versionName, versionCode)` (lib/build/version-name.ts).
   */
  versionName: string | null;
  /**
   * The build number: apps/mobile/version.properties, advanced automatically
   * once per Gradle invocation. Gaps are expected and harmless; a repeat is
   * not, and the counter fails the build rather than produce one.
   */
  versionCode: number | null;
  /** Full 40-character HEAD SHA at build time. */
  commit: string | null;
  /** The same SHA, short, for the screen. */
  commitShort: string | null;
  /**
   * Working tree differed from `commit` when the build's config was generated.
   *
   * Tracked modifications, staged changes, renames, conflicts or untracked
   * files — `git status --porcelain --untracked-files=all` printing anything.
   * Null when it could not be determined, which is NOT the same as false.
   */
  dirty: boolean | null;
  /** When the build's config was generated, in epoch ms. */
  builtAtMs: number | null;
  /** The same instant as the plugin recorded it, ISO 8601 UTC. */
  builtAt: string | null;
  /** Git's own sentence when the git fields are missing. */
  gitUnavailableReason: string | null;
  /** What the Android tree was GENERATED with. See {@link GeneratedFeatures}. */
  features: GeneratedFeatures;
  /** Which signing mode the build was packaged under. See {@link SigningProvenance}. */
  signing: SigningProvenance;
  /**
   * No `extra.buildProvenance` at all.
   *
   * Distinct from "git was unavailable": this means the config plugin did not
   * run for this build — an APK built before the plugin existed, or a config
   * assembled some other way. Worth saying out loud, because the alternative
   * is a screen that silently shows four empty rows.
   */
  stamped: boolean;
}

/** Just enough of the Expo config to read. Keeps the pure part testable. */
export interface ExpoConfigLike {
  version?: string | null;
  android?: { versionCode?: number | null } | null;
  extra?: { buildProvenance?: unknown } | null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function featureState(value: unknown): GeneratedFeatureState {
  return value === "on" || value === "off" ? value : "not-recorded";
}

/**
 * The features block, validated. Anything other than exactly "on" or "off" is
 * not-recorded — including a boolean, which the plugin never writes.
 */
export function readGeneratedFeatures(raw: unknown): GeneratedFeatures {
  const block =
    raw !== null && typeof raw === "object"
      ? (raw as NonNullable<RawBuildProvenance["features"]>)
      : null;
  return {
    npu: featureState(block?.npu),
    router: featureState(block?.router),
    schedulingOnly: featureState(block?.schedulingOnly),
    recorded: block !== null,
    treeFound: typeof block?.treeFound === "boolean" ? block.treeFound : null,
  };
}

const SIGNING_MODES: readonly SigningMode[] = ["official", "community", "development", "not-selected"];

/** The signing block, validated. Anything malformed is not-recorded. */
export function readSigningProvenance(raw: unknown): SigningProvenance {
  const block =
    raw !== null && typeof raw === "object"
      ? (raw as NonNullable<RawBuildProvenance["signing"]>)
      : null;
  const mode = SIGNING_MODES.find((m) => m === block?.mode);
  const buildType =
    block?.buildType === "release" || block?.buildType === "debug" ? block.buildType : null;
  if (!mode || !buildType) return { mode: "not-recorded", buildType: null, certSha256: null };
  const cert =
    typeof block?.certSha256 === "string" && /^[0-9a-f]{64}$/.test(block.certSha256)
      ? block.certSha256
      : null;
  return { mode, buildType, certSha256: cert };
}

/**
 * Reads provenance out of an Expo config, defensively.
 *
 * Defensive on purpose: the config is a JSON blob that came out of a build,
 * and an old APK's blob will not have the newer fields. Every field is
 * validated by type rather than trusted, so a malformed or partial stamp
 * degrades to nulls instead of putting `undefined` or `[object Object]` on the
 * screen.
 */
export function readBuildProvenance(
  config: ExpoConfigLike | null | undefined,
): BuildProvenance {
  const versionCode = config?.android?.versionCode;
  const raw = config?.extra?.buildProvenance;
  const stamp: RawBuildProvenance | null =
    raw !== null && typeof raw === "object" ? (raw as RawBuildProvenance) : null;

  const commit = nonEmptyString(stamp?.commit);
  return {
    versionName: nonEmptyString(config?.version),
    versionCode: typeof versionCode === "number" ? versionCode : null,
    commit,
    // Derive the short form from the full SHA when the stamp carries one, so
    // the two can never disagree; fall back to what the stamp recorded.
    commitShort: commit ? commit.slice(0, 7) : nonEmptyString(stamp?.commitShort),
    dirty: typeof stamp?.dirty === "boolean" ? stamp.dirty : null,
    builtAtMs:
      typeof stamp?.builtAtMs === "number" && Number.isFinite(stamp.builtAtMs)
        ? stamp.builtAtMs
        : null,
    builtAt: nonEmptyString(stamp?.builtAt),
    gitUnavailableReason: nonEmptyString(stamp?.gitUnavailableReason),
    features: readGeneratedFeatures(stamp?.features),
    signing: readSigningProvenance(stamp?.signing),
    stamped: stamp !== null,
  };
}

/** This build's provenance. Reads the config embedded in the APK, nothing else. */
export function getBuildProvenance(): BuildProvenance {
  return readBuildProvenance(
    (Constants.expoConfig ?? null) as ExpoConfigLike | null,
  );
}
