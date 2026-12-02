// Every text edit Vesta's config plugins make to generated Android files, run
// against the template the INSTALLED Expo SDK actually ships
// (node_modules/expo/template.tgz, the same archive `expo prebuild` expands).
//
// Why this exists: the plugins used to warn and carry on when an anchor was
// missing. Across an SDK upgrade that meant a prebuild could "succeed" with
// SystemActionsPackage unregistered or release signing unwired, and the first
// symptom was on a device. The plugins now throw on drift; this test makes the
// drift visible at `jest` time, on the next SDK bump, before any prebuild.

/* eslint-disable @typescript-eslint/no-require-imports */

import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";

const { injectReleaseSigning, RELEASE_SIGNING_LINE } = require("../with-android-signing");
const { registerSystemActionsPackage, addAppDependency } = require("../with-system-actions");
const { injectBuildNumberBlock } = require("../with-build-number");
const { injectGradleBlock, gradleBlock } = require("../with-needle-router");

/** Reads named entries out of a .tgz (ustar) without a dependency. */
function readTgz(file: string, wanted: (name: string) => boolean): Map<string, string> {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  const out = new Map<string, string>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start: number, len: number) =>
      header.subarray(start, start + len).toString("utf8").replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    const name = (prefix ? `${prefix}/` : "") + field(0, 100);
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const body = offset + 512;
    if (wanted(name)) out.set(name, tar.subarray(body, body + size).toString("utf8"));
    offset = body + Math.ceil(size / 512) * 512;
  }
  return out;
}

const mobileRoot = path.resolve(__dirname, "..", "..");
const templatePath = require.resolve("expo/template.tgz", { paths: [mobileRoot] });
const entries = readTgz(
  templatePath,
  (name) => name.endsWith("android/app/build.gradle") || name.endsWith("MainApplication.kt"),
);
const appBuildGradle = [...entries].find(([name]) => name.endsWith("app/build.gradle"))?.[1];
const mainApplication = [...entries].find(([name]) => name.endsWith("MainApplication.kt"))?.[1];

describe("the installed Expo SDK's Android template", () => {
  it("contains the two files the plugins edit", () => {
    expect(appBuildGradle).toBeDefined();
    expect(mainApplication).toBeDefined();
  });
});

describe("with-android-signing against the shipped template", () => {
  it("wires the release build type to the guarded upload keystore", () => {
    const out = injectReleaseSigning(appBuildGradle!);
    expect(out).toContain(RELEASE_SIGNING_LINE);
    expect(out).toContain("if (project.hasProperty('VESTA_UPLOAD_STORE_FILE'))");
    // The debug build type keeps the debug keystore.
    expect(out).toMatch(/debug \{\s*\n\s*signingConfig signingConfigs\.debug/);
  });

  it("is idempotent", () => {
    const once = injectReleaseSigning(appBuildGradle!);
    expect(injectReleaseSigning(once)).toBe(once);
  });

  it("refuses a template without the release signing anchor instead of warning", () => {
    const drifted = appBuildGradle!.replace(/\/\/ Caution![^\n]*\n/, "");
    expect(() => injectReleaseSigning(drifted)).toThrow(/no longer matches the Expo template/);
  });
});

describe("with-system-actions against the shipped template", () => {
  it("imports and registers SystemActionsPackage inside PackageList(...).apply", () => {
    const out = registerSystemActionsPackage(mainApplication!);
    expect(out).toContain("import com.cosmico.vesta.SystemActionsPackage");
    expect(out).toMatch(/PackageList\(this\)\.packages\.apply\s*\{\s*\n\s*add\(SystemActionsPackage\(\)\)/);
  });

  it("is idempotent", () => {
    const once = registerSystemActionsPackage(mainApplication!);
    expect(registerSystemActionsPackage(once)).toBe(once);
  });

  it("refuses a MainApplication with no package list instead of warning", () => {
    const drifted = mainApplication!.replace(/PackageList\(this\)\.packages\.apply/, "listOf<Any>().apply");
    expect(() => registerSystemActionsPackage(drifted)).toThrow(/cannot be registered/);
  });

  it("declares app dependencies in the template's dependencies block", () => {
    const out = addAppDependency(appBuildGradle!, '    implementation("org.nanohttpd:nanohttpd:2.3.1")', "NanoHTTPD");
    expect(out).toMatch(/dependencies \{\n    implementation\("org\.nanohttpd:nanohttpd:2\.3\.1"\)/);
  });

  it("refuses a build.gradle with no dependencies block", () => {
    expect(() => addAppDependency("android {}\n", "x", "NanoHTTPD")).toThrow(/no `dependencies \{` block/);
  });
});

describe("appended Gradle blocks against the shipped template", () => {
  it("relies on the template defining projectRoot before the appended blocks", () => {
    expect(appBuildGradle).toMatch(/^def projectRoot = /m);
  });

  it("build number: appended after android {} so its versionCode assignment wins", () => {
    const out = injectBuildNumberBlock(appBuildGradle!);
    expect(out.indexOf("android.defaultConfig.versionCode = vestaBuildNumber")).toBeGreaterThan(
      out.indexOf("versionCode 1"),
    );
  });

  it("router: appended after the template, leaving its defaultConfig untouched", () => {
    const out = injectGradleBlock(appBuildGradle!, gradleBlock());
    expect(out).toContain("minSdkVersion rootProject.ext.minSdkVersion");
    expect(out.indexOf("vesta needle router")).toBeGreaterThan(out.indexOf("dependencies {"));
  });
});
