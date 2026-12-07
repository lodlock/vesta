// The four-component application version: MAJOR.MINOR.PATCH.BUILD.
//
// TWO FACTS, ONE STRING
//
//   MAJOR.MINOR.PATCH  the BASE version: app.json `expo.version`, moved by hand
//                      at checkpoints, strict SemVer (no leading zeros, no
//                      pre-release or build suffix). Everything that needs
//                      SemVer keeps using exactly this: the router
//                      compatibility screen (`vestaVersion`), MCP `serverInfo`,
//                      the embedded Expo config's `version`.
//   BUILD              the build number the shared allocator issued for this
//                      invocation (plugins/build-number.js), which is also the
//                      Android versionCode. Never typed, never allocated twice.
//
// The full string is what the Android manifest's versionName carries (and so
// Android App Info, `output-metadata.json`), what Settings and Diagnostics
// show, and what the release script reports. It is COMPOSED, never stored:
// the Gradle block in plugins/with-build-number.js joins the prebuild-written
// base with the number it just allocated, and the app joins the embedded
// config's base with the embedded versionCode — the same two values, so the
// same string. lib/build/version-name.ts is the app's copy of these rules;
// plugins/__tests__/version-name.test.ts holds the two to one table.

/** Strict SemVer core: three numeric identifiers, no leading zeros. */
const BASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** The same rule as a Groovy `==~` operand (whole-string match, no anchors). */
const BASE_VERSION_GROOVY = "(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)";

/** @param {unknown} value */
function isBaseVersion(value) {
  return typeof value === "string" && BASE_VERSION_PATTERN.test(value);
}

/** @param {unknown} value */
function isBuildNumber(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) > 0;
}

/**
 * MAJOR.MINOR.PATCH + "." + BUILD. Throws on anything else rather than
 * producing a version that only looks right.
 *
 * @param {string} base
 * @param {number} build
 * @returns {string}
 */
function composeVersionName(base, build) {
  if (!isBaseVersion(base)) {
    throw new Error(`The base version must be MAJOR.MINOR.PATCH (strict SemVer), got '${base}'.`);
  }
  if (!isBuildNumber(build)) {
    throw new Error(`The build number must be a positive integer, got '${build}'.`);
  }
  return `${base}.${build}`;
}

module.exports = {
  BASE_VERSION_PATTERN,
  BASE_VERSION_GROOVY,
  isBaseVersion,
  isBuildNumber,
  composeVersionName,
};
