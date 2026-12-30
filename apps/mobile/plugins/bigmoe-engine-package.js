// The Bestagon engine as a folder: what belongs into it, and whether every file is the pinned one. Used by the
// plugin (with-bigmoe-engine.js), the public gate and scripts/fetch-engine.js. Needs no npm package: the job
// that gets the engine on GitHub has none.

/* eslint-disable @typescript-eslint/no-require-imports */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PACKAGE_DIR = "native/bigmoe-package";
/**
 * The host and the NPU library were built together and only work together: ggml changes how the
 * two talk without a version check that would notice. So the pair is pinned, never one of them.
 */
const LIBRARIES = Object.freeze({ ...require("./bigmoe-engine-hashes.json") });
/** Every file of the package's licenses/ folder with its SHA-256. Another file there stops the build. */
const LICENSE_HASHES = Object.freeze({ ...require("./bigmoe-engine-licenses.json") });
const LICENSES = Object.freeze(Object.keys(LICENSE_HASHES));
/** The file in the app: always .txt. */
const licenseAsset = (name) => (name.endsWith(".txt") ? name : `${name}.txt`);

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Everything the build needs from the package folder, or an error that says what is wrong. */
function checkPackage(packageDir, libraries = LIBRARIES, licenses = LICENSE_HASHES) {
  for (const [name, expected] of Object.entries(libraries)) {
    const file = path.join(packageDir, name);
    if (!fs.existsSync(file)) {
      throw new Error(`[with-bigmoe-engine] ${name} is missing. Copy the engine package into apps/mobile/${PACKAGE_DIR}/.`);
    }
    const actual = sha256(file);
    if (actual !== expected) {
      throw new Error(
        `[with-bigmoe-engine] ${name} is not the pinned file (SHA-256 ${actual}, expected ${expected}). ` +
          "The two libraries belong together: replace both and both hashes, never one.",
      );
    }
  }
  for (const [name, expected] of Object.entries(licenses)) {
    if (!fs.existsSync(path.join(packageDir, "licenses", name))) {
      throw new Error(`[with-bigmoe-engine] the licence text licenses/${name} is missing from ${PACKAGE_DIR}/.`);
    }
    if (sha256(path.join(packageDir, "licenses", name)) !== expected) {
      throw new Error(`[with-bigmoe-engine] licenses/${name} is not the pinned text (bigmoe-engine-licenses.json).`);
    }
  }
  const root = path.join(packageDir, "licenses");
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const name = path.relative(root, path.join(entry.parentPath, entry.name)).replace(/\\/g, "/");
    if (entry.isFile() && !Object.hasOwn(licenses, name)) {
      throw new Error(`[with-bigmoe-engine] licenses/${name} is new. Add it to bigmoe-engine-licenses.json, so that the app shows it.`);
    }
  }
}

module.exports = { PACKAGE_DIR, LIBRARIES, LICENSE_HASHES, LICENSES, licenseAsset, checkPackage };
