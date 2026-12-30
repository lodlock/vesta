// Profile verification against trees the REAL plugins generated.
//
// A stamp is the plugin's claim; these tests hold that the claim cannot pass
// when the generated tree does not embody it — for every marker in the one
// table (`generatedMarkers()` in plugins/build-features.js), in both
// directions — and that a tree from an earlier prebuild cannot pass for this
// run's. Trees come from fixtures/generated-tree.ts, which runs the plugins
// through Expo's own mod chain and serializers into a temp directory. The real
// apps/mobile/android/ is never read or written.

/* eslint-disable @typescript-eslint/no-require-imports */

import fs from "fs";
import os from "os";
import path from "path";
import {
  generateTree,
  setTreeProperty,
  editTreeFile,
  TREE_FILES,
  FULL_ENV,
  DEFAULT_ENV,
  NPU_SCHEDULING_ENV,
  MOBILE_ROOT,
  PUBLIC_ENV,
} from "./fixtures/generated-tree";

const features = require("../build-features");
const router = require("../with-needle-router");

const RUN = "testrun0001";
const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});
function tempRoot(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-gen-tree-"));
  tempDirs.push(d);
  return d;
}
async function tree(env: Record<string, string>, run: string | null = RUN): Promise<string> {
  return generateTree(tempRoot(), run ? { ...env, LODNARB_PREBUILD_RUN: run } : env);
}

describe("trees the real plugins generate verify against their own profile", () => {
  it.each([
    ["full", FULL_ENV],
    ["default", DEFAULT_ENV],
    ["npu-scheduling-only", NPU_SCHEDULING_ENV],
  ])("%s", async (profile, env) => {
    const android = await tree(env as Record<string, string>);
    const result = features.verifyTree(android, profile, { expectedRun: RUN });
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("and fail every other profile", async () => {
    const android = await tree(FULL_ENV as Record<string, string>);
    expect(features.verifyTree(android, "default").ok).toBe(false);
    expect(features.verifyTree(android, "npu-scheduling-only").ok).toBe(false);
  });

  it("a full tree carries what the real device tree carries", async () => {
    const android = await tree(FULL_ENV as Record<string, string>);
    const props = features.parseGradleProperties(fs.readFileSync(path.join(android, "gradle.properties"), "utf8"));
    expect(props.get("lodnarb.features.npu")).toBe("true");
    expect(props.get("lodnarb.features.router")).toBe("true");
    expect(props.get("lodnarb.features.schedulingOnly")).toBe("false");
    expect(props.get("android.minSdkVersion")).toBe("27");
    expect(props.get("reactNativeArchitectures")).toBe("arm64-v8a");
    expect(props.get("expo.useLegacyPackaging")).toBe("true");
    expect(props.get("lodnarb.prebuildRun")).toBe(RUN);
    const manifest = fs.readFileSync(path.join(android, TREE_FILES.MANIFEST), "utf8");
    expect(manifest).toContain('<service android:name=".LodnarbRouterService" android:process=":router" android:exported="false"/>');
    expect(manifest).toContain('<uses-permission android:name="android.permission.READ_CONTACTS"/>');
  });
});

describe("a public tree with music (with-music-engine.js)", () => {
  const PUBLIC = PUBLIC_ENV;
  const AAR = require("../with-music-engine").AAR_DEST;
  const problems = async (music: { before?: boolean; now?: boolean }, change: (android: string) => void = () => {}) => {
    const android = await generateTree(tempRoot(), { ...PUBLIC, LODNARB_PREBUILD_RUN: RUN }, music);
    change(android);
    return features.verifyTree(android, "public", { expectedRun: RUN }).problems;
  };

  it("passes with music, without it, and without it after a tree with it", async () => {
    expect(await problems({ now: true })).toEqual([]);
    expect(await problems({})).toEqual([]);
    expect(await problems({ before: true })).toEqual([]);
  });

  it("takes everything back that music had raised", async () => {
    const read = (android: string) => fs.readFileSync(path.join(android, "gradle.properties"), "utf8");
    const after = await generateTree(tempRoot(), PUBLIC, { before: true });
    expect(read(after)).toBe(read(await generateTree(tempRoot(), PUBLIC)));
  });

  it.each(["26", "28", null])("refuses minSdk %s with music", async (value) => {
    const found = await problems({ now: true }, (a) => setTreeProperty(a, "android.minSdkVersion", value));
    expect(found).toContain("NPU stamp says off, but the generated tree has no android.minSdkVersion=27 and the AAR, which its music mark asks for.");
  });

  it("refuses the raised minSdk, or the AAR, without music", async () => {
    expect(await problems({}, (a) => setTreeProperty(a, "android.minSdkVersion", "27")))
      .toEqual(["NPU stamp says off, but the generated tree still has an android.minSdkVersion override."]);
    expect(await problems({ now: true }, (a) => { setTreeProperty(a, "lodnarb.music", null); setTreeProperty(a, "android.minSdkVersion", null); }))
      .toEqual(["NPU stamp says off, but the generated tree still has the music engine's AAR without its mark."]);
  });

  it("refuses music without its AAR", async () => {
    expect(await problems({ now: true }, (a) => fs.rmSync(path.join(a, AAR)))).toHaveLength(1);
  });
});

describe("the exact-run proof", () => {
  it("accepts the token this run handed the prebuild", async () => {
    const android = await tree(FULL_ENV as Record<string, string>);
    expect(features.verifyTree(android, "full", { expectedRun: RUN }).ok).toBe(true);
  });

  it("rejects an old, correctly stamped full tree from an earlier run", async () => {
    const android = await tree(FULL_ENV as Record<string, string>, "oldrun00001");
    const result = features.verifyTree(android, "full", { expectedRun: RUN });
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      `The generated tree was not regenerated by this prebuild run: expected lodnarb.prebuildRun=${RUN}, found oldrun00001.`,
    ]);
  });

  it("rejects a tree generated with no token at all", async () => {
    const android = await tree(FULL_ENV as Record<string, string>, null);
    expect(features.verifyTree(android, "full", { expectedRun: RUN }).problems[0]).toContain("found none");
  });

  // What a non-clean prebuild with no token does to the property list it is
  // handed: an earlier run's token is removed, never carried forward.
  it("setPrebuildRun removes an earlier token when this prebuild has none", () => {
    const props = [
      { type: "property", key: "android.useAndroidX", value: "true" },
      { type: "property", key: "lodnarb.prebuildRun", value: "oldrun00001" },
    ];
    features.setPrebuildRun(props, null);
    expect(props).toEqual([{ type: "property", key: "android.useAndroidX", value: "true" }]);
    features.setPrebuildRun(props, RUN);
    expect(props[1]).toEqual({ type: "property", key: "lodnarb.prebuildRun", value: RUN });
  });

  it("ignores a token that does not look like one", () => {
    expect(features.requestedPrebuildRun({ LODNARB_PREBUILD_RUN: "x" })).toBeNull();
    expect(features.requestedPrebuildRun({ LODNARB_PREBUILD_RUN: "a b c d e f g h" })).toBeNull();
    expect(features.requestedPrebuildRun({ LODNARB_PREBUILD_RUN: RUN })).toBe(RUN);
    expect(features.requestedPrebuildRun({})).toBeNull();
  });

  it("never puts the token into APK provenance", async () => {
    const root = tempRoot();
    await generateTree(root, { ...FULL_ENV, LODNARB_PREBUILD_RUN: RUN });
    let value: Record<string, unknown> = {};
    jest.isolateModules(() => {
      const plugin = require("../with-build-provenance");
      plugin.resetMemoForTests();
      value = plugin({ _internal: { projectRoot: root } }).extra.buildProvenance;
    });
    expect(JSON.stringify(value)).not.toContain(RUN);
  });
});

describe("every marker, both directions, on real generated trees", () => {
  const markers: { feature: string; what: string; on?: boolean; off?: boolean }[] =
    features.generatedMarkers();

  it("covers the outputs each plugin writes", () => {
    const whats = markers.map((m) => m.what);
    expect(whats).toEqual(
      expect.arrayContaining([
        "LodnarbNpuModule.kt",
        "com.qualcomm.qti:geniex-android:0.6.1 dependency",
        "android.minSdkVersion=27",
        "reactNativeArchitectures=arm64-v8a",
        "expo.useLegacyPackaging=true",
        ...router.KOTLIN_FILES,
        ...router.AIDL_FILES,
        "needle-router Gradle block",
        ".LodnarbRouterService service in process :router",
        'READ_CONTACTS tools:node="remove" entry',
        "READ_CONTACTS permission declaration",
      ]),
    );
  });

  // Breaking the generated output a marker stands for, on a tree that is
  // otherwise exactly what the plugins wrote, must fail with that marker.
  type Break = { profile: string; env: Record<string, string>; breakIt: (android: string) => void; expect: string };
  const NPU_KT = path.join("app", "src", "main", "java", "com", "postcog", "lodnarb", "LodnarbNpuModule.kt");
  const ROUTER_KT = path.join("app", "src", "main", "java", "com", "postcog", "lodnarb", "LodnarbRouterService.kt");
  const cases: [string, Break][] = [
    ["NPU on, bridge missing", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => fs.rmSync(path.join(a, NPU_KT)), expect: "NPU stamp says on, but the generated tree has no LodnarbNpuModule.kt." }],
    ["NPU on, dependency missing", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.BUILD_GRADLE, (t) => t.replace(/.*geniex-android.*\n/, "")), expect: "NPU stamp says on, but the generated tree has no com.qualcomm.qti:geniex-android:0.6.1 dependency." }],
    ["NPU on, wrong dependency version", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.BUILD_GRADLE, (t) => t.replace("geniex-android:0.6.1", "geniex-android:0.7.0")), expect: "NPU stamp says on, but the generated tree has no com.qualcomm.qti:geniex-android:0.6.1 dependency." }],
    ["NPU on, minSdk missing", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => setTreeProperty(a, "android.minSdkVersion", null), expect: "NPU stamp says on, but the generated tree has no android.minSdkVersion=27." }],
    ["NPU on, all ABIs", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => setTreeProperty(a, "reactNativeArchitectures", "armeabi-v7a,arm64-v8a,x86,x86_64"), expect: "NPU stamp says on, but the generated tree has no reactNativeArchitectures=arm64-v8a." }],
    ["NPU on, no legacy packaging", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => setTreeProperty(a, "expo.useLegacyPackaging", "false"), expect: "NPU stamp says on, but the generated tree has no expo.useLegacyPackaging=true." }],
    ["NPU off, stale bridge (BUGS #25)", { profile: "default", env: DEFAULT_ENV as Record<string, string>, breakIt: (a) => { fs.mkdirSync(path.dirname(path.join(a, NPU_KT)), { recursive: true }); fs.writeFileSync(path.join(a, NPU_KT), "// stale"); }, expect: "NPU stamp says off, but the generated tree still has LodnarbNpuModule.kt." }],
    ["NPU off, stale dependency", { profile: "default", env: DEFAULT_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.BUILD_GRADLE, (t) => t.replace("dependencies {", 'dependencies {\n    implementation("com.qualcomm.qti:geniex-android:0.6.1")')), expect: "NPU stamp says off, but the generated tree still has a geniex-android dependency." }],
    ["NPU off, stale minSdk", { profile: "default", env: DEFAULT_ENV as Record<string, string>, breakIt: (a) => setTreeProperty(a, "android.minSdkVersion", "27"), expect: "NPU stamp says off, but the generated tree still has an android.minSdkVersion override." }],
    ["NPU off, stale legacy packaging", { profile: "default", env: DEFAULT_ENV as Record<string, string>, breakIt: (a) => setTreeProperty(a, "expo.useLegacyPackaging", "true"), expect: "NPU stamp says off, but the generated tree still has expo.useLegacyPackaging=true." }],
    ["Router on, service Kotlin missing", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => fs.rmSync(path.join(a, ROUTER_KT)), expect: "Router stamp says on, but the generated tree has no LodnarbRouterService.kt." }],
    ["Router on, service declaration missing", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.MANIFEST, (t) => t.replace(/\s*<service android:name="\.LodnarbRouterService"[^>]*\/>/, "")), expect: "Router stamp says on, but the generated tree has no .LodnarbRouterService service in process :router." }],
    ["Router on, service lost its process", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.MANIFEST, (t) => t.replace(' android:process=":router"', "")), expect: "Router stamp says on, but the generated tree has no .LodnarbRouterService service in process :router." }],
    ["Router on, Gradle block missing", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.BUILD_GRADLE, (t) => router.injectGradleBlock(t, null)), expect: "Router stamp says on, but the generated tree has no needle-router Gradle block." }],
    ["Router on, AIDL missing", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => fs.rmSync(path.join(a, "app/src/main/aidl/com/postcog/lodnarb/ILodnarbRouter.aidl")), expect: "Router stamp says on, but the generated tree has no ILodnarbRouter.aidl." }],
    ["Router off, stale service declaration", { profile: "default", env: DEFAULT_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.MANIFEST, (t) => t.replace("</application>", '<service android:name=".LodnarbRouterService" android:process=":router"/></application>')), expect: "Router stamp says off, but the generated tree still has a .LodnarbRouterService service declaration." }],
    ["Router off, stale Kotlin", { profile: "default", env: DEFAULT_ENV as Record<string, string>, breakIt: (a) => fs.writeFileSync(path.join(a, ROUTER_KT), "// stale"), expect: "Router stamp says off, but the generated tree still has LodnarbRouterService.kt." }],
    ["Scheduling-only on, removal entry missing", { profile: "npu-scheduling-only", env: NPU_SCHEDULING_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.MANIFEST, (t) => t.replace(/\s*<uses-permission android:name="android\.permission\.READ_CONTACTS" tools:node="remove"\/>/, "")), expect: 'Scheduling-only stamp says on, but the generated tree has no READ_CONTACTS tools:node="remove" entry.' }],
    ["Scheduling-only on, declaration still present", { profile: "npu-scheduling-only", env: NPU_SCHEDULING_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.MANIFEST, (t) => t.replace("<application", '<uses-permission android:name="android.permission.READ_CONTACTS"/>\n  <application')), expect: "Scheduling-only stamp says on, but the generated tree still has READ_CONTACTS permission declaration." }],
    ["Scheduling-only off, declaration missing", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.MANIFEST, (t) => t.replace(/\s*<uses-permission android:name="android\.permission\.READ_CONTACTS"\/>/, "")), expect: "Scheduling-only stamp says off, but the generated tree has no READ_CONTACTS permission declaration." }],
    ["Scheduling-only off, stale removal entry", { profile: "full", env: FULL_ENV as Record<string, string>, breakIt: (a) => editTreeFile(a, TREE_FILES.MANIFEST, (t) => t.replace("<application", '<uses-permission android:name="android.permission.READ_CONTACTS" tools:node="remove"/>\n  <application')), expect: 'Scheduling-only stamp says off, but the generated tree still has READ_CONTACTS tools:node="remove" entry.' }],
  ];

  it.each(cases)("%s → rejected", async (_name, c) => {
    const android = await tree(c.env);
    expect(features.verifyTree(android, c.profile, { expectedRun: RUN }).ok).toBe(true);
    c.breakIt(android);
    const result = features.verifyTree(android, c.profile, { expectedRun: RUN });
    expect(result.ok).toBe(false);
    expect(result.problems).toContain(c.expect);
  });

  it("an unrelated manifest edit is not evidence for scheduling-only", async () => {
    const android = await tree(FULL_ENV as Record<string, string>);
    // Another permission removed the same way, and a comment mentioning ours.
    editTreeFile(android, TREE_FILES.MANIFEST, (t) =>
      t.replace(
        "<application",
        '<uses-permission android:name="android.permission.READ_CONTACTS_EXTRA" tools:node="remove"/>\n  <!-- READ_CONTACTS tools:node="remove" -->\n  <application',
      ),
    );
    expect(features.verifyTree(android, "full", { expectedRun: RUN }).ok).toBe(true);
  });

  it("a legacy unstamped tree is not-recorded and checks no marker", async () => {
    const android = await tree(FULL_ENV as Record<string, string>);
    for (const key of ["lodnarb.features.npu", "lodnarb.features.router", "lodnarb.features.schedulingOnly"]) {
      setTreeProperty(android, key, null);
    }
    const stamps = features.readFeatureStamps(android);
    expect([stamps.npu, stamps.router, stamps.schedulingOnly]).toEqual(["not-recorded", "not-recorded", "not-recorded"]);
    expect(features.checkGeneratedMarkers(android, stamps)).toEqual([]);
    expect(features.verifyTree(android, "full", { expectedRun: RUN }).problems).toEqual([
      "Expected NPU=on; generated stamp says not recorded.",
      "Expected Router=on; generated stamp says not recorded.",
      "Expected Scheduling-only=off; generated stamp says not recorded.",
    ]);
  });
});

describe("the CLI, as a real subprocess", () => {
  // Jest always loads the module fully before calling it; `node
  // build-features.js` does not, which is how a CLI entry placed above
  // module.exports let the lazily-required plugins capture an empty exports
  // object through the require cycle.
  it("verify-tree passes a matching tree with no circular-require warning", async () => {
    const android = await tree(FULL_ENV as Record<string, string>);
    const r = require("child_process").spawnSync(
      process.execPath,
      [path.join(MOBILE_ROOT, "plugins", "build-features.js"), "verify-tree", "full", android, "--run", RUN],
      { encoding: "utf8" },
    );
    expect(r.stderr).not.toMatch(/circular/i);
    expect(r.status).toBe(0);
  });

  it("verify-tree exits 1 for another run's tree", async () => {
    const android = await tree(FULL_ENV as Record<string, string>, "oldrun00001");
    const r = require("child_process").spawnSync(
      process.execPath,
      [path.join(MOBILE_ROOT, "plugins", "build-features.js"), "verify-tree", "full", android, "--run", RUN],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("was not regenerated by this prebuild run");
  });
});

describe("the Gradle report on real generated trees", () => {
  it("passes an expected profile the tree matches, and names a broken marker", async () => {
    const android = await tree(FULL_ENV as Record<string, string>);
    expect(features.gradleReport(android, "full").exitCode).toBe(0);
    setTreeProperty(android, "expo.useLegacyPackaging", "false");
    const report = features.gradleReport(android, "full");
    expect(report.exitCode).toBe(1);
    expect(report.lines).toContain("  NPU stamp says on, but the generated tree has no expo.useLegacyPackaging=true.");
  });

  it("the generated block is braced Groovy and ends up in the tree once", async () => {
    const android = await tree(FULL_ENV as Record<string, string>);
    const gradle = fs.readFileSync(path.join(android, TREE_FILES.BUILD_GRADLE), "utf8");
    const { BLOCK_START, GRADLE_BLOCK } = require("../with-build-provenance");
    expect(gradle.split(BLOCK_START)).toHaveLength(2);
    expect(GRADLE_BLOCK).not.toMatch(/\)\s*logger\.\w+\(line\)\s*else/);
    expect(GRADLE_BLOCK).toContain("    } else {");
  });

  it("is generated ABOVE the build-number block, so a mismatch fails before a number is consumed", async () => {
    // with-build-number is not in this fixture chain; the order rule is Expo's:
    // the plugin registered LAST applies FIRST, and with-build-provenance is
    // after with-build-number in app.json, so its block is appended first.
    const appJson = JSON.parse(fs.readFileSync(path.join(MOBILE_ROOT, "app.json"), "utf8"));
    const plugins: string[] = appJson.expo.plugins;
    expect(plugins.indexOf("./plugins/with-build-provenance")).toBeGreaterThan(
      plugins.indexOf("./plugins/with-build-number"),
    );
  });
});
