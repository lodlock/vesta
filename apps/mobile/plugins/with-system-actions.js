// Expo config plugin for native modules: SystemActionsPackage + LODNARB Widget.
// After `npx expo prebuild`, this plugin copies Kotlin files and Android resources
// into the android/ dir, registers packages, and adds the widget receiver to the manifest.

const {
  withMainActivity,
  withMainApplication,
  withDangerousMod,
  withAndroidManifest,
  withAppBuildGradle,
  withGradleProperties,
} = require("expo/config-plugins");
const fs = require("fs");
const path = require("path");
const { requestedFeature, setFeatureStamp } = require("./build-features");
const { withPublicBuild } = require("./public-build");

// Template drift is a hard error throughout this plugin. Every edit below is
// mandatory for the app to work (a native package that is not registered, a
// dependency that is not declared, a Kotlin source that is not copied), and an
// earlier version only warned when an anchor was missing — producing a build
// that compiled and then failed on the device, far from its cause.
// plugins/__tests__/template-anchors.test.ts runs these edits against the
// template the installed Expo SDK actually ships.

const APP_DEPENDENCIES_OPEN = /dependencies\s*\{/;

/**
 * Adds one line to the first `dependencies {` block of app/build.gradle.
 * @throws when there is no dependencies block to add it to
 */
function addAppDependency(contents, line, what) {
  if (!APP_DEPENDENCIES_OPEN.test(contents)) {
    throw new Error(
      `[with-system-actions] app/build.gradle has no \`dependencies {\` block; cannot declare ${what}. ` +
        "The Expo template changed shape; update plugins/with-system-actions.js.",
    );
  }
  return contents.replace(APP_DEPENDENCIES_OPEN, (m) => `${m}\n${line}`);
}

const SYSTEM_ACTIONS_IMPORT = "import com.postcog.lodnarb.SystemActionsPackage";
const SYSTEM_ACTIONS_ADD = "add(SystemActionsPackage())";
// The Kotlin MainApplication Expo has generated since SDK 52 (still the SDK 58
// shape): `PackageList(this).packages.apply { ... }` inside the ReactHost.
const PACKAGE_LIST_APPLY = /(PackageList\(this\)\.packages\.apply\s*\{)[ \t]*\r?\n/;
const IMPORT_ANCHORS = [
  /(import com\.facebook\.react\.[^\n]*\n)/,
  /(import android\.app\.Application\r?\n)/,
  /(^package [^\n]*\n)/m,
];

/**
 * Registers SystemActionsPackage in MainApplication.kt. Idempotent.
 *
 * SystemActionsPackage is how every LODNARB native module (system actions, MCP,
 * the NPU and router bridges) reaches JavaScript; unregistered, the app starts
 * and then fails on the first NativeModules lookup.
 *
 * @param {string} contents MainApplication.kt
 * @returns {string}
 * @throws when the template no longer has an anchor for either edit
 */
function registerSystemActionsPackage(contents) {
  let out = contents;
  if (!out.includes(SYSTEM_ACTIONS_IMPORT)) {
    const anchor = IMPORT_ANCHORS.find((pattern) => pattern.test(out));
    if (!anchor) {
      throw new Error(
        "[with-system-actions] no import anchor in MainApplication.kt; cannot import SystemActionsPackage."
      );
    }
    out = out.replace(anchor, `$1${SYSTEM_ACTIONS_IMPORT}\n`);
  }
  if (!out.includes(SYSTEM_ACTIONS_ADD)) {
    if (!PACKAGE_LIST_APPLY.test(out)) {
      throw new Error(
        "[with-system-actions] MainApplication.kt has no `PackageList(this).packages.apply {` block; " +
          "SystemActionsPackage cannot be registered and every LODNARB native module would be missing at runtime. " +
          "The Expo template changed shape; update plugins/with-system-actions.js."
      );
    }
    out = out.replace(PACKAGE_LIST_APPLY, `$1\n          ${SYSTEM_ACTIONS_ADD}\n`);
  }
  return out;
}

// Fase 6 (MCP): the native McpHttpServer uses NanoHTTPD as its HTTP transport.
// Add the dependency to the app module's build.gradle (idempotent — skipped if
// already present).
function withNanoHttpd(config) {
  return withAppBuildGradle(config, (cfg) => {
    const dep = `    implementation("org.nanohttpd:nanohttpd:2.3.1")`;
    if (!cfg.modResults.contents.includes("org.nanohttpd:nanohttpd")) {
      cfg.modResults.contents = addAppDependency(cfg.modResults.contents, dep, "NanoHTTPD");
    }
    return cfg;
  });
}

// JVM unit tests for the pure Kotlin logic in native/android (today the assistant invocation
// ownership core, AssistInvocationCore). Copied into app/src/test/java so
// `./gradlew :app:testDebugUnitTest` runs them in EVERY profile, next to the router's tests when
// the router is built in. JUnit is declared here rather than borrowed from the router's block:
// a default build has no router block, and its tests must still compile.
const JUNIT_DEPENDENCY = "junit:junit:4.13.2";

// Which broadcasts restore stored reminders. The same list as in the manifest of the installed
// expo-notifications; `plugins/__tests__/with-system-actions.test.ts` compares them.
const EXPO_NOTIFICATIONS_RECEIVER = "expo.modules.notifications.service.NotificationsService";
const EXPO_NOTIFICATION_EVENT = "expo.modules.notifications.NOTIFICATION_EVENT";
const REMINDER_RESTORE_ACTIONS = [
  "android.intent.action.BOOT_COMPLETED",
  "android.intent.action.REBOOT",
  "android.intent.action.QUICKBOOT_POWERON",
  "com.htc.intent.action.QUICKBOOT_POWERON",
  "android.intent.action.MY_PACKAGE_REPLACED",
];

function withNativeUnitTestDependencies(config) {
  return withAppBuildGradle(config, (cfg) => {
    const dep = `    testImplementation("${JUNIT_DEPENDENCY}")`;
    if (!cfg.modResults.contents.includes(dep.trim())) {
      cfg.modResults.contents = addAppDependency(cfg.modResults.contents, dep, "JUnit for the native unit tests");
    }
    return cfg;
  });
}

// Qualcomm NPU support, off unless explicitly built in.
//
//   LODNARB_ENABLE_NPU=1 npx expo prebuild --platform android --clean
//
// Two halves that must move together: the Maven dependency and the native
// bridge that references it. Neither exists in a default build, so a normal
// prebuild fetches nothing from Qualcomm and cannot fail on an SDK it never
// asked for. See docs/NPU-BACKEND.md for the licensing position — the binaries
// are resolved from Maven at build time and never committed.
//
// The flag is read ONCE per plugin execution, by plugins/build-features.js (the
// only interpreter of LODNARB_* variables), and that one value drives every mod
// below AND the `lodnarb.features.npu` stamp in gradle.properties. Re-reading the
// environment from inside a later mod would be a second interpretation that
// could disagree with the stamp.

// Pinned: the native bridge is written against this exact API surface (read out
// of the AAR, not inferred), so a floating version could silently break it.
const GENIEX_VERSION = "0.6.1";

// The AAR declares minSdkVersion 27, and the manifest merger fails rather than
// warns when the app declares less. So an NPU build raises the floor — but only
// an NPU build: a default APK keeps installing on API 24 devices.
//
// It is raised through `android.minSdkVersion` in gradle.properties, NOT by
// writing into app/build.gradle's defaultConfig. Two reasons, the first of
// which already bit us:
//
//   1. The template's own defaultConfig contains `minSdkVersion
//      rootProject.ext.minSdkVersion`. An injected line lands above it, Groovy
//      takes the LAST assignment, and the override silently evaporates — which
//      is how a build that looked configured still failed the merge at 24.
//   2. This property feeds the `expoLibs` version catalog, which
//      ExpoRootProjectPlugin reads into `rootProject.ext.minSdkVersion`. Every
//      Expo and React Native library module resolves its own minSdk from that
//      same extra, so one lever moves the entire build. A per-module override
//      would leave the libraries at 24 and merge them straight back in.
//
// Raising minSdk is NOT a claim that the NPU works on API 27 — see
// docs/NPU-BACKEND.md. It is the floor at which the AAR can be linked at all;
// the backend still probes at runtime and hands back to llama.cpp on a device
// that cannot actually serve it.
const GENIEX_MIN_SDK = 27;
const MIN_SDK_PROPERTY = "android.minSdkVersion";

// The GenieX AAR ships arm64-v8a and nothing else -- 206 MB of it, with
// libQnnHtpPrepare.so alone at 84 MB. An NPU build therefore targets arm64
// only.
//
// `reactNativeArchitectures` is the lever the React Native template already
// uses, so setting it moves the whole build (app and libraries) instead of a
// per-module abiFilters block the rest of the build would ignore. Without it an
// NPU build still produces armeabi-v7a and x86_64 outputs carrying every
// library except the Qualcomm one -- installable APKs on which the backend can
// only ever decline.
//
// The property is EDITED IN PLACE and restored, rather than added and deleted:
// it is part of the template, and a default build that found it missing would
// fall back to whatever react.gradle defaults to rather than to what the
// template actually says. TEMPLATE_ABIS is that template value, verified
// against the generated android/gradle.properties.
const ABI_PROPERTY = "reactNativeArchitectures";
const NPU_ABIS = "arm64-v8a";
const TEMPLATE_ABIS = "armeabi-v7a,arm64-v8a,x86,x86_64";

// Legacy packaging: REQUIRED, and this is not an inference.
//
// GenieXSdk.init locates its plugins as real files on disk. Decompiled, it does
// exactly this for each of llama_cpp and qairt:
//
//   File(context.applicationInfo.nativeLibraryDir, "libgeniex_plugin_$id.so")
//     .takeIf { it.exists() }
//     ?.let { registerPlugin(it.absolutePath) }
//
// With AGP's modern default (useLegacyPackaging=false, extractNativeLibs=false)
// the .so files stay inside the APK, uncompressed and page-aligned, and are
// never unpacked into nativeLibraryDir. `exists()` is then false, registration
// is skipped, and init reports "Cannot find libgeniex_plugin_qairt.so in
// <dir>" -- a build that packages the entire Qualcomm runtime and cannot use a
// byte of it. Qualcomm's own Android sample sets the flag for the same reason.
//
// Separately, the Hexagon skel libraries (libQnnHtpV81Skel.so and friends) are
// loaded by fastRPC on the DSP side from a filesystem path the QAIRT plugin
// puts in ADSP_LIBRARY_PATH -- its own log line is "Setting ADSP_LIBRARY_PATH
// to {}". A path inside an APK is not something the DSP loader can open. That
// is a second, independent reason to extract; unlike the first it is inferred
// from how fastRPC works rather than read out of GenieX's code, so it is
// recorded here as the weaker of the two claims. The first alone settles it.
//
// Expo's template already owns this switch: `expo.useLegacyPackaging` in
// gradle.properties feeds `packagingOptions { jniLibs { useLegacyPackaging } }`
// in app/build.gradle. So this flips a value the template put there rather than
// injecting a second packagingOptions block -- nothing to parse back out, and
// no chance of two blocks disagreeing.
//
// The cost is real and worth naming: extraction roughly doubles the installed
// footprint of the native libraries (~206 MB extracted, on top of the APK) and
// lengthens install. Only the NPU build pays it.
const LEGACY_PACKAGING_PROPERTY = "expo.useLegacyPackaging";

// Deliberately NOT `tools:overrideLibrary`. That suppresses the merge error
// without changing what gets installed, so the APK would go on claiming API 24
// and land on devices the Qualcomm runtime cannot load — trading a build
// failure for a crash in someone's hand.
//
// Runs in BOTH directions, because android/ is generated but not always
// regenerated from scratch: a non-NPU prebuild over a tree that once had the
// flag set has to take the raised floor back out, or a default build would
// quietly keep it.
function withNpuGradleProperties(config, npu, publicBuild) {
  return withGradleProperties(config, (cfg) => {

    // minSdk is ADDED for an NPU (or music) build and REMOVED otherwise: it is not part of
    // the template, and its absence is what makes ExpoRootProjectPlugin's own
    // default of 24 stand. Check the `lodnarb.music` stamp because Expo runs
    // withGradleProperties mods in reverse plugin order, so with-music-engine
    // has already stamped `lodnarb.music=true` before this mod executes.
    const musicEnabled = cfg.modResults.some(
      (item) => item.type === "property" && item.key === "lodnarb.music" && item.value === "true",
    );
    cfg.modResults = cfg.modResults.filter(
      (item) => !(item.type === "property" && item.key === MIN_SDK_PROPERTY),
    );
    if (npu || musicEnabled) {
      cfg.modResults.push({
        type: "property",
        key: MIN_SDK_PROPERTY,
        value: String(GENIEX_MIN_SDK),
      });
    }

    // These two ARE part of the template, so they are set back to the
    // template's own value rather than deleted. Running in both directions
    // matters: android/ is generated but not always regenerated from scratch,
    // and a default build over a tree that once had LODNARB_ENABLE_NPU=1 must not
    // inherit a single-ABI, library-extracting configuration.
    //
    // A public build uses both values too: it is made for one phone, and
    // compressed libraries keep the download small.
    setProperty(cfg.modResults, ABI_PROPERTY, npu || publicBuild ? NPU_ABIS : TEMPLATE_ABIS);
    setProperty(cfg.modResults, LEGACY_PACKAGING_PROPERTY, npu || publicBuild ? "true" : "false");

    // What this execution applied, recorded in the tree it applied it to. Build
    // provenance and the Gradle report read this, never the environment.
    setFeatureStamp(cfg.modResults, "npu", npu);

    return cfg;
  });
}

/**
 * Sets a gradle property in place, preserving its position in the file.
 *
 * In place, not remove-and-append, so the property stays under the comment the
 * template wrote above it — a `reactNativeArchitectures` that has drifted to the
 * bottom of the file, away from the paragraph explaining it, is how the next
 * person ends up with two of them.
 */
function setProperty(properties, key, value) {
  const existing = properties.find((p) => p.type === "property" && p.key === key);
  if (existing) existing.value = value;
  else properties.push({ type: "property", key, value });
}

function withGenieX(config) {
  const npu = requestedFeature("npu");
  const publicBuild = requestedFeature("publicBuild");
  if (npu && publicBuild) {
    throw new Error(
      "[with-system-actions] LODNARB_PUBLIC_BUILD and LODNARB_ENABLE_NPU are both set. " +
        "A public build must not contain Qualcomm's GenieX.",
    );
  }
  config = withNpuGradleProperties(config, npu, publicBuild);
  config = withPublicBuild(config, publicBuild);

  // The dependency is symmetrical for the same reason: a stale geniex line left
  // by an earlier NPU prebuild would pull the proprietary AAR into a build that
  // never asked for it, and bring the merge failure along with it. The old
  // defaultConfig override is stripped too, wherever it was left behind.
  config = withAppBuildGradle(config, (cfg) => {
    cfg.modResults.contents = cfg.modResults.contents
      .split("\n")
      .filter(
        (line) => !line.includes("geniex-android") && !line.includes("lodnarb-npu-minsdk"),
      )
      .join("\n");
    if (npu) {
      cfg.modResults.contents = addAppDependency(
        cfg.modResults.contents,
        `    implementation("com.qualcomm.qti:geniex-android:${GENIEX_VERSION}")`,
        "the GenieX runtime",
      );
    }
    return cfg;
  });

  // Copy the bridge next to the other Kotlin sources — or take it back out. It
  // lives in native/android-npu/ precisely so the unconditional copy in
  // withSystemActions never picks it up.
  //
  // BOTH DIRECTIONS (docs/BUGS.md #25): a prebuild without the flag over a tree
  // that once had it used to drop the dependency and leave LodnarbNpuModule.kt
  // behind, so the Kotlin compile failed against an AAR no longer on the
  // classpath — and the tree would now also contradict its own `npu=false`
  // stamp. The files removed are exactly the ones this plugin would copy.
  //
  // A missing source directory THROWS rather than warns: the stamp above says
  // the bridge was generated in, and a prebuild that carried on without it
  // would produce a tree that says NPU while containing none.
  config = withDangerousMod(config, [
    "android",
    (cfg) => {
      const srcDir = path.join(cfg.modRequest.projectRoot, "native/android-npu");
      const destDir = path.join(
        cfg.modRequest.platformProjectRoot,
        "app/src/main/java/com/postcog/lodnarb",
      );
      if (!fs.existsSync(srcDir)) {
        if (!npu) return cfg;
        throw new Error(
          "[with-system-actions] LODNARB_ENABLE_NPU is set but native/android-npu is missing",
        );
      }
      const bridgeFiles = fs.readdirSync(srcDir).filter((file) => file.endsWith(".kt"));
      if (!npu) {
        for (const file of bridgeFiles) {
          const target = path.join(destDir, file);
          if (fs.existsSync(target)) fs.rmSync(target, { force: true });
        }
        return cfg;
      }
      fs.mkdirSync(destDir, { recursive: true });
      for (const file of bridgeFiles) {
        fs.copyFileSync(path.join(srcDir, file), path.join(destDir, file));
      }
      console.log(
        `[with-system-actions] NPU enabled: geniex-android:${GENIEX_VERSION} + native bridge`,
      );
      return cfg;
    },
  ]);

  return config;
}

// Assistant invocation ownership (LodnarbAssistInvocations.kt). MainActivity is generated, so its
// lifecycle hooks are injected here rather than edited in android/. Without them the native
// contract is silently inert — every invocation token would stay unbound, and Done could finish
// nothing — so a template this cannot recognise THROWS rather than warns, as the NPU wiring does.
//
// Five hooks, each a one-line forward: onCreate (bind or refuse a new instance, before it is
// ever shown), onNewIntent (singleTask reuse), onUserLeaveHint (the user's own departure),
// onSaveInstanceState (what a recreation may restore) and onDestroy (unbind).
const ASSIST_HOOK_MARKER = "// @lodnarb-assist-invocation-hooks";
const ON_CREATE_ANCHOR = /super\.onCreate\((?:null|savedInstanceState)\);?/;
const CLASS_ANCHOR = /class MainActivity\s*:\s*ReactActivity\(\)\s*\{/;
const HOOKED_METHODS = ["onNewIntent", "onUserLeaveHint", "onSaveInstanceState", "onDestroy"];
// What a hooked MainActivity must contain, each exactly once. Checked after injection AND on an
// already-marked file, so a partial or hand-edited result fails the prebuild instead of
// building with the contract inert.
const REQUIRED_HOOKS = [
  /^import android\.content\.Intent\r?$/m,
  /^import android\.os\.Bundle\r?$/m,
  /super\.onCreate\((?:null|savedInstanceState)\);?\r?\n\s*LodnarbAssistInvocations\.onActivityCreated\(this, savedInstanceState\)/,
  /LodnarbAssistInvocations\.onActivityNewIntent\(this, intent\)/,
  /LodnarbAssistInvocations\.onActivityUserLeaveHint\(this\)/,
  /LodnarbAssistInvocations\.onActivitySaveInstanceState\(this, outState\)/,
  /LodnarbAssistInvocations\.onActivityDestroyed\(this\)/,
];

function verifyAssistInvocationHooks(contents) {
  for (const required of REQUIRED_HOOKS) {
    const count = (contents.match(new RegExp(required.source, required.flags + "g")) ?? []).length;
    if (count !== 1) {
      throw new Error(
        `[with-system-actions] MainActivity has ${count} of ${required.source} (expected 1); ` +
          "the assistant invocation hooks are incomplete",
      );
    }
  }
  return contents;
}

function applyAssistInvocationHooks(contents) {
  if (contents.includes(ASSIST_HOOK_MARKER)) return verifyAssistInvocationHooks(contents);
  if (!ON_CREATE_ANCHOR.test(contents) || !CLASS_ANCHOR.test(contents)) {
    throw new Error(
      "[with-system-actions] MainActivity does not match the expected template; " +
        "the assistant invocation hooks cannot be injected",
    );
  }
  for (const method of HOOKED_METHODS) {
    if (new RegExp(`fun\\s+${method}\\s*\\(`).test(contents)) {
      throw new Error(
        `[with-system-actions] MainActivity already overrides ${method}; ` +
          "merge the assistant invocation hook into it by hand",
      );
    }
  }
  let out = contents.replace(
    ON_CREATE_ANCHOR,
    (m) => `${m}\n    LodnarbAssistInvocations.onActivityCreated(this, savedInstanceState)`,
  );
  // onSaveInstanceState and onActivityCreated need Bundle; the Expo template imports it today.
  for (const cls of ["android.os.Bundle", "android.content.Intent"]) {
    if (!new RegExp(`^import ${cls.replace(/\./g, "\\.")}\\r?$`, "m").test(out)) {
      out = out.replace(/^(package .*\r?\n)/m, `$1\nimport ${cls}\n`);
    }
  }
  out = out.replace(
    CLASS_ANCHOR,
    (m) => `${m}
  ${ASSIST_HOOK_MARKER} (plugins/with-system-actions.js; see LodnarbAssistInvocations.kt)
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    LodnarbAssistInvocations.onActivityNewIntent(this, intent)
  }

  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    LodnarbAssistInvocations.onActivityUserLeaveHint(this)
  }

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    LodnarbAssistInvocations.onActivitySaveInstanceState(this, outState)
  }

  override fun onDestroy() {
    LodnarbAssistInvocations.onActivityDestroyed(this)
    super.onDestroy()
  }
`,
  );
  return verifyAssistInvocationHooks(out);
}

function withAssistInvocationHooks(config) {
  return withMainActivity(config, (cfg) => {
    if (cfg.modResults.language !== "kt") {
      throw new Error("[with-system-actions] expected a Kotlin MainActivity");
    }
    cfg.modResults.contents = applyAssistInvocationHooks(cfg.modResults.contents);
    return cfg;
  });
}

function withSystemActions(config) {
  // Copy Kotlin source files into the generated android project
  config = withDangerousMod(config, [
    "android",
    (config) => {
      const srcDir = path.join(
        config.modRequest.projectRoot,
        "native/android/src/main/java/com/postcog/lodnarb"
      );
      const destDir = path.join(
        config.modRequest.platformProjectRoot,
        "app/src/main/java/com/postcog/lodnarb"
      );

      if (!fs.existsSync(srcDir)) {
        // MainApplication is about to be edited to register SystemActionsPackage;
        // without these sources that registration cannot compile.
        throw new Error(
          `[with-system-actions] native source directory not found: ${srcDir}`
        );
      }

      fs.mkdirSync(destDir, { recursive: true });
      for (const file of fs.readdirSync(srcDir)) {
        if (file.endsWith(".kt") || file.endsWith(".java")) {
          fs.copyFileSync(path.join(srcDir, file), path.join(destDir, file));
        }
      }

      // Copy the JVM unit tests (see withNativeUnitTestDependencies).
      const testSrcDir = path.join(config.modRequest.projectRoot, "native/android/test");
      if (fs.existsSync(testSrcDir)) {
        const testDestDir = path.join(
          config.modRequest.platformProjectRoot,
          "app/src/test/java/com/postcog/lodnarb"
        );
        fs.mkdirSync(testDestDir, { recursive: true });
        for (const file of fs.readdirSync(testSrcDir)) {
          if (file.endsWith(".kt")) {
            fs.copyFileSync(path.join(testSrcDir, file), path.join(testDestDir, file));
          }
        }
      }

      // Copy Android resource files (widget layout, drawables, values, xml)
      const resSrcDir = path.join(
        config.modRequest.projectRoot,
        "native/android/src/main/res"
      );
      const resDestDir = path.join(
        config.modRequest.platformProjectRoot,
        "app/src/main/res"
      );

      if (fs.existsSync(resSrcDir)) {
        for (const subDir of fs.readdirSync(resSrcDir)) {
          const srcSubDir = path.join(resSrcDir, subDir);
          const destSubDir = path.join(resDestDir, subDir);
          if (fs.statSync(srcSubDir).isDirectory()) {
            fs.mkdirSync(destSubDir, { recursive: true });
            for (const file of fs.readdirSync(srcSubDir)) {
              fs.copyFileSync(
                path.join(srcSubDir, file),
                path.join(destSubDir, file)
              );
            }
          }
        }
      }

      return config;
    },
  ]);

  // Register the package in MainApplication
  config = withMainApplication(config, (config) => {
    if (config.modResults.language !== "kt") {
      throw new Error(
        `[with-system-actions] expects a Kotlin MainApplication, got ${config.modResults.language}.`
      );
    }
    config.modResults.contents = registerSystemActionsPackage(config.modResults.contents);
    return config;
  });

  // Register the LODNARB Widget receiver in AndroidManifest.xml
  config = withAndroidManifest(config, (config) => {
    const mainApplication = config.modResults.manifest.application[0];
    const manifestRoot = config.modResults.manifest;
    manifestRoot.$ = { ...manifestRoot.$, "xmlns:tools": "http://schemas.android.com/tools" };

    // Opt-in Android backup (brief 046): LodnarbBackupAgent checks the user's switch
    // directly in SharedPreferences without starting React Native or opening lodnarb.db.
    // Cloud backup is OFF by default; when off, onFullBackup() writes nothing.
    const existingReplace = (mainApplication.$?.["tools:replace"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const backupAttrs = [
      "android:allowBackup",
      "android:backupAgent",
      "android:fullBackupOnly",
      "android:fullBackupContent",
      "android:dataExtractionRules",
    ];
    for (const attr of backupAttrs) {
      if (!existingReplace.includes(attr)) existingReplace.push(attr);
    }
    mainApplication.$ = {
      ...mainApplication.$,
      "android:allowBackup": "true",
      "android:backupAgent": ".LodnarbBackupAgent",
      "android:fullBackupOnly": "true",
      "android:fullBackupContent": "@xml/lodnarb_backup_rules",
      "android:dataExtractionRules": "@xml/lodnarb_data_extraction_rules",
      "tools:replace": existingReplace.join(","),
    };

    if (!mainApplication.receiver) {
      mainApplication.receiver = [];
    }

    // Register widget activities (transparent overlays)
    if (!mainApplication.activity) {
      mainApplication.activity = [];
    }

    // Quick chat dialog (floating input over home screen)
    const hasQuickChat = mainApplication.activity.some(
      (a) => a.$?.["android:name"] === ".LodnarbQuickChatActivity"
    );
    if (!hasQuickChat) {
      mainApplication.activity.push({
        $: {
          "android:name": ".LodnarbQuickChatActivity",
          "android:theme": "@android:style/Theme.Translucent.NoTitleBar",
          "android:exported": "false",
          "android:excludeFromRecents": "true",
          "android:taskAffinity": "",
          "android:windowSoftInputMode": "adjustResize",
        },
      });
    }

    // Voice input activity — also LODNARB's ASSISTANT entry point.
    //
    // Handling ACTION_ASSIST is what makes the package a ROLE_ASSISTANT
    // candidate: the system's role controller probes for exactly two things,
    // a VoiceInteractionService and an ACTION_ASSIST activity, and before this
    // LODNARB declared neither (this activity had no intent filter at all and
    // was not exported), so it never appeared under Digital assistant app.
    //
    // ACTION_ASSIST rather than a VoiceInteractionService, deliberately — see
    // ADR-020. The short version: a VoiceInteractionService must name an
    // `android:recognitionService` in its metadata, and the platform points
    // Settings.Secure.VOICE_RECOGNITION_SERVICE at it when the assistant is
    // selected. LODNARB ships no recognizer on purpose (it delegates to whatever
    // the user chose, e.g. FUTO), so it has nothing honest to name there, and
    // claiming one would risk taking dictation away from other apps. The
    // activity route also means no always-running bound service, which fits an
    // assistant that is only ever invoked explicitly.
    //
    // CATEGORY_DEFAULT is required for the bare `new Intent(ACTION_ASSIST)`
    // the system fires to resolve here; exported must be true for the system
    // to launch it at all.
    //
    // This entry is REWRITTEN rather than skipped-if-present. android/ is
    // generated but not always regenerated from scratch — a prebuild over an
    // existing directory finds the activity already there, and a
    // skip-if-present check would silently keep whatever shape it had, which
    // is precisely how a rebuild would end up without the assist filter and
    // LODNARB would stay missing from the assistant list.
    const voiceActivity = {
      $: {
        "android:name": ".LodnarbVoiceActivity",
        "android:theme": "@android:style/Theme.Translucent.NoTitleBar",
        "android:exported": "true",
        "android:excludeFromRecents": "true",
        "android:taskAffinity": "",
      },
      "intent-filter": [
        {
          action: [
            { $: { "android:name": "android.intent.action.ASSIST" } },
            { $: { "android:name": "android.intent.action.VOICE_COMMAND" } },
          ],
          category: [
            { $: { "android:name": "android.intent.category.DEFAULT" } },
          ],
        },
      ],
    };
    const voiceIndex = mainApplication.activity.findIndex(
      (a) => a.$?.["android:name"] === ".LodnarbVoiceActivity"
    );
    if (voiceIndex >= 0) {
      mainApplication.activity[voiceIndex] = voiceActivity;
    } else {
      mainApplication.activity.push(voiceActivity);
    }

    const hasWidget = mainApplication.receiver.some(
      (r) => r.$?.["android:name"] === ".LodnarbWidgetProvider"
    );

    if (!hasWidget) {
      mainApplication.receiver.push({
        $: {
          "android:name": ".LodnarbWidgetProvider",
          "android:exported": "true",
          "android:label": "@string/widget_label",
        },
        "intent-filter": [
          {
            action: [
              {
                $: {
                  "android:name": "android.appwidget.action.APPWIDGET_UPDATE",
                },
              },
            ],
          },
        ],
        "meta-data": [
          {
            $: {
              "android:name": "android.appwidget.provider",
              "android:resource": "@xml/lodnarb_widget_info",
            },
          },
        ],
      });
    }

    // Reminders after a restart or an app update: LODNARB's receiver takes the restore broadcasts
    // from expo-notifications, shows what came due meanwhile and then runs the library's own
    // restore (ReminderRestoreReceiver.kt). The library's receiver keeps every other event;
    // `tools:node="replace"` is what removes the restore actions from it, so that exactly one
    // receiver handles them.
    const manifest = config.modResults.manifest;
    manifest.$ = { ...manifest.$, "xmlns:tools": "http://schemas.android.com/tools" };
    const setReceiver = (name, extra, actions) => {
      const entry = {
        $: { "android:name": name, "android:enabled": "true", "android:exported": "false", ...extra },
        "intent-filter": [
          {
            $: { "android:priority": "-1" },
            action: actions.map((action) => ({ $: { "android:name": action } })),
          },
        ],
      };
      mainApplication.receiver = [
        ...mainApplication.receiver.filter((r) => r.$?.["android:name"] !== name),
        entry,
      ];
    };
    setReceiver(EXPO_NOTIFICATIONS_RECEIVER, { "tools:node": "replace" }, [EXPO_NOTIFICATION_EVENT]);
    setReceiver(".ReminderRestoreReceiver", {}, REMINDER_RESTORE_ACTIONS);

    // LODNARB's own FileProvider, for the diagnostics report.
    //
    // The full report leaves the device as a file through the share sheet
    // rather than as a clipboard string — 3.38 MB through
    // ClipboardManager.setPrimaryClip is a Binder transaction the kernel
    // refuses, fatally. ACTION_SEND needs a content:// URI, and a content://
    // URI needs a provider.
    //
    // A SEPARATE authority from expo-file-system's `.FileSystemFileProvider`,
    // which declares <files-path> and <cache-path> both rooted at "." — the
    // entire private storage, models and database included. Reusing it would
    // mean sharing a diagnostics file through a provider that can address
    // everything the app owns. This one can address one cache subdirectory
    // (see native/android/src/main/res/xml/lodnarb_file_paths.xml).
    //
    // exported=false with grantUriPermissions=true is the required pairing:
    // nothing may query the provider on its own, and a recipient named in an
    // ACTION_SEND grant may read exactly the URI it was handed.
    //
    // REWRITTEN rather than skipped-if-present, for the same reason as
    // LodnarbVoiceActivity above: android/ is generated but not always
    // regenerated from scratch, and a skip-if-present check would preserve
    // whatever shape an older prebuild left behind.
    if (!mainApplication.provider) {
      mainApplication.provider = [];
    }
    const fileProvider = {
      $: {
        "android:name": "androidx.core.content.FileProvider",
        "android:authorities": "${applicationId}.fileprovider",
        "android:exported": "false",
        "android:grantUriPermissions": "true",
      },
      "meta-data": [
        {
          $: {
            "android:name": "android.support.FILE_PROVIDER_PATHS",
            "android:resource": "@xml/lodnarb_file_paths",
          },
        },
      ],
    };
    const providerIndex = mainApplication.provider.findIndex(
      (p) => p.$?.["android:authorities"] === "${applicationId}.fileprovider"
    );
    if (providerIndex >= 0) {
      mainApplication.provider[providerIndex] = fileProvider;
    } else {
      mainApplication.provider.push(fileProvider);
    }

    // Register LodnarbService (foreground service) in manifest
    if (!mainApplication.service) {
      mainApplication.service = [];
    }

    const hasService = mainApplication.service.some(
      (s) => s.$?.["android:name"] === ".LodnarbService"
    );
    if (!hasService) {
      mainApplication.service.push({
        $: {
          "android:name": ".LodnarbService",
          "android:foregroundServiceType": "specialUse",
          "android:exported": "false",
        },
        property: [
          {
            $: {
              "android:name": "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE",
              "android:value": "Keeps AI model loaded in memory for offline inference",
            },
          },
        ],
      });
    }

    return config;
  });

  config = withAssistInvocationHooks(config);
  config = withNanoHttpd(config);
  config = withNativeUnitTestDependencies(config);
  config = withGenieX(config);

  return config;
}

module.exports = withSystemActions;
// The facts this plugin writes, exported so plugins/build-features.js verifies
// a generated tree against the SAME values rather than a copy of them.
module.exports.GENIEX_VERSION = GENIEX_VERSION;
module.exports.GENIEX_MIN_SDK = GENIEX_MIN_SDK;
module.exports.MIN_SDK_PROPERTY = MIN_SDK_PROPERTY;
module.exports.ABI_PROPERTY = ABI_PROPERTY;
module.exports.NPU_ABIS = NPU_ABIS;
module.exports.TEMPLATE_ABIS = TEMPLATE_ABIS;
module.exports.LEGACY_PACKAGING_PROPERTY = LEGACY_PACKAGING_PROPERTY;
module.exports.registerSystemActionsPackage = registerSystemActionsPackage;
module.exports.addAppDependency = addAppDependency;
module.exports.applyAssistInvocationHooks = applyAssistInvocationHooks;
module.exports.JUNIT_DEPENDENCY = JUNIT_DEPENDENCY;
