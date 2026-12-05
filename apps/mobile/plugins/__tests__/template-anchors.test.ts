// Every text edit LODNARB's config plugins make to generated Android files, run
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

const {
  injectReleaseSigning,
  RELEASE_SIGNING_LINE,
  RELEASE_SIGNING_CONFIG,
  APPLY_START,
  APPLY_END,
  SIGNING_SCRIPT,
} = require("../with-android-signing");
const {
  registerSystemActionsPackage,
  addAppDependency,
  applyAssistInvocationHooks,
  JUNIT_DEPENDENCY,
} = require("../with-system-actions");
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
  (name) =>
    name.endsWith("android/app/build.gradle") ||
    name.endsWith("MainApplication.kt") ||
    name.endsWith("MainActivity.kt"),
);
const appBuildGradle = [...entries].find(([name]) => name.endsWith("app/build.gradle"))?.[1];
const mainApplication = [...entries].find(([name]) => name.endsWith("MainApplication.kt"))?.[1];
const mainActivity = [...entries].find(([name]) => name.endsWith("MainActivity.kt"))?.[1];

describe("the installed Expo SDK's Android template", () => {
  it("contains the three files the plugins edit", () => {
    expect(appBuildGradle).toBeDefined();
    expect(mainApplication).toBeDefined();
    expect(mainActivity).toBeDefined();
  });
});

describe("with-android-signing against the shipped template", () => {
  it("applies the source signing script before android {} and wires the release build type", () => {
    const out = injectReleaseSigning(appBuildGradle!);
    expect(out).toContain(RELEASE_SIGNING_LINE);
    expect(out).toContain(RELEASE_SIGNING_CONFIG);
    const apply = out.indexOf('apply from: new File(rootDir.getAbsoluteFile().getParentFile(), "plugins/lodnarb-signing.gradle")');
    expect(apply).toBeGreaterThan(-1);
    // Before android {}: the script defines what the signingConfigs block reads.
    expect(apply).toBeLessThan(out.search(/^android \{/m));
    expect(out.indexOf(APPLY_START)).toBeLessThan(apply);
    expect(out.indexOf(APPLY_END)).toBeGreaterThan(apply);
    // The debug build type keeps the debug keystore.
    expect(out).toMatch(/debug \{\s*\n\s*signingConfig signingConfigs\.debug/);
  });

  it("never falls back to the debug key silently", () => {
    // The only path to signingConfigs.debug for the release build type is
    // development mode; an incomplete key is null, which the script refuses.
    expect(RELEASE_SIGNING_LINE).toBe(
      "signingConfig lodnarbSigning.useDebugKey ? signingConfigs.debug : " +
        "(lodnarbSigning.useReleaseConfig ? signingConfigs.release : null)",
    );
    // Passwords come straight from the selected mode's Gradle properties.
    expect(RELEASE_SIGNING_CONFIG).toContain("storePassword findProperty(lodnarbSigning.prefix + 'STORE_PASSWORD')");
    expect(RELEASE_SIGNING_CONFIG).toContain("storeType lodnarbSigning.storeType");
  });

  it("refuses a half-applied tree", () => {
    const out = injectReleaseSigning(appBuildGradle!);
    const noApply = out.slice(0, out.indexOf(APPLY_START)) + out.slice(out.indexOf(APPLY_END) + APPLY_END.length);
    expect(() => injectReleaseSigning(noApply)).toThrow(/part of the LODNARB signing wiring/);
  });

  it("refuses a tree carrying the retired single-mode wiring", () => {
    const retired = appBuildGradle!.replace(
      /(\/\/ see[^\n]*\n\s*)signingConfig signingConfigs\.debug/,
      "$1signingConfig findProperty('lodnarbDevSigning') == 'debug' ? signingConfigs.debug : null",
    );
    expect(retired).not.toBe(appBuildGradle);
    expect(() => injectReleaseSigning(retired)).toThrow(/retired single-mode signing wiring/);
  });

  it("is applied before the build-number allocation, whichever plugin runs first", () => {
    // lodnarb-signing.gradle refuses a bad release configuration at configuration
    // time; that only saves the build number if it is evaluated first.
    const apply = 'apply from: new File(rootDir.getAbsoluteFile().getParentFile(), "plugins/lodnarb-signing.gradle")';
    const alloc = "plugins/build-number.js', '--for-invocation'";
    for (const out of [
      injectBuildNumberBlock(injectReleaseSigning(appBuildGradle!)),
      injectReleaseSigning(injectBuildNumberBlock(appBuildGradle!)),
    ]) {
      expect(out.indexOf(apply)).toBeGreaterThan(-1);
      expect(out.indexOf(alloc)).toBeGreaterThan(-1);
      expect(out.indexOf(apply)).toBeLessThan(out.indexOf(alloc));
    }
  });

  it("is idempotent", () => {
    const once = injectReleaseSigning(appBuildGradle!);
    expect(injectReleaseSigning(once)).toBe(once);
  });

  it("refuses a template without the release signing anchor instead of warning", () => {
    const drifted = appBuildGradle!.replace(/\/\/ Caution![^\n]*\n/, "");
    expect(() => injectReleaseSigning(drifted)).toThrow(/no longer matches the Expo template/);
  });

  it("the applied script exists in source, outside the generated tree", () => {
    expect(fs.existsSync(SIGNING_SCRIPT)).toBe(true);
    expect(path.relative(mobileRoot, SIGNING_SCRIPT)).toBe(path.join("plugins", "lodnarb-signing.gradle"));
  });
});


describe("with-system-actions against the shipped template", () => {
  it("imports and registers SystemActionsPackage inside PackageList(...).apply", () => {
    const out = registerSystemActionsPackage(mainApplication!);
    expect(out).toContain("import com.postcog.lodnarb.SystemActionsPackage");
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

describe("assistant invocation hooks against the shipped MainActivity", () => {
  // The overlay's ownership contract (LodnarbAssistInvocations.kt) is inert unless all five
  // lifecycle forwards land in the generated MainActivity. They were written against the
  // SDK 55 template; this pins them to whichever template is installed now.
  const FORWARDS = [
    "LodnarbAssistInvocations.onActivityCreated(this, savedInstanceState)",
    "LodnarbAssistInvocations.onActivityNewIntent(this, intent)",
    "LodnarbAssistInvocations.onActivityUserLeaveHint(this)",
    "LodnarbAssistInvocations.onActivitySaveInstanceState(this, outState)",
    "LodnarbAssistInvocations.onActivityDestroyed(this)",
  ];

  it("injects every lifecycle forward exactly once, with the imports it needs", () => {
    const out: string = applyAssistInvocationHooks(mainActivity!);
    for (const call of FORWARDS) expect(out.split(call).length - 1).toBe(1);
    expect(out).toMatch(/^import android\.content\.Intent\r?$/m);
    expect(out).toMatch(/^import android\.os\.Bundle\r?$/m);
  });

  it("binds the invocation immediately after super.onCreate", () => {
    expect(applyAssistInvocationHooks(mainActivity!)).toMatch(
      /super\.onCreate\((?:null|savedInstanceState)\);?\r?\n\s*LodnarbAssistInvocations\.onActivityCreated\(this, savedInstanceState\)/,
    );
  });

  it("finds none of the hooked methods already overridden by the template", () => {
    for (const method of ["onNewIntent", "onUserLeaveHint", "onSaveInstanceState", "onDestroy"]) {
      expect(mainActivity).not.toMatch(new RegExp(`fun\\s+${method}\\s*\\(`));
    }
  });

  it("is idempotent", () => {
    const once = applyAssistInvocationHooks(mainActivity!);
    expect(applyAssistInvocationHooks(once)).toBe(once);
  });

  it("refuses a MainActivity without the onCreate anchor instead of warning", () => {
    const drifted = mainActivity!.replace(/super\.onCreate\([^)]*\);?/, "");
    expect(() => applyAssistInvocationHooks(drifted)).toThrow(/does not match the expected template/);
  });
});

describe("native JVM unit tests against the shipped template", () => {
  it("declares JUnit in the template's dependencies block, for every profile", () => {
    const dep = `    testImplementation("${JUNIT_DEPENDENCY}")`;
    expect(addAppDependency(appBuildGradle!, dep, "JUnit")).toContain(dep);
  });
});

describe("appended Gradle blocks against the shipped template", () => {
  it("relies on the template defining projectRoot before the appended blocks", () => {
    expect(appBuildGradle).toMatch(/^def projectRoot = /m);
  });

  it("build number: appended after android {} so its versionCode assignment wins", () => {
    const out = injectBuildNumberBlock(appBuildGradle!);
    expect(out.indexOf("android.defaultConfig.versionCode = lodnarbBuildNumber")).toBeGreaterThan(
      out.indexOf("versionCode 1"),
    );
  });

  it("router: appended after the template, leaving its defaultConfig untouched", () => {
    const out = injectGradleBlock(appBuildGradle!, gradleBlock());
    expect(out).toContain("minSdkVersion rootProject.ext.minSdkVersion");
    expect(out.indexOf("lodnarb needle router")).toBeGreaterThan(out.indexOf("dependencies {"));
  });
});
