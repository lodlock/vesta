// Expo config plugin: the Needle router-service feasibility spike.
//
//   LODNARB_ENABLE_ROUTER=1 npx expo prebuild --platform android --clean
//
// Off by default, and structurally so — a default build compiles no C++, links
// no Needle archive, declares no :router service and carries none of the Kotlin.
// This follows the pattern with-system-actions.js already uses for the Qualcomm
// NPU lane, for the same two reasons: the vendor binaries are not in the
// repository, and a spike must not change what an ordinary build produces.
//
// WHAT IT WIRES UP
//
//   1. Kotlin  — native/android-router/*.kt into the generated source tree,
//                next to the existing com.postcog.lodnarb classes.
//   2. AIDL    — native/android-router/aidl/** into app/src/main/aidl/, plus
//                `buildFeatures { aidl true }`, because AGP 8 defaults AIDL OFF
//                and the interface would otherwise never be generated.
//   3. C++     — needle_jni.cpp and CMakeLists.txt into app/src/main/cpp/, plus
//                an externalNativeBuild block pointing at them.
//   4. Maven  — com.google.ai.edge.litertlm:litertlm-android, the FunctionGemma
//                runtime, plus the JUnit/org.json test deps for the router's own
//                JVM unit tests. All inside the fenced block, so a default build
//                resolves none of them.
//   5. Manifest— <service android:name=".LodnarbRouterService"
//                         android:process=":router" android:exported="false"/>
//                The android:process attribute is the entire point of the spike:
//                it is what puts Needle in a different Linux process from LODNARB.
//
// EVERY STEP RUNS IN BOTH DIRECTIONS. android/ is generated but not always
// regenerated from scratch, so a prebuild WITHOUT the flag over a tree that
// once had it must take all of this back out. Leaving a stale .kt behind would
// not merely be untidy — it would reference AIDL classes that are no longer
// generated, and a default build would stop compiling.
//
// The vendor drop (libneedle.a, needle.h) is NOT copied here. CMake reads it
// from native/needle/android-arm64/ in place and fails with instructions if it
// is absent. See scripts/needle/fetch-needle-android.py.

/* eslint-disable @typescript-eslint/no-require-imports */

const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties,
} = require("expo/config-plugins");
const fs = require("fs");
const path = require("path");
const { flagEnabled, requestedFeature, setFeatureStamp } = require("./build-features");

/** Fences the Gradle block so it can be replaced or removed, never duplicated. */
const BLOCK_START = "// >>> lodnarb needle router (plugins/with-needle-router.js) >>>";
const BLOCK_END = "// <<< lodnarb needle router <<<";

/**
 * The Kotlin this plugin owns. Named explicitly so removal is exact.
 *
 * A file added to `native/android-router/` and NOT listed here is never copied,
 * so the build fails on a missing symbol — and, worse, is never cleaned up, so a
 * later default build carries it. `__tests__/with-needle-router.test.ts` asserts
 * this list against the directory's actual contents for exactly that reason.
 */
const KOTLIN_FILES = [
  "FunctionGemmaDecision.kt",
  "FunctionGemmaNative.kt",
  "NeedleNative.kt",
  "RouterArtifactGuard.kt",
  "RouterEngineAvailability.kt",
  "RouterEngines.kt",
  "RouterHostControl.kt",
  "RouterProcessStats.kt",
  "RouterResultCodes.kt",
  "RouterTemporalContext.kt",
  "LodnarbRouterService.kt",
  "LodnarbRouterModule.kt",
];

/**
 * JVM unit tests for the router's pure logic, copied into `app/src/test/java`.
 *
 * They exist because the two things most worth testing in this lane cannot be
 * reached from the app: `LodnarbRouterService` extends android.app.Service and
 * `FunctionGemmaNative` owns a native runtime. What CAN be tested — which engine
 * answers an availability question, and what an engine's output is allowed to turn
 * into — is exactly the part that decides whether a real alarm gets armed, so it
 * was written as plain objects with no Android dependency and these run against
 * them with `./gradlew :app:testDebugUnitTest`.
 *
 * Same removal rule as the Kotlin above: listed by name, so a test file added and
 * not listed is never copied and never cleaned up.
 */
const TEST_KOTLIN_FILES = [
  "FunctionGemmaDecisionTest.kt",
  "RouterArtifactGuardTest.kt",
  "RouterEngineAvailabilityTest.kt",
  "RouterHostCoreTest.kt",
  "RouterResultCodesTest.kt",
  "RouterSha256Test.kt",
  "RouterTemporalContextTest.kt",
];

const AIDL_PACKAGE_DIR = path.join("com", "postcog", "lodnarb");
const AIDL_FILES = ["ILodnarbRouter.aidl", "ILodnarbRouterCallback.aidl"];

/**
 * C++ sources, as paths RELATIVE TO the cpp root, because the layout matters.
 *
 * needle_jni.cpp MUST land in a subdirectory. ReactNative-application.cmake
 * globs `*.cpp` in the app's cpp directory and treats whatever it finds as a
 * custom OnLoad.cpp, compiling it into libappmodules.so in place of React
 * Native's own New Architecture entry point. A flat needle_jni.cpp would
 * therefore be mistaken for that entry point. The source tree mirrors this
 * layout exactly so the mapping is visible rather than encoded here.
 */
const CPP_FILES = ["CMakeLists.txt", path.join("needle", "needle_jni.cpp")];

const SERVICE_NAME = ".LodnarbRouterService";
const ROUTER_PROCESS = ":router";

/**
 * Whether the flag is set in this process. Kept for the tests; the plugin
 * itself reads it once, in withNeedleRouter, through plugins/build-features.js.
 */
function routerEnabled() {
  return flagEnabled(process.env, "router");
}

/**
 * The appended Gradle block.
 *
 * A SECOND `android { }` block rather than a regex into the generated
 * defaultConfig. Gradle's Groovy DSL is additive — re-opening `android { }`
 * later in the same file merges — and that matters here for a reason the NPU
 * plugin learned the hard way with minSdkVersion: an injected line inside a
 * block that the template also writes to is a race between two assignments,
 * and the last one wins silently. Appending cannot collide with anything
 * prebuild generates.
 *
 * THE CMAKE PATH IS REACT NATIVE'S SLOT, AND WE ARE BORROWING IT.
 *
 * An app module has exactly one `externalNativeBuild.cmake.path`. React
 * Native's Gradle plugin claims it in AGP's finalizeDsl, but only if nobody
 * else has:
 *
 *     if (ext.externalNativeBuild.cmake.path == null) { ...default-app-setup... }
 *
 * Setting it here means React Native does NOT install its own, so
 * libappmodules.so — OnLoad.cpp, generated autolinking, app codegen, the New
 * Architecture TurboModule provider — is never built. DefaultSoLoader catches
 * the resulting UnsatisfiedLinkError and ignores it, so the app launches and
 * then dies on the first TurboModuleRegistry.getEnforcing("PlatformConstants").
 * That happened on a device: splash, then SIGABRT in the MAIN process, before
 * the router was reached.
 *
 * The obligation that comes with taking the slot is discharged in
 * native/android-router/cpp/CMakeLists.txt, which is `project(appmodules)` and
 * includes ReactNative-application.cmake before adding anything of ours.
 *
 * WHAT IS DELIBERATELY *NOT* SET HERE
 *
 *   cppFlags '-std=c++17'        — defaultConfig cppFlags apply to EVERY target,
 *                                  including React Native's, which compile with
 *                                  -std=c++20. The standard is set per-target in
 *                                  our CMakeLists instead.
 *   -DANDROID_STL=c++_shared     — React Native adds exactly this itself when no
 *                                  ANDROID_STL argument is present. Pre-empting
 *                                  it is a deviation with no benefit.
 *   version '3.22.1'             — a stock React Native app does not pin one, and
 *                                  this build is now a stock React Native app
 *                                  build with one extra library in it.
 *
 * Only NEEDLE_VENDOR_DIR is added, and it is additive: AGP's `arguments(...)`
 * appends, and React Native's own arguments are added later, each guarded by
 * its own "is it already there" check.
 *
 * @param {string} [vendorRelativeDir] vendor directory relative to apps/mobile;
 *   Gradle resolves it against `projectRoot`, so no absolute path is generated
 * @returns {string}
 */
/**
 * The LiteRT-LM Android runtime, pinned.
 *
 * WHY THIS VERSION AND NOT THE NEWEST
 *
 * Every `litertlm-android` from 0.9.0 onward is published with Kotlin metadata
 * 2.3.0 or 2.4.0. This app's Kotlin compiler is 2.1.0, which reads metadata up to
 * 2.2.0, so compiling against a newer one fails outright in
 * `:app:compileDebugKotlin` with "was compiled with an incompatible version of
 * Kotlin" — not at runtime, and not silently. 0.9.0-beta is the newest published
 * build carrying BOTH metadata 2.2.0 and the tool-call API this lane requires
 * (`ConversationConfig.automaticToolCalling`, `OpenApiTool`, `ToolCall`); 0.8.0
 * has the readable metadata but only the older reflection-based tool surface,
 * which executes tools instead of returning them and is therefore unusable for a
 * host that must only ever propose.
 *
 * Moving this pin forward means moving the app's Kotlin version first, which is a
 * decision about the whole build rather than about the router.
 *
 * Pinned rather than floating for the same reason `with-system-actions.js` pins
 * GenieX: the adapter is written against an API surface read out of the AAR, so a
 * floating version could change it silently.
 *
 * The AAR carries `liblitertlm_jni.so` for arm64-v8a and x86_64 only. Other ABIs
 * package no library, `NativeLibraryLoader.load()` fails there, and
 * `FunctionGemmaNative` reports it — which is why availability is per engine and
 * per device rather than a build fact.
 */
const LITERTLM_VERSION = "0.9.0-beta";

/**
 * Deps for the JVM unit tests the router lane ships.
 *
 * org.json is there because Android's `android.jar` stubs it for unit tests —
 * every method throws "not mocked" — and `FunctionGemmaDecision` builds real
 * JSONObjects. A real implementation on the test classpath is the standard fix and
 * keeps the tests exercising the same code the device runs, rather than a mock of
 * it.
 */
const TEST_DEPENDENCIES = ["junit:junit:4.13.2", "org.json:json:20240303"];

/**
 * Deps for the ON-DEVICE check.
 *
 * The JVM tests above cover the rules; they cannot cover the one claim that
 * matters most — that a `.litertlm` actually opens and produces a routing decision
 * on a real device, through the real Binder boundary, in the real `:router`
 * process. Nothing off-device can answer that, and "it compiled" is not an answer.
 * So there is an instrumentation test, and this is what it needs.
 *
 * `androidx.test.runner.AndroidJUnitRunner` is set in the fenced Gradle block
 * rather than assumed: the Expo/React Native template writes no
 * testInstrumentationRunner at all.
 */
const ANDROID_TEST_DEPENDENCIES = [
  "androidx.test:runner:1.6.2",
  "androidx.test:rules:1.6.1",
  "androidx.test.ext:junit:1.2.1",
];

const ANDROID_TEST_KOTLIN_FILES = ["RouterEngineDeviceTest.kt"];

const VENDOR_RELATIVE_DIR = "native/needle/android-arm64";

function gradleBlock(vendorRelativeDir = VENDOR_RELATIVE_DIR) {
  if (path.isAbsolute(vendorRelativeDir) || /^[A-Za-z]:/.test(vendorRelativeDir)) {
    throw new Error(
      `[with-needle-router] the Needle vendor directory must be relative to apps/mobile, got ${vendorRelativeDir}`,
    );
  }
  // Resolved by Gradle at configuration time from the template's `projectRoot`
  // (apps/mobile), so prebuild writes no absolute path into the generated tree.
  // Forward slashes on both halves: CMake reads the value, and a Windows
  // projectRoot arrives with backslashes.
  const rel = vendorRelativeDir.replace(/\\/g, "/");
  const vendorExpr = "${new File(projectRoot, '" + rel + "').absolutePath.replace('\\\\', '/')}";
  return [
    BLOCK_START,
    "// Generated by apps/mobile/plugins/with-needle-router.js — do not edit here.",
    "// Present only in a LODNARB_ENABLE_ROUTER=1 build.",
    "//",
    "// src/main/cpp/CMakeLists.txt is `project(appmodules)` and includes React",
    "// Native's ReactNative-application.cmake. Pointing this at anything that",
    "// does not do both stops libappmodules.so being built, and the app dies at",
    "// runtime on a missing PlatformConstants TurboModule.",
    "android {",
    "    buildFeatures {",
    "        // AGP 8 defaults this to false; ILodnarbRouter would never be generated.",
    "        aidl true",
    "    }",
    "    defaultConfig {",
    "        // The template writes none, so there is no assignment to race with.",
    "        testInstrumentationRunner 'androidx.test.runner.AndroidJUnitRunner'",
    "        externalNativeBuild {",
    "            cmake {",
    '                arguments "-DNEEDLE_VENDOR_DIR=' + vendorExpr + '"',
    "            }",
    "        }",
    "    }",
    "    externalNativeBuild {",
    "        cmake {",
    "            path file('src/main/cpp/CMakeLists.txt')",
    "        }",
    "    }",
    "}",
    "",
    "// The FunctionGemma runtime. A SECOND dependencies block, appended: Gradle's",
    "// Groovy DSL merges re-opened blocks, so this cannot collide with the one",
    "// prebuild generates, and removing the fenced region removes the dependency",
    "// whole rather than leaving a line behind in a default build.",
    "dependencies {",
    "    implementation 'com.google.ai.edge.litertlm:litertlm-android:" + LITERTLM_VERSION + "'",
    ...TEST_DEPENDENCIES.map((dep) => "    testImplementation '" + dep + "'"),
    ...ANDROID_TEST_DEPENDENCIES.map((dep) => "    androidTestImplementation '" + dep + "'"),
    "}",
    BLOCK_END,
    "",
  ].join("\n");
}

/**
 * Puts the block in exactly once, or takes it out.
 *
 * Same shape as with-build-number.js's injector, including the half-a-block
 * check: a start marker with no end is a file someone edited by hand, and
 * guessing where the block ended would be guessing at generated Groovy.
 *
 * @param {string} contents build.gradle
 * @param {string|null} block the block to install, or null to remove
 * @returns {string}
 */
function injectGradleBlock(contents, block) {
  const start = contents.indexOf(BLOCK_START);
  if (start !== -1) {
    const end = contents.indexOf(BLOCK_END, start);
    if (end === -1) {
      throw new Error(
        "android/app/build.gradle contains the start of the LODNARB needle-router block but not its end. " +
          "Re-run `npx expo prebuild --platform android --clean`.",
      );
    }
    const after = contents.slice(end + BLOCK_END.length).replace(/^\r?\n/, "");
    const before = contents.slice(0, start);
    if (block === null) {
      return before.replace(/\n+$/, "\n") + after;
    }
    return before + block + after;
  }
  if (block === null) return contents;
  const separator = contents.endsWith("\n") ? "\n" : "\n\n";
  return contents + separator + block;
}

function copyInto(srcFile, destFile) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.copyFileSync(srcFile, destFile);
}

function removeIfPresent(target) {
  if (fs.existsSync(target)) fs.rmSync(target, { force: true, recursive: true });
}

/**
 * Removes `dir` and then any ancestor up to (not including) `stopAt` that this
 * left empty.
 *
 * The router owns whole source sets — `app/src/test` and `app/src/androidTest`
 * exist only because this plugin created them, and the React Native template
 * writes neither. Deleting only the package directory leaves `src/test/java`
 * behind, which is the sort of residue that makes "is this tree a default build?"
 * a question you have to answer by reading rather than by looking.
 *
 * Empty-only, and never past `stopAt`: a directory someone else put something in
 * is not ours to remove.
 */
function removeEmptyUpTo(dir, stopAt) {
  removeIfPresent(dir);
  let current = path.dirname(dir);
  while (current.startsWith(stopAt) && current !== stopAt) {
    if (!fs.existsSync(current)) {
      current = path.dirname(current);
      continue;
    }
    if (fs.readdirSync(current).length > 0) return;
    fs.rmSync(current, { recursive: true, force: true });
    current = path.dirname(current);
  }
}

/** Copies (or removes) the Kotlin, AIDL and C++ sources. */
function withRouterSources(config, enabled) {
  return withDangerousMod(config, [
    "android",
    (cfg) => {
      const srcDir = path.join(cfg.modRequest.projectRoot, "native/android-router");
      const androidRoot = cfg.modRequest.platformProjectRoot;

      const kotlinDest = path.join(androidRoot, "app/src/main/java/com/postcog/lodnarb");
      const testDest = path.join(androidRoot, "app/src/test/java/com/postcog/lodnarb");
      const androidTestDest = path.join(androidRoot, "app/src/androidTest/java/com/postcog/lodnarb");
      const aidlDest = path.join(androidRoot, "app/src/main/aidl", AIDL_PACKAGE_DIR);
      const cppDest = path.join(androidRoot, "app/src/main/cpp");

      if (!enabled) {
        // Symmetric removal. A stale LodnarbRouterService.kt references the AIDL
        // stubs that are no longer generated, so leaving it behind does not
        // merely clutter the tree — it breaks a build that never asked for any
        // of this.
        for (const file of KOTLIN_FILES) removeIfPresent(path.join(kotlinDest, file));
        // The tests go too, and so does the directory: a leftover test referencing
        // classes that are no longer compiled would break `testDebugUnitTest` in a
        // build that never asked for the router.
        const sourceSets = path.join(androidRoot, "app/src");
        for (const file of TEST_KOTLIN_FILES) removeIfPresent(path.join(testDest, file));
        removeEmptyUpTo(testDest, sourceSets);
        for (const file of ANDROID_TEST_KOTLIN_FILES) {
          removeIfPresent(path.join(androidTestDest, file));
        }
        removeEmptyUpTo(androidTestDest, sourceSets);
        for (const file of AIDL_FILES) removeIfPresent(path.join(aidlDest, file));
        for (const file of CPP_FILES) removeIfPresent(path.join(cppDest, file));
        // The subdirectory too, or an empty needle/ survives every later build.
        removeIfPresent(path.join(cppDest, "needle"));
        return cfg;
      }

      // Throws rather than warns: `lodnarb.features.router=true` is stamped from
      // the same value, and a tree that says Router while containing none of it
      // is the failure stamping exists to make impossible.
      if (!fs.existsSync(srcDir)) {
        throw new Error(
          "[with-needle-router] LODNARB_ENABLE_ROUTER is set but native/android-router is missing",
        );
      }

      for (const file of KOTLIN_FILES) {
        copyInto(path.join(srcDir, file), path.join(kotlinDest, file));
      }
      for (const file of TEST_KOTLIN_FILES) {
        copyInto(path.join(srcDir, "test", file), path.join(testDest, file));
      }
      for (const file of ANDROID_TEST_KOTLIN_FILES) {
        copyInto(path.join(srcDir, "androidTest", file), path.join(androidTestDest, file));
      }
      for (const file of AIDL_FILES) {
        copyInto(path.join(srcDir, "aidl", AIDL_PACKAGE_DIR, file), path.join(aidlDest, file));
      }
      // Source mirrors destination (native/android-router/cpp/** →
      // app/src/main/cpp/**), so needle/needle_jni.cpp stays in its
      // subdirectory and RN's *.cpp OnLoad glob does not pick it up.
      for (const file of CPP_FILES) {
        copyInto(path.join(srcDir, "cpp", file), path.join(cppDest, file));
      }

      const vendorDir = path.join(cfg.modRequest.projectRoot, VENDOR_RELATIVE_DIR);
      if (!fs.existsSync(path.join(vendorDir, "libneedle.a"))) {
        // A warning, not a throw: prebuild should still finish so the developer
        // can read this and fix it. CMake fails the actual build with the same
        // instruction, so nothing can silently produce a routerless APK that
        // claims otherwise.
        console.warn(
          "[with-needle-router] libneedle.a not found under native/needle/android-arm64 — " +
            "run `python scripts/needle/fetch-needle-android.py` before building",
        );
      }

      console.log("[with-needle-router] router spike enabled: :router service + Needle JNI");
      return cfg;
    },
  ]);
}

/** Adds or removes the externalNativeBuild / AIDL Gradle block. */
function withRouterGradle(config, enabled) {
  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== "groovy") {
      throw new Error(
        `with-needle-router expects a Groovy app/build.gradle, got ${cfg.modResults.language}.`,
      );
    }
    cfg.modResults.contents = injectGradleBlock(
      cfg.modResults.contents,
      enabled ? gradleBlock() : null,
    );
    return cfg;
  });
}

/**
 * Declares (or withdraws) the :router service.
 *
 * REWRITTEN rather than skipped-if-present, for the reason with-system-actions
 * records for LodnarbVoiceActivity: android/ is generated but not always
 * regenerated from scratch, and a skip-if-present check would preserve whatever
 * shape an older prebuild left behind — including, here, a service entry that
 * had lost its android:process attribute and would therefore quietly run
 * Needle inside LODNARB's main process. That failure would look like success
 * until the memory numbers were read.
 */
function withRouterService(config, enabled) {
  return withAndroidManifest(config, (cfg) => {
    const application = cfg.modResults.manifest.application[0];
    if (!application.service) application.service = [];

    const index = application.service.findIndex(
      (s) => s.$?.["android:name"] === SERVICE_NAME,
    );

    if (!enabled) {
      if (index >= 0) application.service.splice(index, 1);
      return cfg;
    }

    const entry = {
      $: {
        "android:name": SERVICE_NAME,
        // The one attribute this whole spike exists to exercise.
        "android:process": ROUTER_PROCESS,
        // Not isolatedProcess: an isolated process has no access to the app's
        // own files, and the router must read a .cact out of app storage. A
        // separate Linux process is the requirement; a sandboxed one is not.
        "android:exported": "false",
      },
    };

    if (index >= 0) application.service[index] = entry;
    else application.service.push(entry);

    return cfg;
  });
}

/**
 * Records what this execution applied as `lodnarb.features.router` in the
 * generated gradle.properties — true or false, never omitted, so a tree that
 * predates stamping is the only one that says nothing. See
 * plugins/build-features.js.
 */
function withRouterStamp(config, enabled) {
  return withGradleProperties(config, (cfg) => {
    setFeatureStamp(cfg.modResults, "router", enabled);
    return cfg;
  });
}

function withNeedleRouter(config) {
  // ONE read of the flag for the whole execution: the sources, the Gradle
  // block, the manifest entry and the stamp all follow this value.
  const enabled = requestedFeature("router");
  config = withRouterSources(config, enabled);
  config = withRouterGradle(config, enabled);
  config = withRouterService(config, enabled);
  config = withRouterStamp(config, enabled);
  return config;
}

module.exports = withNeedleRouter;
// Exported for the unit tests.
module.exports.injectGradleBlock = injectGradleBlock;
module.exports.gradleBlock = gradleBlock;
module.exports.VENDOR_RELATIVE_DIR = VENDOR_RELATIVE_DIR;
module.exports.routerEnabled = routerEnabled;
module.exports.BLOCK_START = BLOCK_START;
module.exports.BLOCK_END = BLOCK_END;
module.exports.KOTLIN_FILES = KOTLIN_FILES;
module.exports.TEST_KOTLIN_FILES = TEST_KOTLIN_FILES;
module.exports.ANDROID_TEST_KOTLIN_FILES = ANDROID_TEST_KOTLIN_FILES;
module.exports.ANDROID_TEST_DEPENDENCIES = ANDROID_TEST_DEPENDENCIES;
module.exports.LITERTLM_VERSION = LITERTLM_VERSION;
module.exports.TEST_DEPENDENCIES = TEST_DEPENDENCIES;
module.exports.AIDL_FILES = AIDL_FILES;
module.exports.CPP_FILES = CPP_FILES;
module.exports.SERVICE_NAME = SERVICE_NAME;
module.exports.ROUTER_PROCESS = ROUTER_PROCESS;
