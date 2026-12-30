// Expo config plugin: the optional YuE2 music engine AAR (built by YuE2-Android tools/build-aar.sh).
//
//   LODNARB_ENABLE_MUSIC=1 LODNARB_ENABLE_BIGMOE=1 npx expo prebuild --platform android --clean
//
// Off by default: without the AAR, LODNARB still builds cleanly and the Music switch says that
// the engine is not in this app.
//
// When enabled, the plugin:
//   1. Checks yue2.aar and its native libraries against plugins/music-engine-hashes.json.
//   2. Verifies ONE Bestagon NPU library is shared by both chat and music:
//      bigmoe-engine-hashes.json["libbestagon-bigmoe-htp-v81.so"] === music-engine-hashes.json.needs.sha256.
//      If the hashes do not match, the build stops.
//   3. Copies yue2.aar into android/app/libs/ and the Kotlin bridge into android/app/src/main/java/.
//   4. Returns early from MainApplication.onCreate() inside the :yue2engine child process.

/* eslint-disable @typescript-eslint/no-require-imports */

const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties,
  withMainApplication,
} = require("expo/config-plugins");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const JSZip = require("jszip");

const ENV = "LODNARB_ENABLE_MUSIC";
const AAR_DIR_ENV = "LODNARB_MUSIC_AAR_DIR";
const PACKAGE_DIR = "native/music-package";
const SOURCE_DIR = "native/android-music";

const PINS = Object.freeze(require("./music-engine-hashes.json"));
const BIGMOE_HASHES = Object.freeze(require("./bigmoe-engine-hashes.json"));

const KOTLIN = Object.freeze(["MusicBridgeCore.kt", "LodnarbMusicHost.kt", "LodnarbMusicModule.kt"]);
const KOTLIN_TESTS = Object.freeze(["MusicBridgeCoreTest.kt"]);

const JAVA_DIR = "app/src/main/java/com/postcog/lodnarb";
const TEST_DIR = "app/src/test/java/com/postcog/lodnarb";
const LIBS_DIR = "app/libs";
const AAR_DEST = `${LIBS_DIR}/yue2.aar`;
const WAKE_LOCK = "android.permission.WAKE_LOCK";
const LICENSE_DIR = "app/src/main/assets/licenses/music";

const BLOCK_START = "// >>> lodnarb music engine (plugins/with-music-engine.js) >>>";
const BLOCK_END = "// <<< lodnarb music engine <<<";
const PROPERTY = "lodnarb.music";

const MUSIC_MIN_SDK = 27;
const MUSIC_COMPILE_SDK = 36;
const MIN_SDK_PROPERTY = "android.minSdkVersion";
const COMPILE_SDK_PROPERTY = "android.compileSdkVersion";

const GUARD_START = "// >>> lodnarb yue2engine guard (plugins/with-music-engine.js) >>>";
const GUARD_END = "// <<< lodnarb yue2engine guard <<<";

function requested(env = process.env) {
  return env[ENV] === "1" || env[ENV] === "true";
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

function packageDirFor(projectRoot, env = process.env) {
  const override = env[AAR_DIR_ENV];
  return override ? path.resolve(override) : path.join(projectRoot, PACKAGE_DIR);
}

/**
 * Verifies the shared Bestagon NPU library hash between BigMoE and YuE2.
 * Throws when hashes do not match so the build stops immediately.
 */
function checkSharedBestagonLibrary(musicPins = PINS, bigmoeHashes = BIGMOE_HASHES) {
  const needed = musicPins?.needs;
  if (!needed?.library || !needed?.sha256) {
    throw new Error("[with-music-engine] music-engine-hashes.json does not name needs.library / needs.sha256.");
  }
  const pinnedBigmoe = bigmoeHashes?.[needed.library];
  if (!pinnedBigmoe) {
    throw new Error(
      `[with-music-engine] ${needed.library} is missing from plugins/bigmoe-engine-hashes.json. ` +
        "Music and chat must share one pinned Bestagon NPU library.",
    );
  }
  if (pinnedBigmoe !== needed.sha256) {
    throw new Error(
      `[with-music-engine] Bestagon library mismatch: bigmoe-engine-hashes.json pins ${needed.library} at ` +
        `${pinnedBigmoe}, but yue2.aar requires ${needed.sha256}. Update both to the same Bestagon build.`,
    );
  }
}

/** Checks yue2.aar bytes and its embedded native libraries against pinned SHA-256 hashes. */
async function checkAarPackage(packageDir, musicPins = PINS, bigmoeHashes = BIGMOE_HASHES) {
  checkSharedBestagonLibrary(musicPins, bigmoeHashes);
  const aarPath = path.join(packageDir, musicPins.aar.file);
  if (!fs.existsSync(aarPath)) {
    throw new Error(
      `[with-music-engine] ${musicPins.aar.file} is missing in ${packageDir}. ` +
        `Build it with YuE2-Android tools/build-aar.sh and set ${AAR_DIR_ENV} or copy it to apps/mobile/${PACKAGE_DIR}/.`,
    );
  }
  const bytes = fs.readFileSync(aarPath);
  const actualAar = sha256Buffer(bytes);
  if (actualAar !== musicPins.aar.sha256) {
    throw new Error(
      `[with-music-engine] ${musicPins.aar.file} SHA-256 mismatch (actual ${actualAar}, expected ${musicPins.aar.sha256}).`,
    );
  }
  const zip = await JSZip.loadAsync(bytes);
  for (const [libName, expectedSha] of Object.entries(musicPins.native)) {
    const entry = zip.file(`jni/arm64-v8a/${libName}`);
    if (!entry) {
      throw new Error(`[with-music-engine] ${libName} is missing inside ${musicPins.aar.file}.`);
    }
    const libSha = sha256Buffer(await entry.async("nodebuffer"));
    if (libSha !== expectedSha) {
      throw new Error(
        `[with-music-engine] ${libName} inside ${musicPins.aar.file} SHA-256 mismatch (actual ${libSha}, expected ${expectedSha}).`,
      );
    }
  }
  const manifestPath = path.join(packageDir, "manifest.json");
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (manifest?.needs?.sha256 !== musicPins.needs.sha256) {
      throw new Error(
        `[with-music-engine] manifest.json needs.sha256 (${manifest?.needs?.sha256}) does not match pinned ${musicPins.needs.sha256}.`,
      );
    }
    if (manifest?.sha256 !== musicPins.aar.sha256) {
      throw new Error(
        `[with-music-engine] manifest.json sha256 (${manifest?.sha256}) does not match pinned ${musicPins.aar.sha256}.`,
      );
    }
  }
}

function gradleBlock(musicPins = PINS) {
  return [
    BLOCK_START,
    "// Generated by apps/mobile/plugins/with-music-engine.js. Do not edit here.",
    "android {",
    "    packagingOptions {",
    "        jniLibs {",
    "            useLegacyPackaging = true",
    "            keepDebugSymbols += ['**/libbestagon-bigmoe-*.so', '**/libyue2*.so']",
    "        }",
    "    }",
    "}",
    "dependencies {",
    "    implementation files('libs/yue2.aar')",
    "    implementation 'org.jetbrains.kotlin:kotlin-stdlib:2.1.20'",
    "}",
    "// Check that Gradle did not strip or replace the pinned YuE2 native libraries or Bestagon NPU library.",
    "tasks.matching { it.name ==~ /strip.+DebugSymbols/ }.configureEach { task ->",
    "    task.doLast {",
    "        def expected = [",
    ...Object.entries(musicPins.native).map(([name, hash]) => `            '${name}': '${hash}',`),
    `            '${musicPins.needs.library}': '${musicPins.needs.sha256}',`,
    "        ]",
    "        def packaged = task.outputs.files.asFileTree.files.collectEntries { [(it.name): it] }",
    "        expected.each { name, hash ->",
    "            def file = packaged[name]",
    '            if (file == null) throw new GradleException("Music engine: ${name} would not be in the APK")',
    "            def actual = java.security.MessageDigest.getInstance('SHA-256').digest(file.bytes).encodeHex().toString()",
    '            if (actual != hash) throw new GradleException("Music engine: ${name} was changed by the build (${actual})")',
    "        }",
    "    }",
    "}",
    BLOCK_END,
    "",
  ].join("\n");
}

function injectBlock(contents, block) {
  const start = contents.indexOf(BLOCK_START);
  if (start !== -1) {
    const end = contents.indexOf(BLOCK_END, start);
    if (end === -1) {
      throw new Error("[with-music-engine] android/app/build.gradle has start marker without end marker.");
    }
    contents = contents.slice(0, start).replace(/\n+$/, "\n") + contents.slice(end + BLOCK_END.length).replace(/^\r?\n/, "");
  }
  if (block === null) return contents;
  return contents + (contents.endsWith("\n") ? "\n" : "\n\n") + block;
}

/** Inserts or removes the early-return guard for `:yue2engine` inside `MainApplication.onCreate()`. */
function patchMainApplication(contents, enabled) {
  const blockRe = new RegExp(`[ \\t]*${GUARD_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${GUARD_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\r?\\n?`);
  if (contents.includes(GUARD_START) && !contents.includes(GUARD_END)) {
    throw new Error("[with-music-engine] MainApplication.kt has start marker without end marker.");
  }
  contents = contents.replace(blockRe, "");
  if (!enabled) return contents;
  const anchor = /(override fun onCreate\(\)\s*\{\s*\r?\n\s*super\.onCreate\(\)\s*\r?\n)/;
  if (!anchor.test(contents)) {
    throw new Error(
      "[with-music-engine] MainApplication.kt has no `override fun onCreate() { super.onCreate()` anchor.",
    );
  }
  const guard = [
    `    ${GUARD_START}`,
    '    if (com.postcog.lodnarb.LodnarbMusicHost.currentProcessName(this)?.endsWith(":yue2engine") == true) return',
    `    ${GUARD_END}`,
    "",
  ].join("\n");
  return contents.replace(anchor, `$1${guard}`);
}

async function syncFiles(projectRoot, androidRoot, enabled, options = {}) {
  const env = options.env ?? process.env;
  const musicPins = options.musicPins ?? PINS;
  const bigmoeHashes = options.bigmoeHashes ?? BIGMOE_HASHES;
  const packageDir = options.packageDir ?? packageDirFor(projectRoot, env);
  const sourceDir = path.join(projectRoot, SOURCE_DIR);

  const copies = [
    ...KOTLIN.map((f) => [path.join(sourceDir, f), path.join(JAVA_DIR, f)]),
    ...KOTLIN_TESTS.map((f) => [path.join(sourceDir, "test", f), path.join(TEST_DIR, f)]),
  ];

  if (!enabled) {
    for (const [, dest] of copies) fs.rmSync(path.join(androidRoot, dest), { force: true });
    fs.rmSync(path.join(androidRoot, AAR_DEST), { force: true });
    fs.rmSync(path.join(androidRoot, LICENSE_DIR), { recursive: true, force: true });
    return;
  }

  await checkAarPackage(packageDir, musicPins, bigmoeHashes);

  for (const [source, dest] of copies) {
    const target = path.join(androidRoot, dest);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  const aarTarget = path.join(androidRoot, AAR_DEST);
  fs.mkdirSync(path.dirname(aarTarget), { recursive: true });
  fs.copyFileSync(path.join(packageDir, musicPins.aar.file), aarTarget);

  const srcLicenses = path.join(packageDir, "licenses");
  const pinnedLicenses = musicPins.licenses;
  if (!pinnedLicenses || typeof pinnedLicenses !== "object" || Object.keys(pinnedLicenses).length === 0) {
    throw new Error("[with-music-engine] music-engine-hashes.json is missing pinned license hashes.");
  }
  if (!fs.existsSync(srcLicenses)) {
    throw new Error(`[with-music-engine] Missing licenses directory in music package: ${srcLicenses}`);
  }
  const entries = fs.readdirSync(srcLicenses, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) {
      throw new Error(`[with-music-engine] Unexpected non-file entry in licenses/: ${entry.name}`);
    }
    if (!Object.prototype.hasOwnProperty.call(pinnedLicenses, entry.name)) {
      throw new Error(`[with-music-engine] Unknown license file in licenses/: ${entry.name}`);
    }
  }
  const destLicenses = path.join(androidRoot, LICENSE_DIR);
  fs.mkdirSync(destLicenses, { recursive: true });
  for (const [name, expectedHash] of Object.entries(pinnedLicenses)) {
    const srcFile = path.join(srcLicenses, name);
    if (!fs.existsSync(srcFile) || !fs.statSync(srcFile).isFile()) {
      throw new Error(`[with-music-engine] Missing pinned license file: ${name}`);
    }
    const actualHash = sha256File(srcFile);
    if (actualHash !== expectedHash) {
      throw new Error(
        `[with-music-engine] License SHA-256 mismatch for ${name}: expected ${expectedHash}, got ${actualHash}.`,
      );
    }
    fs.copyFileSync(srcFile, path.join(destLicenses, name));
  }
}

/**
 * Enforces SDK levels required by `yue2.aar` when music is enabled:
 * - Raises `android.minSdkVersion` in `gradle.properties` to at least 27 (same lever as
 *   `with-system-actions.js`), ONLY for builds with music enabled.
 * - Rejects builds whose configured `compileSdkVersion` is below 36.
 */
function applyMusicGradleProperties(properties, enabled) {
  const next = properties.filter((p) => !(p.type === "property" && p.key === PROPERTY));
  if (!enabled) return next;

  next.push({ type: "property", key: PROPERTY, value: "true" });

  const minProp = next.find((p) => p.type === "property" && p.key === MIN_SDK_PROPERTY);
  if (minProp) {
    const parsed = Number.parseInt(String(minProp.value), 10);
    if (!Number.isFinite(parsed) || parsed < MUSIC_MIN_SDK) {
      minProp.value = String(MUSIC_MIN_SDK);
    }
  } else {
    next.push({ type: "property", key: MIN_SDK_PROPERTY, value: String(MUSIC_MIN_SDK) });
  }

  const compileProp = next.find((p) => p.type === "property" && p.key === COMPILE_SDK_PROPERTY);
  if (compileProp) {
    const parsed = Number.parseInt(String(compileProp.value), 10);
    if (!Number.isFinite(parsed) || parsed < MUSIC_COMPILE_SDK) {
      throw new Error(
        `[with-music-engine] LODNARB_ENABLE_MUSIC=1 requires compileSdk ${MUSIC_COMPILE_SDK} or higher ` +
          `(found ${COMPILE_SDK_PROPERTY}=${compileProp.value}).`,
      );
    }
  }
  return next;
}

/** Stops the build when `app/build.gradle` explicitly sets `compileSdk` or `minSdk` below the AAR floor. */
function checkMusicSdkInGradle(appBuildGradle, enabled) {
  if (!enabled) return;
  const compileMatch = /\bcompileSdk(?:Version)?\s*=?\s*(\d+)\b/.exec(appBuildGradle);
  if (compileMatch) {
    const level = Number.parseInt(compileMatch[1], 10);
    if (level < MUSIC_COMPILE_SDK) {
      throw new Error(
        `[with-music-engine] LODNARB_ENABLE_MUSIC=1 requires compileSdk ${MUSIC_COMPILE_SDK} or higher ` +
          `(found compileSdk ${level} in android/app/build.gradle).`,
      );
    }
  }
  const minMatch = /\bminSdk(?:Version)?\s*=?\s*(\d+)\b/.exec(appBuildGradle);
  if (minMatch) {
    const level = Number.parseInt(minMatch[1], 10);
    if (level < MUSIC_MIN_SDK) {
      throw new Error(
        `[with-music-engine] LODNARB_ENABLE_MUSIC=1 requires minSdk ${MUSIC_MIN_SDK} or higher ` +
          `(found minSdk ${level} in android/app/build.gradle).`,
      );
    }
  }
}

function applyMusicManifest(manifest, enabled) {
  if (!enabled) return manifest;
  const permissions = manifest.manifest["uses-permission"] ?? [];
  if (!permissions.some((p) => p.$?.["android:name"] === WAKE_LOCK)) {
    manifest.manifest["uses-permission"] = [...permissions, { $: { "android:name": WAKE_LOCK } }];
  }
  return manifest;
}

function withMusicEngine(config) {
  const enabled = requested();
  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      await syncFiles(cfg.modRequest.projectRoot, cfg.modRequest.platformProjectRoot, enabled);
      return cfg;
    },
  ]);
  config = withAppBuildGradle(config, (cfg) => {
    checkMusicSdkInGradle(cfg.modResults.contents, enabled);
    cfg.modResults.contents = injectBlock(cfg.modResults.contents, enabled ? gradleBlock() : null);
    return cfg;
  });
  config = withGradleProperties(config, (cfg) => {
    cfg.modResults = applyMusicGradleProperties(cfg.modResults, enabled);
    return cfg;
  });
  config = withAndroidManifest(config, (cfg) => {
    applyMusicManifest(cfg.modResults, enabled);
    return cfg;
  });
  return withMainApplication(config, (cfg) => {
    cfg.modResults.contents = patchMainApplication(cfg.modResults.contents, enabled);
    return cfg;
  });
}

module.exports = withMusicEngine;
Object.assign(module.exports, {
  ENV,
  AAR_DIR_ENV,
  PINS,
  BIGMOE_HASHES,
  PROPERTY,
  MUSIC_MIN_SDK,
  MUSIC_COMPILE_SDK,
  MIN_SDK_PROPERTY,
  COMPILE_SDK_PROPERTY,
  KOTLIN,
  KOTLIN_TESTS,
  SOURCE_DIR,
  PACKAGE_DIR,
  AAR_DEST,
  requested,
  sha256File,
  checkSharedBestagonLibrary,
  checkAarPackage,
  applyMusicGradleProperties,
  applyMusicManifest,
  checkMusicSdkInGradle,
  gradleBlock,
  injectBlock,
  patchMainApplication,
  syncFiles,
});
