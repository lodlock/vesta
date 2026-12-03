// What "Check for update" is allowed to do, and what it does with the answer.
//
// THE NETWORK POLICY IS A TYPE, NOT A SETTING
//
// LODNARB is offline-first: every feature works with no internet, and the only
// outbound request a default build makes is downloading a model the user picked.
// A router model is another model the user picks. So the policy is:
//
//   automatic update checks          OFF, with no toggle to turn them on
//   background polling               OFF
//   automatic downloads              OFF
//   startup network checks           OFF
//
// Three user actions, each an explicit tap, each doing exactly one thing:
// check, download, activate. Rollback and deletion are local and never touch
// the network.
//
// `RouterNetworkTrigger` below exists so that is enforceable rather than
// asserted: every network-touching function takes one, and the only values are
// things a person did. There is no `startup`, no `periodic`, no `background`.
// Adding one would be a visible change to this type, reviewed as such.
//
// NOTHING IN THIS MODULE PERFORMS I/O. It decides; a later, separate layer
// fetches. That is why the whole of it is testable with no device and no
// network, and why a test can assert the module contains no fetch at all.

import type {
  RouterHost,
  RouterReleaseEntry,
  RouterUpdateIndex,
} from "./types";
import { checkReleaseCompatibility, type RouterRefusal } from "./compat";
import { compareModelVersions, isNewerModelVersion, parseModelVersion } from "./version";

/**
 * The only reasons a router-model network request may happen.
 *
 * Each is a user action. There is deliberately no value meaning "the app
 * decided to look".
 */
export type RouterNetworkTrigger =
  | "user-check-for-update"
  | "user-download-update"
  | "user-retry-download";

/**
 * Which builds the update flow will offer.
 *
 * `stable` is the default and the only one a normal build uses. `candidate`
 * widens it to `-rc` builds for a developer option that does not exist yet;
 * having the parameter now costs one argument and keeps the filter from being
 * bolted on later as a special case.
 */
export type RouterUpdateChannel = "stable" | "candidate";

/** One release that was looked at and passed over, and why. */
export interface RejectedRelease {
  entry: RouterReleaseEntry;
  reason: RouterRefusal | "wrong-channel" | "not-newer" | "unreadable-version";
  message: string;
}

export type UpdateCheckResult =
  /** A newer compatible release exists. Nothing has been downloaded. */
  | { kind: "available"; entry: RouterReleaseEntry; rejected: RejectedRelease[] }
  /** The installed model is the newest compatible release on this channel. */
  | { kind: "up-to-date"; rejected: RejectedRelease[] }
  /** Newer releases exist but none can run here. The reasons are kept, not summarised away. */
  | { kind: "none-compatible"; rejected: RejectedRelease[] }
  /** The index itself could not be read. */
  | { kind: "index-unreadable"; message: string };

/** Index envelope versions this build can read. */
export const SUPPORTED_INDEX_VERSIONS = [1];

/**
 * Whether a release belongs on a channel.
 *
 * `stable` means exactly `status === "stable"`. Not "stable or better", not
 * "not experimental" — a candidate is a build that has not finished being
 * judged, and the normal flow must never offer one.
 */
export function releaseOnChannel(entry: RouterReleaseEntry, channel: RouterUpdateChannel): boolean {
  if (entry.status === "stable") return true;
  return channel === "candidate" && entry.status === "candidate";
}

/** Parses the small index document. Shape errors are a result, not an exception. */
export function parseUpdateIndex(text: string): { ok: true; index: RouterUpdateIndex } | { ok: false; message: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, message: `update index is not valid JSON: ${(e as Error).message}` };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "update index must be an object" };
  }
  const doc = raw as Record<string, unknown>;
  const indexVersion = doc.indexVersion;
  if (typeof indexVersion !== "number" || !Number.isInteger(indexVersion)) {
    return { ok: false, message: "update index has no integer indexVersion" };
  }
  if (!SUPPORTED_INDEX_VERSIONS.includes(indexVersion)) {
    return { ok: false, message: `update index v${indexVersion} is not readable by this build` };
  }
  if (!Array.isArray(doc.releases)) {
    return { ok: false, message: "update index has no releases array" };
  }
  if (typeof doc.generatedAt !== "string") {
    return { ok: false, message: "update index has no generatedAt" };
  }
  // Entries are shape-checked here only as far as the filter needs; the
  // manifest that arrives with the artifact is the authority and is validated
  // in full. An entry missing a field the filter reads is dropped by
  // `selectUpdate` rather than failing the whole index, so one malformed row
  // does not hide every good release behind it.
  return {
    ok: true,
    index: {
      indexVersion,
      generatedAt: doc.generatedAt,
      releases: doc.releases as RouterReleaseEntry[],
    },
  };
}

function entryIsWellFormed(entry: unknown): entry is RouterReleaseEntry {
  if (typeof entry !== "object" || entry === null) return false;
  const e = entry as Record<string, unknown>;
  return (
    typeof e.modelVersion === "string" &&
    typeof e.status === "string" &&
    typeof e.manifestUrl === "string" &&
    typeof e.artifactUrl === "string" &&
    typeof e.sha256 === "string" &&
    typeof e.sizeBytes === "number" &&
    typeof e.minVestaVersion === "string" &&
    typeof e.requiredRouterProtocolVersion === "number" &&
    typeof e.toolSchemaVersion === "number" &&
    // The optional pre-download hints: absent is fine, present-and-wrong-typed is
    // not. A string `"2"` read as a manifest version would be compared against a
    // list of numbers and silently never match, which looks like an incompatible
    // release rather than a malformed index.
    optionalNumber(e.manifestVersion) &&
    optionalNumber(e.minRouterAdmissionPolicyVersion) &&
    optionalString(e.engine) &&
    optionalString(e.minEngineVersion)
  );
}

const optionalNumber = (value: unknown): boolean =>
  value === undefined || typeof value === "number";
const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

/**
 * Picks the update to offer, if any.
 *
 * `trigger` is unused by the logic and required by the signature: this function
 * is the head of the only path that leads to a download, and a caller that
 * cannot name a user action cannot call it. That is the offline-first policy
 * expressed where it can be checked, rather than written down and hoped for.
 *
 * The highest compatible version wins, not the most recently published one. A
 * republished older build is not an update.
 */
export function selectUpdate(
  index: RouterUpdateIndex,
  host: RouterHost,
  installedVersion: string | null,
  options: { channel?: RouterUpdateChannel; trigger: RouterNetworkTrigger },
): UpdateCheckResult {
  const channel = options.channel ?? "stable";
  const rejected: RejectedRelease[] = [];
  const eligible: RouterReleaseEntry[] = [];

  for (const raw of index.releases) {
    if (!entryIsWellFormed(raw)) continue;
    const entry = raw;

    if (!releaseOnChannel(entry, channel)) {
      rejected.push({
        entry,
        reason: "wrong-channel",
        message: `${entry.modelVersion} is ${entry.status}; this channel offers ${channel === "stable" ? "stable releases only" : "stable and candidate releases"}`,
      });
      continue;
    }

    if (!parseModelVersion(entry.modelVersion)) {
      rejected.push({
        entry,
        reason: "unreadable-version",
        message: `"${entry.modelVersion}" is not a router model version`,
      });
      continue;
    }

    // "Not newer" is checked before compatibility so the reason shown is the
    // one the user cares about. A release older than what is installed being
    // ALSO incompatible is not interesting.
    if (installedVersion !== null && !isNewerModelVersion(entry.modelVersion, installedVersion)) {
      rejected.push({
        entry,
        reason: "not-newer",
        message: `${entry.modelVersion} is not newer than the installed ${installedVersion}`,
      });
      continue;
    }

    const compat = checkReleaseCompatibility(entry, host);
    if (!compat.ok) {
      rejected.push({ entry, reason: compat.reason, message: compat.message });
      continue;
    }

    eligible.push(entry);
  }

  if (eligible.length === 0) {
    const blocked = rejected.some(
      (r) => r.reason !== "not-newer" && r.reason !== "wrong-channel" && r.reason !== "unreadable-version",
    );
    return blocked ? { kind: "none-compatible", rejected } : { kind: "up-to-date", rejected };
  }

  eligible.sort((a, b) => {
    const va = parseModelVersion(a.modelVersion)!;
    const vb = parseModelVersion(b.modelVersion)!;
    return compareModelVersions(vb, va);
  });

  return { kind: "available", entry: eligible[0], rejected };
}

/**
 * What the Settings screen shows about an offered update, before any download.
 *
 * Size is part of it because the user is agreeing to spend it — an update
 * offered without its cost is not an informed tap.
 */
export interface UpdateOffer {
  modelVersion: string;
  sizeBytes: number;
  publishedAt: string;
  releaseNotes: string | null;
}

export function describeOffer(entry: RouterReleaseEntry): UpdateOffer {
  return {
    modelVersion: entry.modelVersion,
    sizeBytes: entry.sizeBytes,
    publishedAt: entry.publishedAt,
    releaseNotes: entry.releaseNotes ?? null,
  };
}
