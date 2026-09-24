// Whether THIS build of Vesta may activate THIS router artifact.
//
// Modelled on lib/models/npu-compat.ts, and for the same reason: the question
// is asked before anything is loaded, and it answers NO by default. Every
// unknown is a refusal. An engine that will not say its version is not
// "probably current"; a tool schema version this build has never heard of is
// not "probably a superset".
//
// The asymmetry is the whole design. A wrong no means the user keeps the router
// model they already had, which works. A wrong yes means a resident process
// loads an artifact that may propose tools this app cannot dispatch, or speak an
// envelope it cannot parse — and the router has no unload, so the recovery is
// killing a process.
//
// Digest and download state are NOT checked here. Those are facts about the
// bytes on disk (artifactState), and keeping them apart means a compatibility
// refusal always says something true about the model rather than about a
// partially finished download.

import type {
  InstalledRouterModel,
  RouterCompatibility,
  RouterHost,
  RouterModelManifest,
  RouterReleaseEntry,
} from "./types";
import { compareAppVersions, parseAppVersion } from "./version";

export type RouterRefusal =
  /** The manifest envelope is newer than this build knows how to read. */
  | "manifest-unsupported"
  /** Built for a different engine entirely. */
  | "engine-mismatch"
  /** The build will not report its engine version, so nothing can be compared. */
  | "engine-version-unknown"
  /** This build's engine is older than the artifact requires. */
  | "engine-too-old"
  /** The artifact needs a router IPC contract this build does not speak. */
  | "protocol-unsupported"
  /** The artifact proposes a tool surface this build cannot dispatch. */
  | "tool-schema-unsupported"
  | "vesta-too-old"
  | "vesta-too-new"
  /** The app's own version is unreadable — refuse rather than assume. */
  | "vesta-version-unknown"
  /** The build was rejected or superseded upstream. */
  | "status-not-activatable"
  /** The bytes are not in a state that may be loaded. */
  | "artifact-not-verified";

export type RouterCompatResult = { ok: true } | { ok: false; reason: RouterRefusal; message: string };

const OK: RouterCompatResult = { ok: true };

function no(reason: RouterRefusal, message: string): RouterCompatResult {
  return { ok: false, reason, message };
}

/**
 * Engine versions are compared as dotted integer runs.
 *
 * Unlike a model version this is a vendor string we do not control, so a
 * trailing suffix is tolerated (`3.1.0-rc2` compares as 3.1.0) but a string
 * with no leading numeric run at all is unparseable and refuses.
 */
function parseEngineVersion(raw: string | null | undefined): number[] | null {
  if (typeof raw !== "string") return null;
  const match = /^(\d+(?:\.\d+)*)/.exec(raw.trim());
  if (!match) return null;
  return match[1].split(".").map(Number);
}

function compareParts(a: number[], b: number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The three version axes, shared by a manifest and an update-index entry.
 *
 * The index carries copies of these fields so the app can filter a list without
 * downloading a manifest per release; running both through one function is what
 * keeps the pre-download filter and the post-download gate from drifting apart
 * and offering the user a download that will be refused on arrival.
 */
export function checkCompatibilityAxes(
  compatibility: RouterCompatibility,
  host: RouterHost,
): RouterCompatResult {
  if (!host.toolSchemaVersions.includes(compatibility.toolSchemaVersion)) {
    return no(
      "tool-schema-unsupported",
      `model targets tool schema v${compatibility.toolSchemaVersion}; this build dispatches ${
        host.toolSchemaVersions.length ? `v${host.toolSchemaVersions.join(", v")}` : "none"
      }`,
    );
  }

  if (compatibility.requiredRouterProtocolVersion !== host.routerProtocolVersion) {
    // Equality, not ">=". The protocol covers both directions of the envelope,
    // so an older model on a newer router is as broken as the reverse. When a
    // build genuinely speaks several, this becomes a list on the host and stays
    // a membership test here.
    return no(
      "protocol-unsupported",
      `model requires router protocol v${compatibility.requiredRouterProtocolVersion}; this build speaks v${host.routerProtocolVersion}`,
    );
  }

  const appVersion = parseAppVersion(host.vestaVersion);
  if (!appVersion) {
    return no("vesta-version-unknown", `cannot read this build's own version "${host.vestaVersion}"`);
  }

  const min = parseAppVersion(compatibility.minVestaVersion);
  if (!min) {
    return no("vesta-version-unknown", `model declares an unreadable minimum Vesta version`);
  }
  if (compareAppVersions(appVersion, min) < 0) {
    return no(
      "vesta-too-old",
      `model needs Vesta ${compatibility.minVestaVersion} or newer; this build is ${host.vestaVersion}`,
    );
  }

  if (compatibility.maxVestaVersion !== null) {
    const max = parseAppVersion(compatibility.maxVestaVersion);
    if (!max) {
      return no("vesta-version-unknown", `model declares an unreadable maximum Vesta version`);
    }
    if (compareAppVersions(appVersion, max) > 0) {
      return no(
        "vesta-too-new",
        `model supports Vesta up to ${compatibility.maxVestaVersion}; this build is ${host.vestaVersion}`,
      );
    }
  }

  return OK;
}

/** Full manifest screen: status, engine, then the three shared axes. */
export function checkManifestCompatibility(
  manifest: RouterModelManifest,
  host: RouterHost,
): RouterCompatResult {
  if (!host.supportedManifestVersions.includes(manifest.manifestVersion)) {
    return no(
      "manifest-unsupported",
      `manifest v${manifest.manifestVersion} is not readable by this build`,
    );
  }

  if (manifest.status === "rejected" || manifest.status === "superseded") {
    return no("status-not-activatable", `this build is marked ${manifest.status} upstream`);
  }

  // Matched by NAME out of the host's list. A manifest declares exactly one
  // engine, so at most one entry can claim it, and an engine no entry claims is a
  // refusal — never "the host probably has something close".
  const engineRef = host.engines.find((candidate) => candidate.name === manifest.runtime.engine);
  if (!engineRef) {
    const hosted = host.engines.map((candidate) => candidate.name);
    return no(
      "engine-mismatch",
      `model was built for ${manifest.runtime.engine}; this build hosts ${
        hosted.length > 0 ? hosted.join(", ") : "no routing engine"
      }`,
    );
  }

  const hostEngine = parseEngineVersion(engineRef.version);
  if (!hostEngine) {
    // The spike's rule, applied here: absent is a value and it is not "yes".
    return no(
      "engine-version-unknown",
      `the ${engineRef.name} runtime did not report a version, so compatibility cannot be established`,
    );
  }
  const required = parseEngineVersion(manifest.runtime.minEngineVersion);
  if (!required) {
    return no("engine-version-unknown", `model declares an unreadable minimum engine version`);
  }
  if (compareParts(hostEngine, required) < 0) {
    return no(
      "engine-too-old",
      `model needs ${manifest.runtime.engine} ${manifest.runtime.minEngineVersion} or newer; this build has ${engineRef.version}`,
    );
  }

  return checkCompatibilityAxes(manifest.compatibility, host);
}

/** Pre-download screen against an index entry, which carries no engine fields. */
export function checkReleaseCompatibility(
  entry: RouterReleaseEntry,
  host: RouterHost,
): RouterCompatResult {
  if (entry.status === "rejected" || entry.status === "superseded") {
    return no("status-not-activatable", `release is marked ${entry.status}`);
  }
  return checkCompatibilityAxes(
    {
      minVestaVersion: entry.minVestaVersion,
      maxVestaVersion: entry.maxVestaVersion,
      requiredRouterProtocolVersion: entry.requiredRouterProtocolVersion,
      toolSchemaVersion: entry.toolSchemaVersion,
    },
    host,
  );
}

/**
 * The gate an activation attempt passes: compatibility AND the state of the
 * bytes.
 *
 * `unverified` is refused as firmly as `quarantined`. It means the digest has
 * not been checked yet — which is the state a download is in a moment before it
 * is either verified or quarantined, and loading on the optimistic reading of
 * "not known to be bad" is how an interrupted transfer gets loaded.
 */
export function screenForActivation(
  model: InstalledRouterModel,
  host: RouterHost,
): RouterCompatResult {
  if (model.artifactState !== "verified") {
    const detail =
      model.artifactState === "incomplete"
        ? "the download did not finish"
        : model.artifactState === "quarantined"
          ? "the file does not match the digest its manifest declares"
          : "the file has not been checked against its digest yet";
    return no("artifact-not-verified", `cannot activate: ${detail}`);
  }
  return checkManifestCompatibility(model.manifest, host);
}
