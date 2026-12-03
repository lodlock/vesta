// Whether THIS build of LODNARB may activate THIS router artifact.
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
// FOUR AXES, AND ONE OF THEM IS NOT ABOUT RUNNABILITY
//
// Most of what is checked here asks whether this build can run the artifact at
// all: the engine, the protocol, the tool surface, the app version. One axis —
// `minRouterAdmissionPolicyVersion` — asks whether this build still REFUSES what
// the model was measured behind, and it is the one whose absence fails silently.
// A model whose eval result rests on the host rejecting an ungrounded argument
// and re-deriving every temporal value will load and route perfectly on a host
// that does neither. See `lib/guards/admission-policy.ts`.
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
import {
  compareAppVersions,
  compareRuntimeVersions,
  parseAppVersion,
  parseRuntimeVersion,
} from "./version";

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
  /**
   * The artifact was evaluated behind deterministic protections this build does
   * not provide.
   *
   * The only refusal here that is about SAFETY rather than about whether the
   * artifact will run. It is also the only one whose failure is silent if it is
   * not checked: the model loads, routes, and proposes exactly what it proposed
   * on the eval harness — with fewer refusals between it and the device.
   */
  | "admission-policy-too-old"
  /**
   * The artifact was built against model INPUT this build does not supply.
   *
   * One reason with a FIELD, rather than four reasons: a caller branches on
   * "the inference contract does not match" and reads which field to find out
   * what to fix, and a new field in the contract does not become a new value
   * every consumer has to learn. `RouterCompatResult` carries `field` for this
   * refusal and only for this one.
   */
  | "inference-contract-mismatch"
  /**
   * A v2 artifact on a build that cannot state what it feeds the engine.
   *
   * Distinct from a mismatch, and the distinction is the fix: a mismatch means
   * the artifact was built against something else, this means nothing can be
   * established either way. Today it is the NORMAL state — no LODNARB router model
   * exists, so no system prompt is configured — and reporting it as a mismatch
   * would blame the artifact for the host being unconfigured.
   */
  | "inference-contract-unverifiable"
  /** A v2 manifest with no `inferenceContract`, or a v1 manifest carrying one. */
  | "inference-contract-missing"
  | "vesta-too-old"
  | "vesta-too-new"
  /** The app's own version is unreadable — refuse rather than assume. */
  | "vesta-version-unknown"
  /** The build was rejected or superseded upstream. */
  | "status-not-activatable"
  /** The bytes are not in a state that may be loaded. */
  | "artifact-not-verified";

export type RouterCompatResult =
  | { ok: true }
  | {
      ok: false;
      reason: RouterRefusal;
      message: string;
      /**
       * Which inference-contract field disagreed.
       *
       * Present only for the three `inference-contract-*` refusals. A value
       * rather than something recoverable from `message`, for the reason
       * `RouterRefusalKind` gives: a caller that string-matched its own error
       * prose would acquire a dependency on the prose.
       */
      field?: InferenceContractField;
    };

/** The four comparable parts of the inference contract. */
export type InferenceContractField =
  | "systemPromptSha256"
  | "toolSurfaceSha256"
  | "routerPolicyVersion"
  | "contextTemplateVersion";

const OK: RouterCompatResult = { ok: true };

function no(reason: RouterRefusal, message: string): RouterCompatResult {
  return { ok: false, reason, message };
}

function noField(
  reason: RouterRefusal,
  field: InferenceContractField,
  message: string,
): RouterCompatResult {
  return { ok: false, reason, message, field };
}

// Engine versions are compared with FULL semver precedence, prerelease
// included, by `compareRuntimeVersions` in `./version.ts`.
//
// This used to take the leading dotted integer run and throw the suffix away, so
// `0.9.0-beta` and `0.9.0` compared EQUAL. That is wrong in the expensive
// direction: a manifest requiring the final `0.9.0` was satisfied by a beta
// runtime — exactly the "close enough" assumption every other rule in this file
// refuses. The shipped LiteRT-LM runtime is `0.9.0-beta`, so this is not a
// hypothetical.
//
// A string with no leading numeric run is still unparseable and still refuses
// with `engine-version-unknown`, rather than being ordered by guesswork.

/**
 * The four version axes, shared by a manifest and an update-index entry.
 *
 * The index carries copies of these fields so the app can filter a list without
 * downloading a manifest per release; running both through one function is what
 * keeps the pre-download filter and the post-download gate from drifting apart
 * and offering the user a download that will be refused on arrival.
 *
 * Order is deliberate: the tool surface and the admission policy are checked
 * before the protocol and the app version, so a model this build would refuse on
 * SAFETY grounds says so rather than being reported as a protocol mismatch it
 * also happens to have.
 */
/**
 * The admission policy floor a manifest declares, or null when it is unusable.
 *
 * `undefined` reads as 0 — a document issued before the field existed makes no
 * claim, and manifest v1 is allowed none. `null` does NOT: it is an explicit
 * value, and an explicit value that is not a usable version is a producer bug
 * rather than silence. The two used to collapse through a `??`, which meant a
 * `null` that reached a host some other way than the validator was admitted
 * while a float was refused.
 */
function requiredAdmissionPolicy(compatibility: RouterCompatibility): number | null {
  const declared = compatibility.minRouterAdmissionPolicyVersion;
  if (declared === undefined) return 0;
  if (typeof declared !== "number" || !Number.isInteger(declared) || declared < 1) return null;
  return declared;
}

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

  // The safety axis, and `>=` rather than equality — see
  // `RouterCompatibility.minRouterAdmissionPolicyVersion`. A stricter host
  // satisfies everything a model was evaluated behind, so a later version is
  // always acceptable and only an EARLIER one refuses.
  //
  // An absent field reads as 0: a manifest issued before the field existed makes
  // no claim about admission semantics, and inventing one for it would refuse
  // every artifact in the field over a contract nobody had been told about. The
  // allowance is bounded in manifest.ts, which requires a real version for a
  // `stable` release — so the only manifests this admits unchecked are the
  // experimental and candidate builds a developer installed on purpose.
  const required = requiredAdmissionPolicy(compatibility);
  if (required === null) {
    // Unparseable is not "probably fine". A manifest that states a requirement
    // nobody can evaluate is refused, exactly as an unreadable engine version is.
    return no(
      "admission-policy-too-old",
      `model declares an unreadable minimum admission policy version (${String(
        compatibility.minRouterAdmissionPolicyVersion,
      )})`,
    );
  }
  if (host.routerAdmissionPolicyVersion < required) {
    return no(
      "admission-policy-too-old",
      `model was evaluated behind admission policy v${required}; this build enforces v${host.routerAdmissionPolicyVersion}`,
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
    return no("vesta-version-unknown", `model declares an unreadable minimum LODNARB version`);
  }
  if (compareAppVersions(appVersion, min) < 0) {
    return no(
      "vesta-too-old",
      `model needs LODNARB ${compatibility.minVestaVersion} or newer; this build is ${host.vestaVersion}`,
    );
  }

  if (compatibility.maxVestaVersion !== null) {
    const max = parseAppVersion(compatibility.maxVestaVersion);
    if (!max) {
      return no("vesta-version-unknown", `model declares an unreadable maximum LODNARB version`);
    }
    if (compareAppVersions(appVersion, max) > 0) {
      return no(
        "vesta-too-new",
        `model supports LODNARB up to ${compatibility.maxVestaVersion}; this build is ${host.vestaVersion}`,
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

  const hostEngine = parseRuntimeVersion(engineRef.version);
  if (!hostEngine) {
    // The spike's rule, applied here: absent is a value and it is not "yes".
    // `null` reaches this for Needle today, because nothing in this build knows
    // which Needle drop it carries — see `lib/router/runtime-versions.ts`.
    return no(
      "engine-version-unknown",
      `the ${engineRef.name} runtime did not report a version, so compatibility cannot be established`,
    );
  }
  const requiredEngine = parseRuntimeVersion(manifest.runtime.minEngineVersion);
  if (!requiredEngine) {
    return no("engine-version-unknown", `model declares an unreadable minimum engine version`);
  }
  if (compareRuntimeVersions(hostEngine, requiredEngine) < 0) {
    return no(
      "engine-too-old",
      `model needs ${manifest.runtime.engine} ${manifest.runtime.minEngineVersion} or newer; this build has ${engineRef.version}`,
    );
  }

  const axes = checkCompatibilityAxes(manifest.compatibility, host);
  if (!axes.ok) return axes;

  // Last, and only for a manifest: the index entry that `checkReleaseCompatibility`
  // screens carries no digests and must not pretend to. Byte identity is a
  // post-download question by construction.
  return checkInferenceContract(manifest, host);
}

/**
 * Whether the model input this build supplies is the input the artifact was
 * built against.
 *
 * Keyed on the manifest version, not on whether the block happens to be present:
 *
 *   v1  legacy Needle. MUST NOT carry a contract. A v1 manifest with one is
 *       refused rather than half-checked, because partially enforcing an
 *       identity contract is indistinguishable from not enforcing it.
 *   v2  MUST carry one, and all four parts are compared.
 *
 * The two digests are compared only once this build can state its own. A null on
 * this side is `inference-contract-unverifiable` — a different answer from a
 * mismatch, and today the normal one, because no LODNARB router model exists and
 * so no system prompt is configured.
 */
export function checkInferenceContract(
  manifest: RouterModelManifest,
  host: RouterHost,
): RouterCompatResult {
  const declared = manifest.inferenceContract;

  if (manifest.manifestVersion < 2) {
    if (declared) {
      return no(
        "inference-contract-missing",
        `manifest v${manifest.manifestVersion} must not declare an inference contract; it is a v2 field`,
      );
    }
    return OK;
  }

  if (!declared) {
    return no(
      "inference-contract-missing",
      "manifest v2 must declare an inference contract (systemPromptSha256, toolSurfaceSha256, routerPolicyVersion, contextTemplateVersion)",
    );
  }

  const identity = host.inferenceIdentity;

  // Versions first. They are cheap, they are never unverifiable, and a model
  // taught a different grounding policy or shown a different temporal block is a
  // more fundamental mismatch than a reworded tool description.
  if (identity.routerPolicyVersion !== declared.routerPolicyVersion) {
    return noField(
      "inference-contract-mismatch",
      "routerPolicyVersion",
      `model was built against router policy v${declared.routerPolicyVersion}; this build states v${identity.routerPolicyVersion}`,
    );
  }
  if (identity.contextTemplateVersion !== declared.contextTemplateVersion) {
    return noField(
      "inference-contract-mismatch",
      "contextTemplateVersion",
      `model was built against time-context template v${declared.contextTemplateVersion}; this build renders v${identity.contextTemplateVersion}`,
    );
  }

  for (const field of ["systemPromptSha256", "toolSurfaceSha256"] as const) {
    const mine = identity[field];
    if (mine === null) {
      return noField(
        "inference-contract-unverifiable",
        field,
        `this build cannot state its ${field === "systemPromptSha256" ? "router system prompt" : "tool surface"}, so the artifact's inference contract cannot be established`,
      );
    }
    if (mine !== declared[field]) {
      return noField(
        "inference-contract-mismatch",
        field,
        `model was built against ${field} ${declared[field]}; this build supplies ${mine}`,
      );
    }
  }

  return OK;
}

/**
 * Pre-download screen against an index entry.
 *
 * NOT AUTHORITATIVE, AND SHAPED BY THAT. Every field here is a COPY of the
 * manifest's, and the manifest that arrives with the artifact is re-validated
 * from scratch and wins any disagreement — the index is the file a stale CDN or
 * a hostile mirror has the easiest time serving. So this exists to decline an
 * obviously incompatible build before spending 34 MB of someone's data, never
 * to accept one.
 *
 * WHAT IT CAN AND CANNOT SCREEN
 *
 * It screens everything that is a VERSION: the four compatibility axes, the
 * manifest envelope, and — new — the engine and its runtime floor. It cannot
 * screen the inference contract, because that is byte identity and an index
 * entry carries no digests; a release whose prompt or tool surface does not
 * match is therefore offered, downloaded, and refused by its own manifest. That
 * asymmetry is deliberate rather than an omission: putting digests in the index
 * would invite trusting them.
 *
 * ABSENT IS NOT FILTERED ON. An entry that states no engine, no manifest version
 * and no policy floor is offered — it is a legacy index, and refusing it on
 * fields it was never asked for would make "Check for update" stop working for
 * exactly the releases that predate this change.
 */
export function checkReleaseCompatibility(
  entry: RouterReleaseEntry,
  host: RouterHost,
): RouterCompatResult {
  if (entry.status === "rejected" || entry.status === "superseded") {
    return no("status-not-activatable", `release is marked ${entry.status}`);
  }

  // The envelope first: an app that cannot read the manifest cannot act on any
  // other field in it, so this is the one refusal that makes the rest moot.
  // Absent reads as 1, the only version that existed before the field.
  const manifestVersion = entry.manifestVersion ?? 1;
  if (!host.supportedManifestVersions.includes(manifestVersion)) {
    return no(
      "manifest-unsupported",
      `release declares manifest v${manifestVersion}; this build reads v${host.supportedManifestVersions.join(", v")}`,
    );
  }

  // The engine, and only when the entry names one. An entry that does not is a
  // legacy entry, and `engine-mismatch` here would be a guess about a field it
  // never carried.
  if (entry.engine !== undefined) {
    const engineRef = host.engines.find((candidate) => candidate.name === entry.engine);
    if (!engineRef) {
      const hosted = host.engines.map((candidate) => candidate.name);
      return no(
        "engine-mismatch",
        `release targets ${entry.engine}; this build hosts ${hosted.length > 0 ? hosted.join(", ") : "no routing engine"}`,
      );
    }
    if (entry.minEngineVersion !== undefined) {
      const hostEngine = parseRuntimeVersion(engineRef.version);
      const needed = parseRuntimeVersion(entry.minEngineVersion);
      if (!hostEngine || !needed) {
        return no(
          "engine-version-unknown",
          !hostEngine
            ? `the ${entry.engine} runtime did not report a version, so compatibility cannot be established`
            : `release declares an unreadable minimum engine version "${entry.minEngineVersion}"`,
        );
      }
      if (compareRuntimeVersions(hostEngine, needed) < 0) {
        return no(
          "engine-too-old",
          `release needs ${entry.engine} ${entry.minEngineVersion} or newer; this build has ${engineRef.version}`,
        );
      }
    }
  }

  return checkCompatibilityAxes(
    {
      minVestaVersion: entry.minVestaVersion,
      maxVestaVersion: entry.maxVestaVersion,
      requiredRouterProtocolVersion: entry.requiredRouterProtocolVersion,
      toolSchemaVersion: entry.toolSchemaVersion,
      // Carried through so the pre-download filter cannot offer the user a
      // download the post-download gate will refuse — the stated reason both
      // paths run through one function.
      minRouterAdmissionPolicyVersion: entry.minRouterAdmissionPolicyVersion,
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
