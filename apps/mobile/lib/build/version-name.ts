// The app's copy of the four-component version rules (MAJOR.MINOR.PATCH.BUILD).
//
// The reasoning, and the build-side copy, live in plugins/version-name.js;
// plugins/__tests__/version-name.test.ts holds both copies to one table. In
// short: the base is app.json `expo.version` (strict SemVer, moved by hand),
// BUILD is the allocator's number (= Android versionCode), and the full string
// is composed from those two embedded facts, never stored or typed.

/** Strict SemVer core: three numeric identifiers, no leading zeros. */
export const BASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function isBaseVersion(value: unknown): value is string {
  return typeof value === "string" && BASE_VERSION_PATTERN.test(value);
}

export function isBuildNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * The full version, or null when either half is missing or malformed. Null is
 * "not recorded"; this never invents a build number or pads a version.
 */
export function composeVersionName(base: unknown, build: unknown): string | null {
  return isBaseVersion(base) && isBuildNumber(build) ? `${base}.${build}` : null;
}

/**
 * The version as a screen shows it: the full four-component version when the
 * build recorded both halves, otherwise what it did record, saying what is
 * missing. Settings and Diagnostics both use this.
 */
export function displayVersion(base: string | null, build: number | null): string {
  const full = composeVersionName(base, build);
  if (full) return full;
  if (base && build === null) return `${base} (build not recorded)`;
  if (base) return base;
  return build !== null ? `version not recorded (build ${build})` : "not recorded";
}
