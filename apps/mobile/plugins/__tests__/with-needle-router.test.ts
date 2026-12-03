// The router spike's prebuild integration.
//
// Two properties matter here and neither is visible by reading the generated
// file afterwards.
//
//   1. A default build must be UNTOUCHED. The Qualcomm lane already
//      established why (a flagged native dependency that leaks into an
//      ordinary build breaks it for everyone), and the router lane has the
//      same shape plus a vendor archive that is not in the repository at all.
//
//   2. Everything must run in BOTH DIRECTIONS. android/ is generated but not
//      always regenerated from scratch, so a prebuild without the flag over a
//      tree that once had it has to remove the block, the sources and the
//      manifest entry. A left-behind LodnarbRouterService.kt references AIDL
//      stubs that are no longer generated, so the failure is a broken build
//      for a developer who never asked for any of this.

/* eslint-disable @typescript-eslint/no-require-imports */

import fs, { readFileSync } from "fs";
import path, { join } from "path";

interface ManifestApplication {
  service?: { $: Record<string, string> }[];
}

type GradleMod = (cfg: {
  modResults: { contents: string; language: string };
  _internal?: { projectRoot: string };
}) => unknown;

type ManifestMod = (cfg: {
  modResults: { manifest: { application: ManifestApplication[] } };
}) => unknown;

const gradleMods: GradleMod[] = [];
const manifestMods: ManifestMod[] = [];

jest.mock("expo/config-plugins", () => ({
  withDangerousMod: (config: unknown) => config,
  // The router stamp (`lodnarb.features.router`); asserted in build-features.test.ts.
  withGradleProperties: (config: unknown) => config,
  withAppBuildGradle: (config: unknown, mod: GradleMod) => {
    gradleMods.push(mod);
    return config;
  },
  withAndroidManifest: (config: unknown, mod: ManifestMod) => {
    manifestMods.push(mod);
    return config;
  },
}));

const plugin = require("../with-needle-router");
const { injectGradleBlock, gradleBlock, BLOCK_START, BLOCK_END } = plugin;

/** A build.gradle shaped like the one prebuild generates. */
const TEMPLATE = [
  "apply plugin: 'com.android.application'",
  "android {",
  "    namespace 'com.postcog.lodnarb'",
  "    defaultConfig {",
  "        minSdkVersion rootProject.ext.minSdkVersion",
  "    }",
  "}",
  "",
].join("\n");

const ORIGINAL_FLAG = process.env.LODNARB_ENABLE_ROUTER;

afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env.LODNARB_ENABLE_ROUTER;
  else process.env.LODNARB_ENABLE_ROUTER = ORIGINAL_FLAG;
});

/**
 * Registers the plugin's mods with the flag in the given state.
 *
 * The flag stays set until afterEach restores it, because the mods are
 * DEFERRED — Expo collects them here and runs them later, and each one reads
 * the environment when it runs rather than when it was registered. Restoring
 * the flag before applying them is how this harness first reported a plugin
 * that turned out to be fine.
 */
function runPlugin(enabled: boolean) {
  gradleMods.length = 0;
  manifestMods.length = 0;
  if (enabled) process.env.LODNARB_ENABLE_ROUTER = "1";
  else delete process.env.LODNARB_ENABLE_ROUTER;
  plugin({});
}

function applyGradle(contents: string): string {
  const cfg = {
    modResults: { contents, language: "groovy" },
    _internal: { projectRoot: "/repo/apps/mobile" },
  };
  for (const mod of gradleMods) mod(cfg);
  return cfg.modResults.contents;
}

function applyManifest(application: ManifestApplication): ManifestApplication {
  const cfg = { modResults: { manifest: { application: [application] } } };
  for (const mod of manifestMods) mod(cfg);
  return cfg.modResults.manifest.application[0];
}

describe("a default build", () => {
  it("adds nothing to build.gradle", () => {
    runPlugin(false);
    expect(applyGradle(TEMPLATE)).toBe(TEMPLATE);
  });

  it("declares no :router service", () => {
    runPlugin(false);
    expect(applyManifest({}).service ?? []).toEqual([]);
  });

  it("leaves an unrelated service alone", () => {
    runPlugin(false);
    const application = applyManifest({
      service: [{ $: { "android:name": ".LodnarbService" } }],
    });
    expect(application.service).toHaveLength(1);
    expect(application.service?.[0].$["android:name"]).toBe(".LodnarbService");
  });
});

describe("a LODNARB_ENABLE_ROUTER=1 build", () => {
  it("turns AIDL on, because AGP 8 defaults it off", () => {
    runPlugin(true);
    const out = applyGradle(TEMPLATE);
    expect(out).toContain("aidl true");
  });

  it("points CMake at the copied sources and the vendor drop", () => {
    runPlugin(true);
    const out = applyGradle(TEMPLATE);
    expect(out).toContain("src/main/cpp/CMakeLists.txt");
    expect(out).toContain("-DNEEDLE_VENDOR_DIR=");
    expect(out).toContain("native/needle/android-arm64");
  });

  // ---- regression guards: the device crash this plugin caused once ----
  //
  // Taking externalNativeBuild.cmake.path away from React Native stopped
  // libappmodules.so being built; DefaultSoLoader swallowed the
  // UnsatisfiedLinkError and the app died on the first
  // TurboModuleRegistry.getEnforcing("PlatformConstants"). The path is still
  // ours — that is the supported way to add a C++ library — but these three
  // settings must never come back, because each one reaches across into React
  // Native's own build.

  it("does not force a global C++ standard onto React Native's targets", () => {
    runPlugin(true);
    // RN compiles with -std=c++20; a defaultConfig cppFlags entry applies to
    // every target in the module, RN's included.
    expect(applyGradle(TEMPLATE)).not.toContain("cppFlags");
    expect(applyGradle(TEMPLATE)).not.toContain("-std=c++");
  });

  it("leaves ANDROID_STL to React Native, which sets it itself", () => {
    runPlugin(true);
    expect(applyGradle(TEMPLATE)).not.toContain("ANDROID_STL");
  });

  it("does not pin a CMake version a stock React Native app would not pin", () => {
    runPlugin(true);
    expect(applyGradle(TEMPLATE)).not.toContain("version '3.22.1'");
  });

  it("adds only the one argument it actually needs", () => {
    runPlugin(true);
    const args = applyGradle(TEMPLATE).match(/arguments .*/g) ?? [];
    expect(args).toHaveLength(1);
    expect(args[0]).toContain("NEEDLE_VENDOR_DIR");
  });

  it("leaves the template's own defaultConfig untouched", () => {
    runPlugin(true);
    const out = applyGradle(TEMPLATE);
    // Appending a second `android { }` block rather than editing the generated
    // one is what makes this true — and it is why the NPU lane's minSdkVersion
    // bug cannot repeat here.
    expect(out).toContain("minSdkVersion rootProject.ext.minSdkVersion");
    expect(out.indexOf(BLOCK_START)).toBeGreaterThan(out.indexOf("apply plugin"));
  });

  it("declares the service in its own process", () => {
    runPlugin(true);
    const application = applyManifest({});
    const service = application.service?.[0];
    expect(service?.$["android:name"]).toBe(".LodnarbRouterService");
    // The one attribute the whole spike exists to exercise.
    expect(service?.$["android:process"]).toBe(":router");
    expect(service?.$["android:exported"]).toBe("false");
  });

  it("does not disturb the existing foreground service", () => {
    runPlugin(true);
    const application = applyManifest({
      service: [{ $: { "android:name": ".LodnarbService" } }],
    });
    expect(application.service).toHaveLength(2);
    expect(application.service?.[0].$["android:name"]).toBe(".LodnarbService");
  });

  // Rewritten, not skipped-if-present: a stale entry that had lost its
  // android:process attribute would run Needle inside LODNARB's main process,
  // and every other signal would still look like success.
  it("rewrites an existing entry that lost android:process", () => {
    runPlugin(true);
    const application = applyManifest({
      service: [{ $: { "android:name": ".LodnarbRouterService", "android:exported": "false" } }],
    });
    expect(application.service).toHaveLength(1);
    expect(application.service?.[0].$["android:process"]).toBe(":router");
  });
});

describe("the gradle block is idempotent in both directions", () => {
  const block = gradleBlock();

  it("appends once, however many times it runs", () => {
    const once = injectGradleBlock(TEMPLATE, block);
    const twice = injectGradleBlock(once, block);
    expect(twice).toBe(once);
    expect(twice.match(/>>> lodnarb needle router/g)).toHaveLength(1);
  });

  it("replaces an older block rather than stacking a second one", () => {
    const stale = injectGradleBlock(TEMPLATE, gradleBlock("old/vendor/path"));
    const fresh = injectGradleBlock(stale, block);
    expect(fresh).not.toContain("old/vendor/path");
    expect(fresh).toContain("native/needle/android-arm64");
    expect(fresh.match(/>>> lodnarb needle router/g)).toHaveLength(1);
  });

  it("removes the block cleanly and leaves the template intact", () => {
    const installed = injectGradleBlock(TEMPLATE, block);
    const removed = injectGradleBlock(installed, null);
    expect(removed).not.toContain(BLOCK_START);
    expect(removed).not.toContain(BLOCK_END);
    expect(removed).toContain("minSdkVersion rootProject.ext.minSdkVersion");
  });

  it("is a no-op when asked to remove a block that was never there", () => {
    expect(injectGradleBlock(TEMPLATE, null)).toBe(TEMPLATE);
  });

  it("refuses to guess at half a block", () => {
    const damaged = `${TEMPLATE}\n${BLOCK_START}\nandroid {\n`;
    expect(() => injectGradleBlock(damaged, block)).toThrow(/not its end/);
  });

  // The generated tree must carry no developer-specific path: Gradle resolves
  // the vendor directory from the template's `projectRoot` at configuration
  // time, so a fresh clone at any location configures identically.
  it("writes no absolute path, only a projectRoot-relative expression", () => {
    const arg = (block.match(/arguments .*/g) ?? [])[0];
    expect(arg).toContain("new File(projectRoot, 'native/needle/android-arm64')");
    expect(arg).not.toMatch(/[A-Za-z]:[\\/]/);
  });

  it("hands CMake a forward-slashed path even when projectRoot is Windows-shaped", () => {
    // Groovy '\\' is one backslash; the replace normalizes a Windows projectRoot.
    expect(block).toContain(".absolutePath.replace('\\\\', '/')");
  });

  it("refuses an absolute vendor directory, POSIX or Windows", () => {
    expect(() => gradleBlock("/repo/apps/mobile/native/needle/android-arm64")).toThrow(/relative/);
    expect(() => gradleBlock("D:\\lodnarb\\native\\needle")).toThrow(/relative/);
  });
});

describe("the file lists the plugin owns", () => {
  // Removal is by explicit name, so a file added to native/android-router
  // without being listed would never be cleaned up — and would break the next
  // default build.
  it("covers every Kotlin file the spike ships", () => {
    expect(plugin.KOTLIN_FILES).toEqual(
      expect.arrayContaining([
        "NeedleNative.kt",
        "RouterEngines.kt",
        "RouterProcessStats.kt",
        "LodnarbRouterService.kt",
        "LodnarbRouterModule.kt",
      ]),
    );
  });

  it("lists exactly what is in native/android-router, no more and no less", () => {
    // `arrayContaining` above says the known files are there; it cannot say a NEW
    // one was added. That is the failure worth catching, and it is silent in both
    // directions: an unlisted file is never copied (the build fails on a missing
    // symbol) and is never removed (a later default build carries router Kotlin it
    // should not have).
    const dir = path.resolve(__dirname, "../../native/android-router");
    const onDisk = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".kt"))
      .sort();
    expect([...plugin.KOTLIN_FILES].sort()).toEqual(onDisk);
  });

  it("covers both AIDL interfaces and both C++ files", () => {
    expect(plugin.AIDL_FILES).toEqual(
      expect.arrayContaining(["ILodnarbRouter.aidl", "ILodnarbRouterCallback.aidl"]),
    );
    expect(plugin.CPP_FILES).toHaveLength(2);
    expect(plugin.CPP_FILES).toContain("CMakeLists.txt");
  });

  // Required placement, not tidiness. ReactNative-application.cmake globs
  // `*.cpp` in the app's cpp directory and treats a hit as a custom OnLoad.cpp,
  // compiling it into libappmodules.so in place of RN's New Architecture entry
  // point. A flat needle_jni.cpp would be mistaken for that entry point.
  it("keeps needle_jni.cpp out of the directory RN globs for OnLoad.cpp", () => {
    const cpp = plugin.CPP_FILES.map((f: string) => f.replace(/\\/g, "/"));
    expect(cpp).toContain("needle/needle_jni.cpp");
    expect(cpp).not.toContain("needle_jni.cpp");
  });

  // Same failure, same shape, two more directories. An unlisted test file is
  // never copied (so the suite silently loses a case) and never removed (so a
  // default build carries a test referencing classes it no longer compiles).
  it("lists exactly the JVM unit tests in native/android-router/test", () => {
    const dir = path.resolve(__dirname, "../../native/android-router/test");
    const onDisk = fs.readdirSync(dir).filter((n) => n.endsWith(".kt")).sort();
    expect([...plugin.TEST_KOTLIN_FILES].sort()).toEqual(onDisk);
  });

  it("lists exactly the device tests in native/android-router/androidTest", () => {
    const dir = path.resolve(__dirname, "../../native/android-router/androidTest");
    const onDisk = fs.readdirSync(dir).filter((n) => n.endsWith(".kt")).sort();
    expect([...plugin.ANDROID_TEST_KOTLIN_FILES].sort()).toEqual(onDisk);
  });
});

describe("the FunctionGemma runtime dependency", () => {
  const block = gradleBlock();

  // PINNED, not floating. The adapter is written against an API surface read out
  // of the AAR, and — the harder constraint — every litertlm-android from 0.9.0
  // on ships Kotlin metadata this app's 2.1.0 compiler cannot read. A version
  // bump here is a Kotlin-version decision about the whole build.
  it("pins litertlm-android rather than tracking latest", () => {
    expect(block).toContain(
      `implementation 'com.google.ai.edge.litertlm:litertlm-android:${plugin.LITERTLM_VERSION}'`,
    );
    expect(block).not.toContain("latest.release");
    expect(block).not.toContain("litertlm-android:+");
  });

  it("carries the deps the router's own tests need", () => {
    for (const dep of plugin.TEST_DEPENDENCIES) {
      expect(block).toContain(`testImplementation '${dep}'`);
    }
    for (const dep of plugin.ANDROID_TEST_DEPENDENCIES) {
      expect(block).toContain(`androidTestImplementation '${dep}'`);
    }
    // The template writes no runner at all, so the device tests need this.
    expect(block).toContain("testInstrumentationRunner 'androidx.test.runner.AndroidJUnitRunner'");
  });

  // The direction that matters most: a default build must resolve none of it.
  // A stale `implementation` line left behind would pull a ~40 MB runtime into
  // an APK that has no router to use it.
  it("leaves nothing behind when the block is removed", () => {
    const installed = injectGradleBlock(TEMPLATE, block);
    expect(installed).toContain("litertlm-android");
    const removed = injectGradleBlock(installed, null);
    expect(removed).not.toContain("litertlm");
    expect(removed).not.toContain("androidTestImplementation");
    expect(removed).not.toContain("testInstrumentationRunner");
    expect(removed).toBe(TEMPLATE);
  });
});

// The single most important assertion in this file. Everything above checks
// what the plugin WRITES; this checks the file it points at, because the device
// crash came from that file not doing these two things.
describe("the CMakeLists the plugin installs as the app's own", () => {
  const cmake = readFileSync(
    join(__dirname, "..", "..", "native", "android-router", "cpp", "CMakeLists.txt"),
    "utf8",
  );

  // DefaultSoLoader does SoLoader.loadLibrary("appmodules"), and
  // ReactNative-application.cmake names its library after CMAKE_PROJECT_NAME.
  it("is project(appmodules), because that name is what gets loaded", () => {
    expect(cmake).toMatch(/^\s*project\(appmodules\)\s*$/m);
  });

  // Without this include there is no libappmodules.so at all: no OnLoad.cpp, no
  // autolinking, no app codegen, no REACT_NATIVE_APP_MODULE_PROVIDER.
  it("includes React Native's application CMake", () => {
    expect(cmake).toContain("cmake-utils/ReactNative-application.cmake");
  });

  it("includes React Native's CMake before adding anything of its own", () => {
    expect(cmake.indexOf("ReactNative-application.cmake")).toBeLessThan(
      cmake.indexOf("add_library(lodnarb_needle_jni"),
    );
  });

  it("builds the Needle library from the needle/ subdirectory", () => {
    expect(cmake).toContain("needle/needle_jni.cpp");
  });

  // This file is now the whole app's build, so a hard error on an unexpected
  // ABI would take React Native down with it.
  it("skips an unvendored ABI rather than failing the whole app build", () => {
    const abiGuard = cmake.slice(cmake.indexOf("ANDROID_ABI"));
    expect(abiGuard).toContain("return()");
    expect(abiGuard.slice(0, abiGuard.indexOf("return()"))).not.toContain("FATAL_ERROR");
  });

  it("sets the C++ standard per-target, never globally", () => {
    expect(cmake).toContain("target_compile_features(lodnarb_needle_jni");
    expect(cmake).not.toContain("set(CMAKE_CXX_STANDARD");
  });
});
