// A generated Android tree, produced by the REAL LODNARB plugins through Expo's
// REAL mod chain — not hand-written.
//
// Hand-written fixtures are how a verifier ends up passing against a file shape
// prebuild never produces. So this runs the four plugins that matter here
// (with-system-actions, with-needle-router, with-permission-profile,
// with-build-provenance) the way `expo prebuild` does: each plugin is applied to
// the config in app.json order, which registers its mods; then the dangerous
// mods run, then gradle.properties, app/build.gradle and AndroidManifest.xml
// are each read from a template, passed through the registered chain (last
// registered runs first, exactly as Expo composes it), and written back with
// Expo's own properties and XML serializers.
//
// What it does NOT reproduce: Expo's template download and its built-in mods.
// The templates below stand in for them — trimmed copies of the Expo SDK 55
// template, with app.json's permissions already merged, which is the state the
// LODNARB plugins receive in a real prebuild.
//
// Never pointed at the real apps/mobile/android/: callers pass a temp root.

/* eslint-disable @typescript-eslint/no-require-imports */

import fs from "fs";
import path from "path";

const { AndroidConfig, XML } = require("expo/config-plugins");

/** apps/mobile — where the plugins read their native sources from. */
export const MOBILE_ROOT = path.resolve(__dirname, "..", "..", "..");

export type FeatureEnv = Partial<
  Record<"LODNARB_ENABLE_NPU" | "LODNARB_ENABLE_ROUTER" | "LODNARB_SCHEDULING_ONLY" | "LODNARB_PUBLIC_BUILD" | "LODNARB_PREBUILD_RUN", string>
>;

const ENV_KEYS = ["LODNARB_ENABLE_NPU", "LODNARB_ENABLE_ROUTER", "LODNARB_SCHEDULING_ONLY", "LODNARB_PUBLIC_BUILD", "LODNARB_PREBUILD_RUN"] as const;

export const FULL_ENV: FeatureEnv = { LODNARB_ENABLE_NPU: "1", LODNARB_ENABLE_ROUTER: "1" };
export const DEFAULT_ENV: FeatureEnv = {};
export const NPU_SCHEDULING_ENV: FeatureEnv = { LODNARB_ENABLE_NPU: "1", LODNARB_SCHEDULING_ONLY: "1" };
export const PUBLIC_ENV: FeatureEnv = { LODNARB_ENABLE_ROUTER: "1", LODNARB_PUBLIC_BUILD: "1" };

// The Expo template's gradle.properties, trimmed to the lines that matter and
// with its comment style kept, because the plugins edit it in place.
const TEMPLATE_GRADLE_PROPERTIES = `# Project-wide Gradle settings.
org.gradle.jvmargs=-Xmx2048m -XX:MaxMetaspaceSize=512m
org.gradle.parallel=true
android.useAndroidX=true
android.enablePngCrunchInReleaseBuilds=true

# Use this property to specify which architecture you want to build.
# You can also override it from the CLI using
# ./gradlew <task> -PreactNativeArchitectures=x86_64
reactNativeArchitectures=armeabi-v7a,arm64-v8a,x86,x86_64

newArchEnabled=true
hermesEnabled=true

# Whether to use legacy packaging for native libraries (extract them).
expo.useLegacyPackaging=false
`;

const TEMPLATE_BUILD_GRADLE = `apply plugin: "com.android.application"
apply plugin: "org.jetbrains.kotlin.android"
apply plugin: "com.facebook.react"

def projectRoot = rootDir.getAbsoluteFile().getParentFile().getAbsolutePath()

android {
    ndkVersion rootProject.ext.ndkVersion
    namespace 'com.postcog.lodnarb'
    defaultConfig {
        applicationId 'com.postcog.lodnarb'
        minSdkVersion rootProject.ext.minSdkVersion
        targetSdkVersion rootProject.ext.targetSdkVersion
        versionCode 1
        versionName "0.3.0"
    }
    packagingOptions {
        jniLibs {
            useLegacyPackaging (findProperty('expo.useLegacyPackaging')?.toBoolean() ?: false)
        }
    }
}

dependencies {
    implementation("com.facebook.react:react-android")
}
`;

// app.json's permissions, as Expo's built-in permission mod has already
// written them, plus the template's optional ones the permission profile strips.
const TEMPLATE_MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">
  <uses-permission android:name="android.permission.INTERNET"/>
  <uses-permission android:name="com.android.alarm.permission.SET_ALARM"/>
  <uses-permission android:name="android.permission.READ_CALENDAR"/>
  <uses-permission android:name="android.permission.WRITE_CALENDAR"/>
  <uses-permission android:name="android.permission.READ_CONTACTS"/>
  <uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>
  <uses-permission android:name="android.permission.FOREGROUND_SERVICE"/>
  <uses-permission android:name="android.permission.FOREGROUND_SERVICE_SPECIAL_USE"/>
  <uses-permission android:name="android.permission.RECORD_AUDIO"/>
  <uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW"/>
  <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE"/>
  <application android:name=".MainApplication" android:label="@string/app_name" android:allowBackup="true">
    <activity android:name=".MainActivity" android:exported="true" android:launchMode="singleTask">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>
`;

const musicPlugin = require("../../with-music-engine");
function musicProperties(properties: object[], { before, now }: MusicBuild): object[] {
  if (before) properties = musicPlugin.applyMusicGradleProperties(properties, true);
  return musicPlugin.applyMusicGradleProperties(properties, now === true);
}

function rel(...parts: string[]) {
  return path.join(...parts);
}

const MANIFEST = rel("app", "src", "main", "AndroidManifest.xml");
const BUILD_GRADLE = rel("app", "build.gradle");

/**
 * What with-music-engine does to the tree. Its AAR is not in the repository, so the plugin itself cannot
 * run here; its own function changes the properties, before the other plugins as in a real prebuild.
 * `before`: the tree was made with music the last time.
 */
export type MusicBuild = { before?: boolean; now?: boolean };

/**
 * Generates `<projectRoot>/android` from the templates through the real
 * plugins, with the given feature environment. Returns the android root.
 *
 * The environment is set only while the plugins are APPLIED and restored before
 * their mods run — the same moment a real prebuild has stopped consulting it,
 * and a check that no mod re-reads it.
 */
export async function generateTree(projectRoot: string, env: FeatureEnv, music: MusicBuild = {}): Promise<string> {
  const android = path.join(projectRoot, "android");
  fs.rmSync(android, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(path.join(android, MANIFEST)), { recursive: true });
  fs.writeFileSync(path.join(android, "gradle.properties"), TEMPLATE_GRADLE_PROPERTIES);
  fs.writeFileSync(path.join(android, BUILD_GRADLE), TEMPLATE_BUILD_GRADLE);
  fs.writeFileSync(path.join(android, MANIFEST), TEMPLATE_MANIFEST);

  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let config: any = { name: "LODNARB", slug: "lodnarb", _internal: { projectRoot } };
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
    jest.isolateModules(() => {
      const provenance = require("../../with-build-provenance");
      provenance.resetMemoForTests();
      // app.json order.
      for (const plugin of [
        require("../../with-system-actions"),
        require("../../with-needle-router"),
        require("../../with-permission-profile"),
        provenance,
      ]) {
        config = plugin(config);
      }
    });
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }

  const mods = config.mods.android;
  const request = (modName: string) => ({
    projectRoot: MOBILE_ROOT,
    platformProjectRoot: android,
    platform: "android",
    modName,
    introspect: false,
  });
  const quiet = [jest.spyOn(console, "log").mockImplementation(() => {}), jest.spyOn(console, "warn").mockImplementation(() => {})];
  try {
    // Dangerous mods first, as Expo orders them.
    await mods.dangerous({ ...config, modRequest: request("dangerous"), modResults: null });

    const propsPath = path.join(android, "gradle.properties");
    const props = await mods.gradleProperties({
      ...config,
      modRequest: request("gradleProperties"),
      modResults: musicProperties(AndroidConfig.Properties.parsePropertiesFile(fs.readFileSync(propsPath, "utf8")), music),
    });
    if (music.now) {
      fs.mkdirSync(path.dirname(path.join(android, musicPlugin.AAR_DEST)), { recursive: true });
      fs.writeFileSync(path.join(android, musicPlugin.AAR_DEST), "aar");
    }
    fs.writeFileSync(propsPath, AndroidConfig.Properties.propertiesListToString(props.modResults));

    const gradlePath = path.join(android, BUILD_GRADLE);
    const gradle = await mods.appBuildGradle({
      ...config,
      modRequest: request("appBuildGradle"),
      modResults: { path: gradlePath, contents: fs.readFileSync(gradlePath, "utf8"), language: "groovy" },
    });
    fs.writeFileSync(gradlePath, gradle.modResults.contents);

    const manifestPath = path.join(android, MANIFEST);
    const manifest = await mods.manifest({
      ...config,
      modRequest: request("manifest"),
      modResults: await XML.parseXMLAsync(fs.readFileSync(manifestPath, "utf8")),
    });
    fs.writeFileSync(manifestPath, XML.format(manifest.modResults));
  } finally {
    for (const spy of quiet) spy.mockRestore();
  }
  return android;
}

/** Rewrites one gradle property in a generated tree (or removes it with null). */
export function setTreeProperty(android: string, key: string, value: string | null) {
  const file = path.join(android, "gradle.properties");
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => !l.startsWith(`${key}=`));
  if (value !== null) lines.push(`${key}=${value}`);
  fs.writeFileSync(file, lines.join("\n"));
}

/** Edits a text file in a generated tree. */
export function editTreeFile(android: string, relPath: string, edit: (text: string) => string) {
  const file = path.join(android, relPath);
  fs.writeFileSync(file, edit(fs.readFileSync(file, "utf8")));
}

export const TREE_FILES = { MANIFEST, BUILD_GRADLE };
