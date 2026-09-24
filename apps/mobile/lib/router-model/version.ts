// The router model's own version scheme — separate from Vesta's app version.
//
// WHY SEPARATE
//
// The app and the model move for unrelated reasons. A retrained router is not a
// new Vesta, and a Vesta release does not re-qualify a model. Tying them would
// make every model rebuild an app release, which is exactly the coupling the
// manual-update flow exists to avoid.
//
// THE SCHEME
//
//   MAJOR.MINOR.PATCH[-rc.N | -exp.N]
//
//   MAJOR   the tool surface or output contract changed incompatibly. An app
//           that does not know the new tool schema version cannot dispatch what
//           this model proposes. Always paired with a compatibility bump.
//   MINOR   retrained: new data, new coverage, better behaviour. The app needs
//           no change.
//   PATCH   the same training, rebuilt — requantized, re-exported, a new engine
//           build. Behaviour is intended to be unchanged; the eval run still has
//           to prove it on the final .cact.
//   -rc.N   a promotion candidate for the release it names.
//   -exp.N  a throwaway experiment. Never promoted; may be deleted at any time.
//
// STATUS AND VERSION AGREE BY CONSTRUCTION
//
// `stable` has no prerelease, `candidate` is an `rc`, `experimental` is an
// `exp`. That is validated, not conventional, so "newer vs older" and "stable
// vs candidate" are both answerable from the version string alone — which is
// the point, because the alternative is reading it off a filename, and a
// filename is whatever somebody typed. (`rejected` and `superseded` are applied
// after the fact to a build of any shape, so they constrain nothing here.)
//
// ORDERING
//
//   1.2.0-exp.1  <  1.2.0-rc.1  <  1.2.0-rc.2  <  1.2.0  <  1.2.1  <  1.3.0
//
// A prerelease sorts BEFORE the release it is a candidate for, which is the
// semver rule and the one that makes `1.2.0` correctly read as an update to
// `1.2.0-rc.3`.

import { routerArtifactExtension } from "../router/registry";
import type { RouterModelStatus, RouterModelVersion } from "./types";

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-(rc|exp)\.(\d+))?$/;

/**
 * Parses a router model version. Returns null for anything that does not match
 * exactly — including a leading `v`, a build suffix, or a prerelease tag we do
 * not define. Fail closed: an unparseable version is not "probably newer", and
 * the alternative to refusing it is ordering it against something by guesswork.
 */
export function parseModelVersion(raw: string | null | undefined): RouterModelVersion | null {
  if (typeof raw !== "string") return null;
  const match = VERSION_RE.exec(raw);
  if (!match) return null;
  const [, major, minor, patch, tag, ordinal] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: tag ? { tag: tag as "rc" | "exp", ordinal: Number(ordinal) } : null,
    raw,
  };
}

/** Rank within a version's prerelease dimension. Release is highest. */
function prereleaseRank(version: RouterModelVersion): number {
  if (!version.prerelease) return 2;
  return version.prerelease.tag === "rc" ? 1 : 0;
}

/** Negative if `a` is older, positive if newer, 0 if the same version. */
export function compareModelVersions(a: RouterModelVersion, b: RouterModelVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const rank = prereleaseRank(a) - prereleaseRank(b);
  if (rank !== 0) return rank;
  if (!a.prerelease || !b.prerelease) return 0;
  return a.prerelease.ordinal - b.prerelease.ordinal;
}

/**
 * True when `candidate` is strictly newer than `installed`.
 *
 * Either side unparseable answers NO. An update is an action taken on the
 * user's device; "I could not read one of these versions" is not a reason to
 * take it.
 */
export function isNewerModelVersion(
  candidate: string | null | undefined,
  installed: string | null | undefined,
): boolean {
  const a = parseModelVersion(candidate);
  const b = parseModelVersion(installed);
  if (!a || !b) return false;
  return compareModelVersions(a, b) > 0;
}

/** The status a version's own shape implies, or null when it implies none. */
export function statusImpliedByVersion(
  version: RouterModelVersion,
): Extract<RouterModelStatus, "stable" | "candidate" | "experimental"> {
  if (!version.prerelease) return "stable";
  return version.prerelease.tag === "rc" ? "candidate" : "experimental";
}

/**
 * Whether a declared status is allowed to sit on this version string.
 *
 * `rejected` and `superseded` are terminal labels applied to a build after it
 * was made, so they are accepted on any shape. Everything else must agree.
 */
export function statusMatchesVersion(status: RouterModelStatus, version: RouterModelVersion): boolean {
  if (status === "rejected" || status === "superseded") return true;
  return status === statusImpliedByVersion(version);
}

/**
 * The canonical artifact filename for a version and an engine.
 *
 * The filename is DERIVED, never authoritative — the manifest is. This exists so
 * that the derivation happens in one place and a release cannot quietly ship
 * `needle3.cact` again (spike path, see docs/router-model-contract.md).
 *
 * The extension comes from the ENGINE, out of the backend registry, because a
 * deployable artifact's format is a fact about its runtime: Needle ships `.cact`
 * and another engine ships something else. Hard-coding one extension here was
 * fine while there was one engine and would have made a second engine's artifact
 * unnameable.
 *
 * Returns null for an engine no backend claims. Null rather than a guessed
 * extension: a filename is the thing a release author copies, and inventing one
 * for an unknown engine would produce a name nothing can verify.
 */
export function routerArtifactFilename(modelVersion: string, engine: string): string | null {
  const extension = routerArtifactExtension(engine);
  if (!extension) return null;
  return `vesta-router-${modelVersion}${extension}`;
}

// ── Vesta app versions ───────────────────────────────────────────────────────
//
// A plain MAJOR.MINOR.PATCH, because that is what `expo.version` in app.json
// is. Kept here rather than reused from lib/models/npu-compat.ts on purpose:
// that parser tolerates a version embedded in a longer runtime string, which is
// right for a vendor runtime banner and wrong for a compatibility floor a model
// declares. A model that declares "0.2" should be refused, not read as 0.2.0.

const APP_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export interface AppVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseAppVersion(raw: string | null | undefined): AppVersion | null {
  if (typeof raw !== "string") return null;
  const match = APP_VERSION_RE.exec(raw.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function compareAppVersions(a: AppVersion, b: AppVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}
