// Classifies the router module's raw filesystem evidence for the two DEVELOPMENT
// artifact locations (docs/router-device-testing.md §3) into one answer per engine.
//
// Why this exists (docs/BUGS.md #99): a directory created with `adb shell mkdir`
// inside the app's external files directory is owned by `shell`, mode 2770, group
// ext_data_rw. The app's uid can see the entry but can neither list nor traverse it,
// so `File.exists()` on the artifact inside it is false. That used to be reported as
// "missing" while a correct, hash-verified file was sitting right there. "Missing"
// and "inaccessible" have different fixes, so they are different answers here.
//
// Pure. Kotlin (LodnarbRouterModule.developmentArtifactEvidence) records facts;
// this decides. Unknown or absent evidence is "unknown", never "missing".

const ENOENT = 2;
const EACCES = 13;

/** One path as `Os.stat` / `Os.access` saw it. */
export interface PathEvidence {
  path: string;
  /** 0 when stat succeeded; otherwise the errno (2 = ENOENT, 13 = EACCES). */
  statErrno: number;
  ownerUid?: number;
  /** Permission bits (st_mode & 07777). */
  mode?: number;
  isDirectory?: boolean;
  sizeBytes?: number | null;
  readable?: boolean;
  searchable?: boolean;
}

export interface DevelopmentArtifactEvidence {
  appUid: number;
  createdNow: string[];
  externalFilesDir: PathEvidence | null;
  needle?: { directory: PathEvidence; file: PathEvidence };
  /** `candidates` is null when the directory could not be listed. */
  functiongemma?: { directory: PathEvidence; candidates: PathEvidence[] | null };
}

export type ArtifactAccessState =
  | "present"
  | "missing"
  | "inaccessible"
  | "ambiguous"
  | "unknown";

export interface ArtifactAccess {
  state: ArtifactAccessState;
  /** The artifact's path when exactly one was found. */
  path: string | null;
  sizeBytes: number | null;
  /** One sentence for the developer screen. */
  detail: string;
}

function octal(mode: number | undefined): string {
  return mode === undefined ? "?" : mode.toString(8).padStart(4, "0");
}

/** Null when the directory is usable (or absent); otherwise why it is not. */
function directoryProblem(dir: PathEvidence, appUid: number): ArtifactAccess | null {
  if (dir.statErrno === ENOENT) return null;
  if (dir.statErrno !== 0) {
    return {
      state: "inaccessible",
      path: null,
      sizeBytes: null,
      detail: `${dir.path} cannot be inspected (errno ${dir.statErrno})`,
    };
  }
  if (dir.isDirectory === false) {
    return {
      state: "inaccessible",
      path: null,
      sizeBytes: null,
      detail: `${dir.path} is a file, not a directory`,
    };
  }
  if (dir.readable === true && dir.searchable === true) return null;
  const owner =
    dir.ownerUid === undefined
      ? "an unknown owner"
      : dir.ownerUid === appUid
        ? `this app (uid ${appUid})`
        : `uid ${dir.ownerUid}, not this app (uid ${appUid})`;
  return {
    state: "inaccessible",
    path: null,
    sizeBytes: null,
    detail:
      `${dir.path} exists but this app cannot open it: owned by ${owner}, mode ${octal(dir.mode)}. ` +
      "It was probably created by `adb shell mkdir`; see docs/router-device-testing.md §3.",
  };
}

export function classifyNeedle(evidence: DevelopmentArtifactEvidence | null | undefined): ArtifactAccess {
  const needle = evidence?.needle;
  if (!evidence || !needle) {
    return { state: "unknown", path: null, sizeBytes: null, detail: "no evidence reported" };
  }
  const blocked = directoryProblem(needle.directory, evidence.appUid);
  if (blocked) return blocked;
  const file = needle.file;
  if (file.statErrno === ENOENT) {
    return { state: "missing", path: null, sizeBytes: null, detail: `no file at ${file.path}` };
  }
  if (file.statErrno === EACCES || file.statErrno !== 0) {
    return {
      state: "inaccessible",
      path: null,
      sizeBytes: null,
      detail: `${file.path} cannot be inspected (errno ${file.statErrno})`,
    };
  }
  if (file.isDirectory === true) {
    return { state: "inaccessible", path: null, sizeBytes: null, detail: `${file.path} is a directory` };
  }
  if (file.readable !== true) {
    return {
      state: "inaccessible",
      path: null,
      sizeBytes: null,
      detail: `${file.path} exists but is not readable by this app (owner uid ${file.ownerUid ?? "?"}, mode ${octal(file.mode)})`,
    };
  }
  return { state: "present", path: file.path, sizeBytes: file.sizeBytes ?? null, detail: "readable" };
}

export function classifyFunctionGemma(
  evidence: DevelopmentArtifactEvidence | null | undefined,
): ArtifactAccess {
  const gemma = evidence?.functiongemma;
  if (!evidence || !gemma) {
    return { state: "unknown", path: null, sizeBytes: null, detail: "no evidence reported" };
  }
  const blocked = directoryProblem(gemma.directory, evidence.appUid);
  if (blocked) return blocked;
  if (gemma.directory.statErrno === ENOENT) {
    return { state: "missing", path: null, sizeBytes: null, detail: `no directory ${gemma.directory.path}` };
  }
  if (gemma.candidates === null) {
    return {
      state: "inaccessible",
      path: null,
      sizeBytes: null,
      detail: `${gemma.directory.path} could not be listed`,
    };
  }
  const files = gemma.candidates.filter((c) => c.statErrno === 0 && c.isDirectory !== true);
  if (files.length === 0) {
    return {
      state: "missing",
      path: null,
      sizeBytes: null,
      detail: `no .litertlm artifact in ${gemma.directory.path}`,
    };
  }
  if (files.length > 1) {
    // Refused, not resolved, matching LodnarbRouterModule.developmentArtifact().
    return {
      state: "ambiguous",
      path: null,
      sizeBytes: null,
      detail: `${files.length} .litertlm artifacts; pass an absolute path to choose one`,
    };
  }
  const only = files[0]!;
  if (only.readable !== true) {
    return {
      state: "inaccessible",
      path: null,
      sizeBytes: null,
      detail: `${only.path} exists but is not readable by this app (owner uid ${only.ownerUid ?? "?"}, mode ${octal(only.mode)})`,
    };
  }
  return { state: "present", path: only.path, sizeBytes: only.sizeBytes ?? null, detail: "readable" };
}
