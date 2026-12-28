// Generated-feature provenance: which native features an Android tree was
// GENERATED with, and why nothing downstream may ask the shell instead.
//
// The failure behind this file: release APKs from one commit, some with the
// Qualcomm bridge and some without, indistinguishable on the Diagnostics Build
// card. The flags are prebuild inputs; setting them before `gradlew
// assembleRelease` over a stale tree changed nothing, and nothing recorded what
// the tree had actually been generated with.
//
// Every test here runs against temporary fixture trees. None reads or writes
// the real apps/mobile/android/, runs prebuild, runs Gradle or touches the
// build counter.

/* eslint-disable @typescript-eslint/no-require-imports */

import fs from "fs";
import os from "os";
import path from "path";

interface GradleProperty {
  type: string;
  key?: string;
  value?: string;
}
type PropsMod = (cfg: { modResults: GradleProperty[] }) => { modResults: GradleProperty[] };
type DangerousMod = (cfg: {
  modRequest: { projectRoot: string; platformProjectRoot: string };
}) => unknown;

const propsMods: PropsMod[] = [];
const dangerousMods: DangerousMod[] = [];

jest.mock("expo/config-plugins", () => ({
  withMainActivity: (config: unknown) => config,
  withMainApplication: (config: unknown) => config,
  withAndroidManifest: (config: unknown) => config,
  withAppBuildGradle: (config: unknown) => config,
  withGradleProperties: (config: unknown, mod: PropsMod) => {
    propsMods.push(mod);
    return config;
  },
  withDangerousMod: (config: unknown, [, mod]: [string, DangerousMod]) => {
    dangerousMods.push(mod);
    return config;
  },
}));

const features = require("../build-features");

const MOBILE_ROOT = path.resolve(__dirname, "..", "..");
const ENV_KEYS = ["LODNARB_ENABLE_NPU", "LODNARB_ENABLE_ROUTER", "LODNARB_SCHEDULING_ONLY"];
const SAVED_ENV: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k];

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
});

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setEnv(values: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(values)) if (v !== undefined) process.env[k] = v;
}

/** Registers a plugin with the given env and returns the stamps its props mods write. */
function stampsWrittenBy(pluginFile: string, env: Record<string, string | undefined>) {
  propsMods.length = 0;
  dangerousMods.length = 0;
  setEnv(env);
  jest.isolateModules(() => {
    require(pluginFile)({});
  });
  // The env is CLEARED before the mods run: a plugin that re-read it inside a
  // mod (a second interpretation) would now stamp false. The stamp must come
  // from the value read once at registration.
  setEnv({});
  let props: GradleProperty[] = [
    { type: "property", key: "reactNativeArchitectures", value: "armeabi-v7a,arm64-v8a,x86,x86_64" },
    { type: "property", key: "expo.useLegacyPackaging", value: "false" },
  ];
  for (const mod of propsMods) props = mod({ modResults: props }).modResults;
  const get = (key: string) => props.find((p) => p.key === key)?.value;
  return {
    npu: get("lodnarb.features.npu"),
    router: get("lodnarb.features.router"),
    schedulingOnly: get("lodnarb.features.schedulingOnly"),
    props,
  };
}

/** A fake generated tree. `stamps` maps feature id → raw value, or omits it. */
function fakeTree(opts: {
  stamps?: Record<string, string>;
  npuFiles?: boolean;
  routerFiles?: boolean;
  schedulingOnlyManifest?: boolean;
  noGradleProperties?: boolean;
}): string {
  const root = tempDir("lodnarb-features-tree-");
  const android = path.join(root, "android");
  const java = path.join(android, "app/src/main/java/com/postcog/lodnarb");
  fs.mkdirSync(java, { recursive: true });
  if (!opts.noGradleProperties) {
    const lines = ["# generated", "android.useAndroidX=true"];
    for (const [id, value] of Object.entries(opts.stamps ?? {})) {
      lines.push(`lodnarb.features.${id}=${value}`);
    }
    fs.writeFileSync(path.join(android, "gradle.properties"), lines.join("\n") + "\n");
  }
  let gradle = "dependencies {\n}\n";
  if (opts.npuFiles) {
    fs.writeFileSync(path.join(java, "LodnarbNpuModule.kt"), "// bridge");
    gradle = 'dependencies {\n    implementation("com.qualcomm.qti:geniex-android:0.6.1")\n}\n';
  }
  if (opts.routerFiles) {
    fs.writeFileSync(path.join(java, "LodnarbRouterService.kt"), "// router");
    gradle += "// >>> lodnarb needle router (plugins/with-needle-router.js) >>>\n// <<< lodnarb needle router <<<\n";
  }
  fs.writeFileSync(path.join(android, "app/build.gradle"), gradle);
  const manifest = opts.schedulingOnlyManifest
    ? '<manifest><uses-permission android:name="android.permission.READ_CONTACTS" tools:node="remove"/></manifest>'
    : '<manifest><uses-permission android:name="android.permission.READ_CONTACTS"/></manifest>';
  fs.writeFileSync(path.join(android, "app/src/main/AndroidManifest.xml"), manifest);
  return root;
}

const FULL_TREE = () =>
  fakeTree({
    stamps: { npu: "true", router: "true", schedulingOnly: "false" },
    npuFiles: true,
    routerFiles: true,
  });

// ---------------------------------------------------------------------------

describe("A/B. the NPU plugin stamps what it applied", () => {
  it("A: LODNARB_ENABLE_NPU=1 stamps npu=true", () => {
    expect(stampsWrittenBy("../with-system-actions", { LODNARB_ENABLE_NPU: "1" }).npu).toBe("true");
  });

  it("B: no flag stamps an explicit npu=false, not nothing", () => {
    expect(stampsWrittenBy("../with-system-actions", {}).npu).toBe("false");
  });

  it("stamps from the SAME value that set the NPU gradle properties", () => {
    const on = stampsWrittenBy("../with-system-actions", { LODNARB_ENABLE_NPU: "true" });
    expect(on.npu).toBe("true");
    expect(on.props.find((p) => p.key === "reactNativeArchitectures")?.value).toBe("arm64-v8a");
    const off = stampsWrittenBy("../with-system-actions", { LODNARB_ENABLE_NPU: "0" });
    expect(off.npu).toBe("false");
    expect(off.props.find((p) => p.key === "android.minSdkVersion")).toBeUndefined();
  });

  // docs/BUGS.md #25, which would otherwise leave a tree contradicting its
  // own npu=false stamp.
  it("removes the copied bridge from a tree prebuilt with NPU when the flag is off", () => {
    const android = path.join(tempDir("lodnarb-npu-dangerous-"), "android");
    const run = (env: Record<string, string | undefined>) => {
      dangerousMods.length = 0;
      setEnv(env);
      jest.isolateModules(() => require("../with-system-actions")({}));
      for (const mod of dangerousMods) {
        mod({ modRequest: { projectRoot: MOBILE_ROOT, platformProjectRoot: android } });
      }
    };
    const bridge = path.join(android, "app/src/main/java/com/postcog/lodnarb/LodnarbNpuModule.kt");
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      run({ LODNARB_ENABLE_NPU: "1" });
      expect(fs.existsSync(bridge)).toBe(true);
      run({});
      expect(fs.existsSync(bridge)).toBe(false);
      // The unconditional sources are untouched by the removal.
      expect(
        fs.existsSync(path.join(android, "app/src/main/java/com/postcog/lodnarb/SystemActionsPackage.kt")),
      ).toBe(true);
    } finally {
      log.mockRestore();
    }
  });
});

describe("C. the router plugin stamps what it applied", () => {
  it("LODNARB_ENABLE_ROUTER=1 stamps router=true", () => {
    expect(stampsWrittenBy("../with-needle-router", { LODNARB_ENABLE_ROUTER: "1" }).router).toBe("true");
  });
  it("no flag stamps router=false", () => {
    expect(stampsWrittenBy("../with-needle-router", {}).router).toBe("false");
  });
});

describe("D. the permission profile stamps scheduling-only", () => {
  it("LODNARB_SCHEDULING_ONLY=1 stamps schedulingOnly=true", () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(
        stampsWrittenBy("../with-permission-profile", { LODNARB_SCHEDULING_ONLY: "1" }).schedulingOnly,
      ).toBe("true");
    } finally {
      log.mockRestore();
    }
  });
  it("no flag stamps schedulingOnly=false", () => {
    expect(stampsWrittenBy("../with-permission-profile", {}).schedulingOnly).toBe("false");
  });
});

describe("stamp writing", () => {
  it("rewrites an existing stamp in place rather than appending a second", () => {
    const props: GradleProperty[] = [{ type: "property", key: "lodnarb.features.npu", value: "true" }];
    features.setFeatureStamp(props, "npu", false);
    expect(props).toEqual([{ type: "property", key: "lodnarb.features.npu", value: "false" }]);
  });

  it("refuses an unknown feature rather than writing a key nothing reads", () => {
    expect(() => features.setFeatureStamp([], "vision", true)).toThrow("Unknown LODNARB build feature");
  });

  it("is the only LODNARB_* reader among the plugins", () => {
    const dir = path.join(MOBILE_ROOT, "plugins");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
      if (file === "build-features.js") continue;
      const code = fs.readFileSync(path.join(dir, file), "utf8");
      expect({ file, reads: /process\.env\.LODNARB_/.test(code) }).toEqual({ file, reads: false });
    }
  });
});

describe("E. stamp reading is three-valued", () => {
  it("reads true/false as on/off", () => {
    const root = fakeTree({ stamps: { npu: "true", router: "false", schedulingOnly: "false" } });
    expect(features.readFeatureStamps(path.join(root, "android"))).toEqual({
      treeFound: true,
      npu: "on",
      router: "off",
      schedulingOnly: "off",
      publicBuild: "not-recorded",
    });
  });

  it("reads a legacy tree with no stamps as not-recorded, never off", () => {
    const stamps = features.readFeatureStamps(path.join(fakeTree({}), "android"));
    expect(stamps).toEqual({
      treeFound: true,
      npu: "not-recorded",
      router: "not-recorded",
      schedulingOnly: "not-recorded",
      publicBuild: "not-recorded",
    });
  });

  it("reads a value that is not exactly true/false as not-recorded", () => {
    const root = fakeTree({ stamps: { npu: "1", router: "yes", schedulingOnly: "" } });
    const stamps = features.readFeatureStamps(path.join(root, "android"));
    expect([stamps.npu, stamps.router, stamps.schedulingOnly]).toEqual([
      "not-recorded",
      "not-recorded",
      "not-recorded",
    ]);
  });

  it("reports a missing tree separately from a legacy one", () => {
    const stamps = features.readFeatureStamps(path.join(fakeTree({ noGradleProperties: true }), "android"));
    expect(stamps.treeFound).toBe(false);
    expect(stamps.npu).toBe("not-recorded");
  });

  it("tolerates CRLF and whitespace the way java.util.Properties does", () => {
    const props = features.parseGradleProperties("# c\r\n lodnarb.features.npu = true \r\n!x\r\n");
    expect(props.get("lodnarb.features.npu")).toBe("true");
  });
});

describe("F/G. provenance reads the generated tree, never the shell", () => {
  function provenanceFor(projectRoot: string) {
    let out: { extra: { buildProvenance: { features: Record<string, unknown> } } } | null = null;
    jest.isolateModules(() => {
      const plugin = require("../with-build-provenance");
      plugin.resetMemoForTests();
      out = plugin({ _internal: { projectRoot } });
    });
    return out!.extra.buildProvenance.features;
  }

  it("F: shell says LODNARB_ENABLE_NPU=1, tree stamp says false → provenance says off", () => {
    const root = fakeTree({ stamps: { npu: "false", router: "false", schedulingOnly: "false" } });
    setEnv({ LODNARB_ENABLE_NPU: "1", LODNARB_ENABLE_ROUTER: "1" });
    expect(provenanceFor(root)).toMatchObject({ npu: "off", router: "off", treeFound: true });
  });

  it("G: shell has no flag, tree stamp says true → provenance says on", () => {
    const root = fakeTree({ stamps: { npu: "true", router: "true", schedulingOnly: "false" } });
    setEnv({});
    expect(provenanceFor(root)).toMatchObject({ npu: "on", router: "on", schedulingOnly: "off" });
  });

  it("a stale legacy tree under a fully-flagged shell is not-recorded, not on", () => {
    const root = fakeTree({ npuFiles: true });
    setEnv({ LODNARB_ENABLE_NPU: "1", LODNARB_ENABLE_ROUTER: "1" });
    expect(provenanceFor(root)).toMatchObject({
      npu: "not-recorded",
      router: "not-recorded",
      schedulingOnly: "not-recorded",
    });
  });

  it("the provenance plugin never reads process.env at all", () => {
    const code = fs
      .readFileSync(path.join(MOBILE_ROOT, "plugins/with-build-provenance.js"), "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(code).not.toMatch(/process\.env/);
  });

  it("serializes features as strings, so `expo config --json` keeps not-recorded", () => {
    const value = features.provenanceFeatures({
      treeFound: true,
      npu: "on",
      router: "not-recorded",
      schedulingOnly: "off",
    });
    expect(JSON.parse(JSON.stringify(value))).toEqual({
      source: "android/gradle.properties",
      treeFound: true,
      npu: "on",
      router: "not-recorded",
      schedulingOnly: "off",
    });
  });
});

describe("profiles", () => {
  it("defines full as NPU on, Router on, Scheduling-only off", () => {
    expect(features.PROFILES.full).toEqual({ npu: true, router: true, schedulingOnly: false, publicBuild: false });
  });

  it("defines public as no NPU, and it is the only profile that is public", () => {
    expect(features.PROFILES.public).toEqual({ npu: false, router: true, schedulingOnly: false, publicBuild: true });
    const others = Object.keys(features.PROFILES).filter((n) => features.PROFILES[n].publicBuild);
    expect(others).toEqual(["public"]);
  });

  it("accepts a missing public stamp only where the profile wants it off", () => {
    const old = { treeFound: true, npu: "off", router: "on", schedulingOnly: "off", publicBuild: "not-recorded" };
    expect(features.compareToProfile({ ...old, npu: "on" }, "full")).toEqual([]);
    expect(features.compareToProfile(old, "public").join()).toContain("Expected Public=on");
    expect(features.compareToProfile({ ...old, npu: "on", publicBuild: "on" }, "full").join()).toContain("Expected Public=off");
  });

  it("builds an environment that sets or CLEARS every flag", () => {
    expect(features.profileEnv("full")).toEqual({
      LODNARB_ENABLE_NPU: "1",
      LODNARB_ENABLE_ROUTER: "1",
      LODNARB_SCHEDULING_ONLY: null,
      LODNARB_PUBLIC_BUILD: null,
    });
    expect(features.profileEnv("default")).toEqual({
      LODNARB_ENABLE_NPU: null,
      LODNARB_ENABLE_ROUTER: null,
      LODNARB_SCHEDULING_ONLY: null,
      LODNARB_PUBLIC_BUILD: null,
    });
  });

  it("round-trips: a profile's env, read by the plugins' own parser, is the profile", () => {
    for (const name of Object.keys(features.PROFILES)) {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(features.profileEnv(name))) if (v !== null) env[k] = v as string;
      for (const f of features.FEATURES) {
        expect(features.flagEnabled(env, f.id)).toBe(features.PROFILES[name][f.id]);
      }
    }
  });

  it("refuses an unknown profile by name", () => {
    expect(() => features.profileEnv("fulll")).toThrow("Unknown LODNARB build profile 'fulll'");
  });

  it("the PowerShell script offers exactly the profiles defined here", () => {
    const script = fs.readFileSync(path.join(MOBILE_ROOT, "..", "..", "scripts/build-release.ps1"), "utf8");
    const set = /\[ValidateSet\(([^)]*)\)\]/.exec(script);
    expect(set).not.toBeNull();
    const names = set![1].split(",").map((s) => s.trim().replace(/"/g, ""));
    expect(names.sort()).toEqual(Object.keys(features.PROFILES).sort());
  });

  // Order, statically. Behaviour — that each failure stops everything after
  // it — is exercised by running the script itself in
  // build-release-script.test.ts.
  it("the script verifies before and after assembling, and passes the profile to Gradle", () => {
    const script = fs.readFileSync(path.join(MOBILE_ROOT, "..", "..", "scripts/build-release.ps1"), "utf8");
    const body = script.slice(script.indexOf("$savedEnv = Save-EnvState"));
    const prebuild = body.indexOf("& $steps.Prebuild");
    const firstVerify = body.indexOf('Assert-Tree "after prebuild"');
    const assemble = body.indexOf("& $steps.Gradle");
    const secondVerify = body.indexOf('Assert-Tree "after assembleRelease"');
    const apkVerify = body.indexOf("verify-apk");
    expect(prebuild).toBeGreaterThan(-1);
    expect(firstVerify).toBeGreaterThan(prebuild);
    expect(assemble).toBeGreaterThan(firstVerify);
    expect(secondVerify).toBeGreaterThan(assemble);
    expect(apkVerify).toBeGreaterThan(secondVerify);
    expect(script).toContain('"-PlodnarbExpectedProfile=$($ctx.Profile)"');
    expect(script).toContain("npx expo prebuild --platform android --clean");
  });

  it("the script never exits from inside the protected body", () => {
    const script = fs.readFileSync(path.join(MOBILE_ROOT, "..", "..", "scripts/build-release.ps1"), "utf8");
    const body = script.slice(script.indexOf("$savedEnv = Save-EnvState"), script.lastIndexOf("exit $exitCode"));
    // An exit STATEMENT (line start, or after `;`/`{`), not the word in a message.
    expect(body).not.toMatch(/(^|[;{])\s*exit\s+(\d|\$)/m);
    expect(body).toContain("Restore-EnvState $savedEnv");
  });
});

// Stamp comparison alone. Whether a stamp is backed by the generated files is
// asserted on trees the real plugins generate, in
// generated-tree-verification.test.ts.
describe("H/I. comparing stamps to a profile", () => {
  const stamps = (npu: string, router: string, schedulingOnly: string) => ({ treeFound: true, npu, router, schedulingOnly });

  it("H: full profile and matching stamps compare clean", () => {
    expect(features.compareToProfile(stamps("on", "on", "off"), "full")).toEqual([]);
  });

  it("I: an off NPU stamp fails with the exact field", () => {
    expect(features.compareToProfile(stamps("off", "on", "off"), "full")).toEqual([
      "Expected NPU=on; generated stamp says off.",
    ]);
  });

  it("I: a missing stamp fails as not recorded — legacy is never a pass", () => {
    expect(features.compareToProfile(stamps("not-recorded", "on", "off"), "full")).toEqual([
      "Expected NPU=on; generated stamp says not recorded.",
    ]);
  });

  it("fails on no tree at all", () => {
    const root = fakeTree({ noGradleProperties: true });
    const result = features.verifyTree(path.join(root, "android"), "default");
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toContain("No generated Android tree");
  });
});

describe("the Gradle configuration-time report", () => {
  it("only reports, and warns, on a legacy tree when no profile is expected", () => {
    const report = features.gradleReport(path.join(fakeTree({}), "android"), null);
    expect(report.exitCode).toBe(0);
    expect(report.lines[0]).toBe(
      "LODNARB generated features: NPU: not recorded · Router: not recorded · Scheduling-only: not recorded",
    );
    expect(report.lines[1]).toMatch(/^WARNING: this Android tree does not record NPU, Router, Scheduling-only/);
  });

  it("states the stamps of a stamped tree without warning", () => {
    const report = features.gradleReport(path.join(FULL_TREE(), "android"), null);
    expect(report).toEqual({
      exitCode: 0,
      lines: ["LODNARB generated features: NPU: on · Router: on · Scheduling-only: off"],
    });
  });

  it("fails, with the exact mismatch, when a profile is expected and not met", () => {
    const root = fakeTree({ stamps: { npu: "false", router: "true", schedulingOnly: "false" }, routerFiles: true });
    const report = features.gradleReport(path.join(root, "android"), "full");
    expect(report.exitCode).toBe(1);
    expect(report.lines).toContain("  Expected NPU=on; generated stamp says off.");
  });

  it("fails on an unknown expected profile rather than ignoring it", () => {
    expect(features.gradleReport(path.join(FULL_TREE(), "android"), "ful").exitCode).toBe(1);
  });

  it("the Gradle block reads a Gradle property, never a LODNARB_* variable", () => {
    const { GRADLE_BLOCK, injectFeatureReportBlock, BLOCK_START } = require("../with-build-provenance");
    expect(GRADLE_BLOCK).toContain("findProperty('lodnarbExpectedProfile')");
    expect(GRADLE_BLOCK).not.toMatch(/getenv|LODNARB_ENABLE|System\.env/i);
    const once = injectFeatureReportBlock("android {\n}\n");
    expect(injectFeatureReportBlock(once)).toBe(once);
    expect(once.split(BLOCK_START)).toHaveLength(2);
  });
});

describe("verifying the APK's embedded provenance", () => {
  const config = (f: Record<string, unknown> | undefined) => ({
    extra: { buildProvenance: { schema: 2, ...(f ? { features: f } : {}) } },
  });

  it("passes an APK whose embedded features match", () => {
    const r = features.verifyEmbeddedConfig(
      config({ npu: "on", router: "on", schedulingOnly: "off" }),
      "full",
    );
    expect(r.ok).toBe(true);
  });

  it("fails a schema-1 APK, which records no features", () => {
    const r = features.verifyEmbeddedConfig(config(undefined), "full");
    expect(r.ok).toBe(false);
    expect(r.problems).toContain("APK: Expected NPU=on; generated stamp says not recorded.");
  });

  it("reads assets/app.config out of a real zip", async () => {
    const JSZip = require("jszip");
    const zip = new JSZip();
    zip.file(
      "assets/app.config",
      JSON.stringify(config({ npu: "off", router: "on", schedulingOnly: "off" })),
    );
    const apk = path.join(tempDir("lodnarb-apk-"), "app-release.apk");
    fs.writeFileSync(apk, await zip.generateAsync({ type: "nodebuffer" }));
    const r = await features.verifyApk(apk, "full");
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(["APK: Expected NPU=on; generated stamp says off."]);
  });

  it("fails an APK with no app.config", async () => {
    const JSZip = require("jszip");
    const apk = path.join(tempDir("lodnarb-apk-"), "empty.apk");
    fs.writeFileSync(apk, await new JSZip().generateAsync({ type: "nodebuffer" }));
    const r = await features.verifyApk(apk, "full");
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toContain("contains no assets/app.config");
  });
});

describe("the four-component manifest version (MAJOR.MINOR.PATCH.BUILD)", () => {
  const FULL = { npu: "on", router: "on", schedulingOnly: "off" };
  const embedded = (version: unknown, versionCode: unknown) => ({
    version,
    android: { versionCode },
    extra: { buildProvenance: { schema: 3, features: FULL } },
  });
  const metadata = (versionCode: unknown, versionName: unknown, outputFile = "app-release.apk") => ({
    version: 3,
    elements: [{ type: "SINGLE", versionCode, versionName, outputFile }],
  });

  it("requires a strict MAJOR.MINOR.PATCH base whenever a build number is asserted", () => {
    expect(features.verifyEmbeddedConfig(embedded("0.4.0", 1213), "full", { versionCode: 1213 }).ok).toBe(true);
    const r = features.verifyEmbeddedConfig(embedded("0.4.0.1213", 1213), "full", { versionCode: 1213 });
    expect(r.ok).toBe(false);
    expect(r.problems).toContain("APK: base version is '0.4.0.1213', not MAJOR.MINOR.PATCH (strict SemVer).");
  });

  it("accepts a manifest versionName composed from the embedded base and build number", () => {
    const r = features.verifyOutputMetadata(metadata(1213, "0.4.1.1213"), embedded("0.4.1", 1213), "app-release.apk");
    expect(r).toEqual({ problems: [], versionName: "0.4.1.1213", rule: "four-component" });
  });

  it.each([
    ["a three-component name on a scheme-era APK", metadata(1213, "0.4.1"), "Manifest versionName is '0.4.1', expected '0.4.1.1213' (MAJOR.MINOR.PATCH.BUILD)"],
    ["a hand-typed suffix", metadata(1213, "0.4.1.1211"), "expected '0.4.1.1213'"],
    ["a second build number", metadata(1214, "0.4.1.1214"), "Manifest versionCode 1214 differs from the APK's embedded build number 1213."],
    ["another APK's metadata", metadata(1213, "0.4.1.1213", "other.apk"), "describes other.apk, not app-release.apk"],
  ])("rejects %s", (_label, meta, message) => {
    const r = features.verifyOutputMetadata(meta, embedded("0.4.1", 1213), "app-release.apk");
    expect(r.problems.join("\n")).toContain(message);
  });

  // BUGS #117: a historical APK verifies under the rule it was built with, chosen by its own
  // embedded build number; the rule for new APKs is unchanged.
  describe("era-aware rule (BUGS #117)", () => {
    it("the last pre-scheme build is fixed history", () => {
      expect(features.LAST_PRE_SCHEME_BUILD).toBe(1212);
      expect(features.versionRuleFor(1212)).toBe("pre-scheme-three-component");
      expect(features.versionRuleFor(1210)).toBe("pre-scheme-three-component");
      expect(features.versionRuleFor(1213)).toBe("four-component");
      expect(features.versionRuleFor(undefined)).toBe("four-component");
      expect(features.versionRuleFor(0)).toBe("four-component");
    });

    it("accepts 1212's original three-component versionName and says which rule it used", () => {
      const r = features.verifyOutputMetadata(metadata(1212, "0.4.0"), embedded("0.4.0", 1212), "app-release.apk");
      expect(r).toEqual({ problems: [], versionName: "0.4.0", rule: "pre-scheme-three-component" });
    });

    it("a pre-scheme APK must still match its own base exactly", () => {
      const four = features.verifyOutputMetadata(metadata(1212, "0.4.0.1212"), embedded("0.4.0", 1212), "app-release.apk");
      expect(four.problems.join("\n")).toContain("expected '0.4.0' (pre-scheme build <= 1212: MAJOR.MINOR.PATCH)");
      const other = features.verifyOutputMetadata(metadata(1212, "0.3.9"), embedded("0.4.0", 1212), "app-release.apk");
      expect(other.problems.length).toBe(1);
      const code = features.verifyOutputMetadata(metadata(1211, "0.4.0"), embedded("0.4.0", 1212), "app-release.apk");
      expect(code.problems.join("\n")).toContain("differs from the APK's embedded build number 1212");
    });

    it("a renamed archive copy is checked against the explicitly expected output-file name", () => {
      const meta = metadata(1212, "0.4.0", "app-release.apk");
      const renamed = "LODNARB-0.4.0-1212-full.apk";
      expect(features.verifyOutputMetadata(meta, embedded("0.4.0", 1212), renamed).problems[0]).toContain(
        "describes app-release.apk, not LODNARB-0.4.0-1212-full.apk",
      );
      expect(features.verifyOutputMetadata(meta, embedded("0.4.0", 1212), renamed, { expectedOutputFile: "app-release.apk" }).problems).toEqual([]);
      expect(features.verifyOutputMetadata(meta, embedded("0.4.0", 1212), renamed, { expectedOutputFile: "other.apk" }).problems[0]).toContain("not other.apk");
    });

    it("a new build pins the four-component rule, whatever its number", () => {
      const r = features.verifyOutputMetadata(metadata(1212, "0.4.0"), embedded("0.4.0", 1212), "app-release.apk", {
        requiredRule: "four-component",
      });
      expect(r.rule).toBe("four-component");
      expect(r.problems.join("\n")).toContain("expected '0.4.0.1212' (MAJOR.MINOR.PATCH.BUILD)");
      const script = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", "scripts", "build-release.ps1"), "utf8");
      expect(script).toMatch(/verify-apk \$BuildProfile \$apkPath[^\n]*--version-rule four-component/);
    });

    it("the CLI states the rule it applied", async () => {
      const JSZip = require("jszip");
      const zip = new JSZip();
      zip.file("assets/app.config", JSON.stringify(embedded("0.4.0", 1212)));
      const dir = tempDir("lodnarb-apk-");
      const apk = path.join(dir, "LODNARB-0.4.0-1212-renamed.apk");
      fs.writeFileSync(apk, await zip.generateAsync({ type: "nodebuffer" }));
      const meta = path.join(dir, "output-metadata.json");
      fs.writeFileSync(meta, JSON.stringify(metadata(1212, "0.4.0")));
      const err: string[] = [];
      const io = { log: () => {}, error: (m: string) => err.push(m) };
      const code = await features.main(
        ["verify-apk", "full", apk, "--version-code", "1212", "--output-metadata", meta, "--output-file", "app-release.apk"],
        io,
      );
      expect(err).toContain("Version rule: pre-scheme (build <= 1212), manifest versionName MAJOR.MINOR.PATCH");
      expect(code).toBe(0);
    });
  });

  it("rejects metadata that does not describe exactly one APK", () => {
    expect(features.verifyOutputMetadata({ elements: [] }, embedded("0.4.0", 1), "a.apk").problems[0]).toContain("exactly one APK");
    expect(features.verifyOutputMetadata(null, embedded("0.4.0", 1), "a.apk").problems[0]).toContain("exactly one APK");
  });

  it("verifyApk reads output-metadata.json when asked, and a missing file fails", async () => {
    const JSZip = require("jszip");
    const zip = new JSZip();
    zip.file("assets/app.config", JSON.stringify(embedded("0.4.1", 1213)));
    const dir = tempDir("lodnarb-apk-");
    const apk = path.join(dir, "app-release.apk");
    fs.writeFileSync(apk, await zip.generateAsync({ type: "nodebuffer" }));
    const meta = path.join(dir, "output-metadata.json");
    fs.writeFileSync(meta, JSON.stringify(metadata(1213, "0.4.1.1213")));
    const ok = await features.verifyApk(apk, "full", { versionCode: 1213, outputMetadata: meta });
    expect(ok).toMatchObject({ ok: true, versionName: "0.4.1.1213" });
    const missing = await features.verifyApk(apk, "full", { versionCode: 1213, outputMetadata: path.join(dir, "nope.json") });
    expect(missing.ok).toBe(false);
    expect(missing.problems.join("\n")).toContain("Cannot read");
  });
});

describe("the CLI", () => {
  const capture = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { log: (s: string) => out.push(s), error: (s: string) => err.push(s), out, err };
  };

  it("prints a profile's environment as JSON", async () => {
    const io = capture();
    expect(await features.main(["profile-env", "full"], io)).toBe(0);
    expect(JSON.parse(io.out[0])).toEqual({
      LODNARB_ENABLE_NPU: "1",
      LODNARB_ENABLE_ROUTER: "1",
      LODNARB_SCHEDULING_ONLY: null,
      LODNARB_PUBLIC_BUILD: null,
    });
  });

  it("verify-tree exits non-zero with MISMATCH lines", async () => {
    const io = capture();
    const root = fakeTree({});
    expect(await features.main(["verify-tree", "full", path.join(root, "android")], io)).toBe(1);
    expect(io.err).toContain("MISMATCH: Expected NPU=on; generated stamp says not recorded.");
  });

  // It reads the counter with the counter's own PURE parser, and nothing else
  // from build-number.js: no resolve, no bootstrap, no increment.
  it("is read-only: it never resolves, bootstraps or advances the build counter", () => {
    const code = fs.readFileSync(path.join(MOBILE_ROOT, "plugins/build-features.js"), "utf8");
    expect(code).toMatch(/const \{ parseBuildNumber \} = require\("\.\/build-number"\)/);
    expect(code).not.toMatch(/incrementBuildNumber|resolveBuildNumber|readBuildNumber|--increment|--for-invocation/);
    expect(code).not.toMatch(/writeFileSync|rmSync|unlinkSync|renameSync|appendFileSync/);
  });

  it("read-version-code reads a counter file, reports an absent one, and refuses a malformed one", async () => {
    const dir = tempDir("lodnarb-counter-");
    const io = capture();
    fs.writeFileSync(path.join(dir, "version.properties"), "VERSION_CODE=1101\n");
    expect(await features.main(["read-version-code", path.join(dir, "version.properties")], io)).toBe(0);
    expect(io.out).toEqual(["1101"]);
    expect(await features.main(["read-version-code", path.join(dir, "missing.properties")], capture())).toBe(3);
    fs.writeFileSync(path.join(dir, "bad.properties"), "VERSION_CODE=0011\n");
    expect(await features.main(["read-version-code", path.join(dir, "bad.properties")], capture())).toBe(1);
  });

  it("rejects an unknown command with usage", async () => {
    const io = capture();
    expect(await features.main(["prebuild"], io)).toBe(2);
    expect(io.err[0]).toMatch(/^usage:/);
  });
});
