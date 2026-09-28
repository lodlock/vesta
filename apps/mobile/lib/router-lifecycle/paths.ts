// Where a router model lives on device, derived rather than declared.
//
// The layout is `docs/router-model-contract.md` §6, with one thing the contract
// did not have to say when there was one engine and has to say now that there
// are two: **the engine is a path segment**. Needle's 1.0.0 and FunctionGemma's
// 1.0.0 are different artifacts in different formats that may legitimately carry
// the same model version, and a layout keyed on version alone would have them
// overwrite each other.
//
//   <files>/router/
//   |-- needle/
//   |   |-- models/
//   |   |   `-- 1.0.0/
//   |   |       |-- vesta-router-1.0.0.cact
//   |   |       `-- manifest.json
//   |   `-- downloads/
//   |       `-- 1.0.0.part
//   `-- functiongemma/
//       `-- models/
//           `-- 1.0.0/
//               |-- vesta-router-1.0.0.litertlm
//               `-- manifest.json
//
// NO FILENAME IS HARD-CODED, FOR ANY ENGINE
//
// The artifact's basename comes from the MANIFEST (`artifact.filename`), and
// `routerArtifactFilename()` is what a release author derives that name with. The
// spike read one fixed `needle3.cact`; the whole point of §6 is that production
// does not. Nothing in this file contains `.cact`, `.litertlm`, `needle3` or
// `tiny_garden`, and `__tests__/paths.test.ts` asserts it.
//
// THE STAGING PATH IS OUTSIDE `models/`, ALWAYS
//
// A candidate is written to `downloads/<version>.part` and only moves into
// `models/<version>/` once its digest matches. That is what makes "a bad or
// incomplete download can never destroy the working model" true by construction
// rather than by care: an unverified byte is never written anywhere a working
// model lives.
//
// PURE. No I/O, no expo-file-system, no native module - string arithmetic over a
// root the caller supplies. That is what lets the whole layout be tested off
// device, and it is why the root is a parameter rather than a lookup.

/** Every path an installed or staged model occupies, for one engine. */
export interface RouterModelPaths {
  /** `<root>/router/<engine>` */
  engineRoot: string;
  /** `<root>/router/<engine>/models/<version>` */
  modelDir: string;
  /** The artifact itself, named by the manifest. */
  artifactPath: string;
  /** The manifest, written beside the artifact so the pair travels together. */
  manifestPath: string;
  /** `<root>/router/<engine>/downloads/<version>.part` - staging, never loaded. */
  stagingPath: string;
}

function join(...parts: string[]): string {
  return parts
    .map((part, index) => (index === 0 ? part.replace(/\/+$/, "") : part.replace(/^\/+|\/+$/g, "")))
    .filter((part) => part.length > 0)
    .join("/");
}

/**
 * A path segment that cannot climb out of the root.
 *
 * Both inputs are attacker-adjacent in the sense that matters: `modelVersion`
 * and `engine` are read out of a manifest, and a manifest can arrive over the
 * network. A version of `../../../databases` would otherwise name a directory
 * this module is happy to delete during a failed install.
 *
 * `parseModelVersion` already refuses anything but `MAJOR.MINOR.PATCH[-rc.N]`, so
 * by the time a validated manifest gets here the version is safe. This runs
 * anyway, because the guarantee should not depend on which caller arrived first.
 */
function segment(value: string, what: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes("..")) {
    throw new Error(`unsafe ${what} path segment: ${JSON.stringify(value)}`);
  }
  return value;
}

/** The whole layout for one version of one engine's model. */
export function routerModelPaths(
  filesRoot: string,
  engine: string,
  modelVersion: string,
  artifactFilename: string,
): RouterModelPaths {
  const engineRoot = join(filesRoot, "router", segment(engine, "engine"));
  const modelDir = join(engineRoot, "models", segment(modelVersion, "model version"));
  return {
    engineRoot,
    modelDir,
    artifactPath: join(modelDir, segment(artifactFilename, "artifact filename")),
    manifestPath: join(modelDir, "manifest.json"),
    stagingPath: join(engineRoot, "downloads", `${segment(modelVersion, "model version")}.part`),
  };
}

/** `<root>/router/<engine>/models` - the directory a listing would walk. */
export function routerModelsDir(filesRoot: string, engine: string): string {
  return join(filesRoot, "router", segment(engine, "engine"), "models");
}

/** `<root>/router/<engine>/downloads` - created before staging, emptied after. */
export function routerDownloadsDir(filesRoot: string, engine: string): string {
  return join(filesRoot, "router", segment(engine, "engine"), "downloads");
}
