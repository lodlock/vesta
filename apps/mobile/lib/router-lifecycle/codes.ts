// Why an install, a verification, an activation or a rollback did not happen.
//
// A VOCABULARY, NOT A SENTENCE
//
// Every failure in this module is a `RouterLifecycleCode` plus a message. The
// code is what a caller branches on, a diagnostics row renders and a bug report
// carries; the message is for a human and is never parsed. That split is the
// same one `RouterRefusalKind` makes in `lib/router/types.ts`, and for the same
// reason: a guard that recovers its own meaning by string-matching its own error
// prose acquires a dependency on the prose.
//
// WHAT IS DELIBERATELY NOT IN HERE
//
// Nothing that would put model output, a prompt, a user utterance or an engine's
// raw text into a code or a message. A lifecycle failure is about a FILE, a
// MANIFEST or a POINTER — none of which are model output — and the one place the
// two could meet is an activation that failed because the engine rejected the
// artifact. That carries the ENGINE's error string, which is a runtime
// diagnostic, and never a completion.
//
// The reason that matters: these codes reach a Settings row and a diagnostics
// report, both of which are read by a person and copied into a bug report.
// `docs/router-backends.md` §4 keeps raw engine output in the host's own debug
// record for exactly this reason, and the lifecycle must not become the leak the
// routing path was careful not to be.

/** Every way an install, a verify, an activation or a rollback can refuse. */
export type RouterLifecycleCode =
  // -- install / staging ------------------------------------------------------
  /** The candidate artifact is not where the caller said it is. */
  | "artifact-missing"
  /** The artifact is on disk and its length is not what the manifest declares. */
  | "artifact-size-mismatch"
  /** The manifest document did not parse or did not validate. Problems are attached. */
  | "manifest-invalid"
  /** The manifest file itself could not be read. */
  | "manifest-unreadable"
  /** The manifest declares an engine other than the backend the caller asked for. */
  | "engine-mismatch"
  /** This device cannot hash, so nothing about the bytes can be established. */
  | "digest-unavailable"
  /** The artifact hashed to something other than the manifest's digest. */
  | "digest-mismatch"
  /** A file operation failed - copy, move, delete, or writing the manifest. */
  | "storage-failed"
  /** A version already installed for this engine was offered again as a candidate. */
  | "already-installed"

  // -- compatibility ----------------------------------------------------------
  /** `screenForActivation` refused. The detail carries the specific axis. */
  | "incompatible"

  // -- activation -------------------------------------------------------------
  /** Asked to activate a version this engine has no installed record of. */
  | "not-installed"
  /** The engine refused the artifact, or refused the tool surface. */
  | "load-failed"
  /** The activation pointer could not be persisted. Nothing was changed. */
  | "persist-failed"

  // -- rollback ---------------------------------------------------------------
  /** A rollback was asked for and there is no previous known-good model. */
  | "no-rollback-target"
  /** The candidate failed AND there was nothing to fall back to. */
  | "no-fallback"

  // -- deletion ---------------------------------------------------------------
  /** The bundled baseline, or the active model. Neither may be deleted. */
  | "delete-refused";

/**
 * What a code cannot carry on its own.
 *
 * Structured rather than interpolated into `message`, so a caller can render it
 * and a test can assert on it without reading English.
 */
export interface RouterLifecycleDetail {
  /** Dotted-path problems from `parseRouterManifest`. */
  manifestProblems?: { field: string; reason: string }[];
  /** For `digest-mismatch`: what was declared and what the bytes hashed to. */
  expectedSha256?: string;
  actualSha256?: string;
  /** For `artifact-size-mismatch`. */
  expectedBytes?: number;
  actualBytes?: number;
  /** For `incompatible`: the `RouterRefusal` from `compat.ts`, unmodified. */
  compatRefusal?: string;
  /** For `engine-mismatch`: what was asked for and what the manifest declares. */
  requestedEngine?: string;
  manifestEngine?: string;
  /** For `load-failed`: which stage, and the RUNTIME's error. Never model output. */
  loadStage?: "load-failed" | "init-failed";
  engineError?: string;
  /** The version the operation was about, when there is one. */
  modelVersion?: string;
}

/** A refusal, as a value. */
export interface RouterLifecycleFailure {
  code: RouterLifecycleCode;
  message: string;
  detail?: RouterLifecycleDetail;
}

export function failure(
  code: RouterLifecycleCode,
  message: string,
  detail?: RouterLifecycleDetail,
): RouterLifecycleFailure {
  return detail ? { code, message, detail } : { code, message };
}

/**
 * One line a developer can act on, per code.
 *
 * Mirrors `lib/router-spike/errors.ts`'s `explain`. Advice, not a restatement of
 * the code: a table that says "artifact-missing: the artifact is missing" costs a
 * lookup and gives nothing back.
 */
const EXPLANATIONS: Record<RouterLifecycleCode, string> = {
  "artifact-missing":
    "Nothing at that path. Check the placement documented in docs/router-evaluation.md before re-running the install.",
  "artifact-size-mismatch":
    "The file's length disagrees with the manifest. Usually a truncated transfer; re-fetch rather than re-hash.",
  "manifest-invalid": "Fix the fields listed in manifestProblems and re-issue the manifest.",
  "manifest-unreadable": "The manifest file could not be read - check the path and permissions.",
  "engine-mismatch":
    "A manifest is bound to one engine. Install it through the backend that hosts that engine, or re-issue it for this one.",
  "digest-unavailable":
    "This device cannot compute a file digest, so the bytes cannot be verified. Unverified is refused as firmly as quarantined.",
  "digest-mismatch":
    "The bytes are not the bytes the manifest describes. The file is quarantined and is never a rollback target.",
  "storage-failed": "A file operation failed. The previously active model was not touched.",
  "already-installed":
    "That version is already installed for this engine. Delete it first to reinstall.",
  incompatible:
    "See compatRefusal for which axis refused - engine, protocol, tool schema or app version.",
  "not-installed": "There is no installed record for that version on this engine.",
  "load-failed":
    "The engine would not run the artifact. LODNARB rolled back if it could; the failed model is kept, with its error, rather than deleted.",
  "persist-failed":
    "The pointer could not be written, so nothing was changed. The previous model is still active.",
  "no-rollback-target":
    "There is no previous known-good model. A rollback is refused rather than approximated.",
  "no-fallback":
    "The activation failed with nothing behind it. The pointer still names the failed model, because nothing was uninstalled.",
  "delete-refused":
    "The bundled baseline is the offline floor and the active model is in use. Deactivate first; the baseline never goes.",
};

export function explainLifecycle(code: RouterLifecycleCode): string {
  return EXPLANATIONS[code];
}

/** One line per failure, for a log or a diagnostics report. */
export function describeLifecycleFailure(f: RouterLifecycleFailure): string {
  const problems = f.detail?.manifestProblems
    ?.map((p) => (p.field ? `${p.field}: ${p.reason}` : p.reason))
    .join("; ");
  return problems ? `${f.code}: ${f.message} (${problems})` : `${f.code}: ${f.message}`;
}
