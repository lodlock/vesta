// This build's own app version, read from the one file that declares it.
//
// WHY A MODULE FOR ONE STRING
//
// Because the string had started to appear in more than one place, and the two
// places were allowed to disagree. `app.json`'s `expo.version` is the BASE
// version (MAJOR.MINOR.PATCH, strict SemVer): the base of the manifest
// versionName Gradle composes (MAJOR.MINOR.PATCH.BUILD, lib/build/version-name.ts)
// and the value `lib/build/provenance.ts` reads back off the embedded config —
// so it is the base of the version the Diagnostics Build card and Settings show,
// and the version a router manifest's
// `minVestaVersion` is screened against (`lib/router-model/compat.ts` via
// `RouterHost.vestaVersion`). Meanwhile `lib/mcp/mcp-server.ts` announced
// `serverInfo.version` as a hand-typed literal, which had already fallen a
// release behind and which no test could have caught, because nothing compared
// it with anything.
//
// A second copy of a version is the same failure as a second manifest-version
// list: it does not fail, it diverges, and the wrong answer is the one a client
// on the other end of a protocol reads.
//
// WHY IT IMPORTS app.json RATHER THAN RESTATING IT
//
// A constant here plus a test asserting it equals `app.json` would still be two
// values with a rule between them. Importing the JSON makes it one value:
// `resolveJsonModule` is on (expo's tsconfig base), Metro bundles JSON, and Jest
// resolves it the same way, so device, typecheck and test all read the same
// bytes off disk.
//
// THIS IS NOT A REPLACEMENT FOR PROVENANCE
//
// `getBuildProvenance().versionName` stays the right answer for anything
// DESCRIBING THE INSTALLED APK, because it reads the config asset that was
// embedded in that APK rather than the source tree this bundle was built from.
// Use this module only where a pure module needs the version and cannot reach
// expo-constants — which is exactly the MCP server's case. The two agree by
// construction for any build produced from this tree, and
// `__tests__/app-version.test.ts` asserts that they read the same field.

import appJson from "../../app.json";

/**
 * `expo.version` from `apps/mobile/app.json`: the three-component BASE version,
 * which is what SemVer consumers (router compatibility, MCP `serverInfo`) need.
 * Not the four-component display version; that needs the build number, which
 * only the installed APK's provenance knows.
 *
 * Moved by hand, at checkpoints only — unlike versionCode, which
 * `plugins/build-number.js` advances on every artifact-producing build. See
 * `lib/build/provenance.ts` for the division.
 */
export const LODNARB_APP_VERSION: string = appJson.expo.version;
