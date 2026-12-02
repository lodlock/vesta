// apps/mobile/scripts/setup-android.js: the decisions it makes, without
// touching an SDK.
//
// The run itself (sdkmanager, npm ci, the Needle fetch) is exercised by CI's
// Android job and by hand; what is pinned here is everything that decides
// WHAT to install and WHETHER to — the parts that must not drift from the
// build or start downloading things that are already there.

/* eslint-disable @typescript-eslint/no-require-imports */

import fs from "fs";
import path from "path";

const MOBILE = path.resolve(__dirname, "..", "..");
const setup = require(path.join(MOBILE, "scripts", "setup-android.js"));
const { PROFILES } = require(path.join(MOBILE, "plugins", "build-features.js"));

function fakeIo(files: Record<string, string>, platform = "linux") {
  const norm = (p: string) => p.split(path.sep).join("/");
  const keys = Object.keys(files).map(norm);
  return {
    platform,
    exists: (p: string) => keys.some((k) => k === norm(p) || k.startsWith(norm(p) + "/")),
    read: (p: string) => (norm(p) in files ? files[norm(p)] : null),
    list: (p: string) => {
      const prefix = norm(p) + "/";
      return [...new Set(keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).split("/")[0]))];
    },
  };
}

describe("arguments and profiles", () => {
  it("defaults to the default profile and changes things", () => {
    expect(setup.parseArgs([])).toMatchObject({ profile: "default", check: false, acceptLicenses: false });
  });

  it("parses every flag", () => {
    expect(
      setup.parseArgs(["--profile", "full", "--check", "--accept-licenses", "--skip-npm", "--skip-needle"]),
    ).toMatchObject({ profile: "full", check: true, acceptLicenses: true, skipNpm: true, skipNeedle: true });
    expect(setup.parseArgs(["--profile=all"]).profile).toBe("all");
  });

  it("refuses unknown arguments and a missing profile value", () => {
    expect(() => setup.parseArgs(["--yes"])).toThrow(/unknown argument/);
    expect(() => setup.parseArgs(["--profile"])).toThrow(/needs a value/);
  });

  // The profile table is build-features.js's, so a new profile is covered
  // without touching the setup script.
  it("selects profiles from the build-features table", () => {
    expect(setup.selectProfiles("all", PROFILES)).toEqual(Object.keys(PROFILES));
    expect(setup.selectProfiles("full", PROFILES)).toEqual(["full"]);
    expect(() => setup.selectProfiles("fast", PROFILES)).toThrow(/Unknown profile/);
  });
});

describe("tool versions", () => {
  it.each([
    ["v22.13.0", true],
    ["v22.16.0", true],
    ["v22.12.9", false],
    ["v23.5.0", false],
    ["v24.3.0", true],
    ["v24.2.0", false],
    ["v26.0.0", true],
    ["v20.19.0", false],
    ["garbage", false],
  ])("node %s → %s", (v, ok) => {
    expect(setup.nodeVersionOk(v)).toBe(ok);
  });

  it.each([
    ['openjdk version "17.0.20" 2026-07-15', 17],
    ['java version "1.8.0_402"', 8],
    ['openjdk version "21" 2023-09-19', 21],
    ["", null],
  ])("java %j → %s", (text, major) => {
    expect(setup.parseJavaMajor(text)).toBe(major);
  });
});

describe("required SDK packages", () => {
  const catalog = setup.parseVersionCatalog(
    [
      "[versions]",
      'minSdk = "24"',
      'compileSdk = "37" # comment',
      'buildTools = "37.0.0"',
      'ndkVersion = "27.1.12297006"',
      "",
      "[libraries]",
      'x = "y"',
    ].join("\n"),
  );

  it("reads the [versions] table only", () => {
    expect(catalog).toEqual({ minSdk: "24", compileSdk: "37", buildTools: "37.0.0", ndkVersion: "27.1.12297006" });
  });

  it("derives platform, build-tools, NDK and CMake ids", () => {
    const pkgs = setup.requiredSdkPackages(catalog, { cmakeVersion: "3.31.6" });
    expect(pkgs.map((p: { ids: string[] }) => p.ids)).toEqual([
      ["platforms;android-37.0", "platforms;android-37"],
      ["build-tools;37.0.0"],
      ["ndk;27.1.12297006"],
      ["cmake;3.31.6"],
    ]);
  });

  it("lets expo-build-properties override the catalog", () => {
    const pkgs = setup.requiredSdkPackages(catalog, { cmakeVersion: "3.31.6", ndkVersion: "28.0.1" });
    expect(pkgs[2].ids).toEqual(["ndk;28.0.1"]);
  });

  it("refuses when CMake is not declared", () => {
    expect(() => setup.requiredSdkPackages(catalog, {})).toThrow(/cmakeVersion/);
  });

  // The real sources: this is what keeps the script from drifting.
  it("reads this repository's app.json and installed React Native catalog", () => {
    const app = JSON.parse(fs.readFileSync(path.join(MOBILE, "app.json"), "utf8"));
    const toml = fs.readFileSync(path.join(MOBILE, "node_modules", "react-native", "gradle", "libs.versions.toml"), "utf8");
    const pkgs = setup.requiredSdkPackages(setup.parseVersionCatalog(toml), setup.buildPropertiesAndroid(app));
    expect(pkgs[3].ids).toEqual(["cmake;3.31.6"]);
    expect(pkgs[0].ids[0]).toMatch(/^platforms;android-\d+\.0$/);
  });
});

describe("what is installed", () => {
  const SDK = "/sdk";
  const cmake = { what: "CMake", ids: ["cmake;3.31.6"], binaries: ["cmake", "ninja"] };
  const platform = { what: "Platform", ids: ["platforms;android-37.0", "platforms;android-37"] };

  it("matches a package by the id in its package.xml", () => {
    const io = fakeIo({ "/sdk/platforms/android-37/package.xml": '<p path="platforms;android-37"/>' });
    expect(setup.installedId(SDK, platform, io)).toBe("platforms;android-37");
  });

  it("does not accept a directory whose package.xml names another package", () => {
    const io = fakeIo({ "/sdk/platforms/android-37.0/package.xml": '<p path="platforms;android-36"/>' });
    expect(setup.installedId(SDK, platform, io)).toBeNull();
  });

  it("requires CMake's binaries, with .exe on Windows", () => {
    const xml = '<p path="cmake;3.31.6"/>';
    expect(setup.installedId(SDK, cmake, fakeIo({ "/sdk/cmake/3.31.6/package.xml": xml }))).toBeNull();
    const linux = fakeIo({
      "/sdk/cmake/3.31.6/package.xml": xml,
      "/sdk/cmake/3.31.6/bin/cmake": "",
      "/sdk/cmake/3.31.6/bin/ninja": "",
    });
    expect(setup.installedId(SDK, cmake, linux)).toBe("cmake;3.31.6");
    const win = fakeIo(
      {
        "/sdk/cmake/3.31.6/package.xml": xml,
        "/sdk/cmake/3.31.6/bin/cmake.exe": "",
        "/sdk/cmake/3.31.6/bin/ninja.exe": "",
      },
      "win32",
    );
    expect(setup.installedId(SDK, cmake, win)).toBe("cmake;3.31.6");
  });

  it("finds sdkmanager under cmdline-tools/latest first, then the newest version", () => {
    const io = fakeIo({ "/sdk/cmdline-tools/11.0/bin/sdkmanager": "", "/sdk/cmdline-tools/9.0/bin/sdkmanager": "" });
    expect(setup.findSdkManager(SDK, "linux", io.exists, io.list)).toBe(
      path.join(SDK, "cmdline-tools", "11.0", "bin", "sdkmanager"),
    );
    const latest = fakeIo({
      "/sdk/cmdline-tools/latest/bin/sdkmanager.bat": "",
      "/sdk/cmdline-tools/11.0/bin/sdkmanager.bat": "",
    });
    expect(setup.findSdkManager(SDK, "win32", latest.exists, latest.list)).toBe(
      path.join(SDK, "cmdline-tools", "latest", "bin", "sdkmanager.bat"),
    );
    const none = fakeIo({});
    expect(setup.findSdkManager(SDK, "linux", none.exists, none.list)).toBeNull();
  });
});

describe("SDK discovery", () => {
  const exists = (dirs: string[]) => (p: string) => dirs.includes(p);

  it("prefers ANDROID_HOME, then ANDROID_SDK_ROOT", () => {
    expect(
      setup.discoverSdk({ ANDROID_HOME: "/a", ANDROID_SDK_ROOT: "/b" }, "linux", "/home/u", exists(["/a", "/b"])),
    ).toMatchObject({ dir: "/a", fromEnv: true });
    expect(
      setup.discoverSdk({ ANDROID_HOME: "/gone", ANDROID_SDK_ROOT: "/b" }, "linux", "/home/u", exists(["/b"])),
    ).toMatchObject({ dir: "/b", source: "ANDROID_SDK_ROOT" });
  });

  it("falls back to Android Studio's default location, flagged as not from the environment", () => {
    const linux = path.join("/home/u", "Android", "Sdk");
    expect(setup.discoverSdk({}, "linux", "/home/u", exists([linux]))).toMatchObject({ dir: linux, fromEnv: false });
    const mac = path.join("/Users/u", "Library", "Android", "sdk");
    expect(setup.discoverSdk({}, "darwin", "/Users/u", exists([mac]))).toMatchObject({ dir: mac });
    const win = path.join("C:/Users/u/AppData/Local", "Android", "Sdk");
    expect(setup.discoverSdk({ LOCALAPPDATA: "C:/Users/u/AppData/Local" }, "win32", "", exists([win]))).toMatchObject({
      dir: win,
    });
  });

  it("returns null when nothing exists", () => {
    expect(setup.discoverSdk({ ANDROID_HOME: "/x" }, "linux", "/home/u", exists([]))).toBeNull();
  });
});

describe("npm freshness", () => {
  const lock = (pkgs: Record<string, object>) => JSON.stringify({ packages: { "": { name: "app" }, ...pkgs } });
  const hidden = (pkgs: Record<string, object>) => JSON.stringify({ packages: pkgs });

  it("skips npm ci when node_modules holds exactly the lockfile", () => {
    const a = { "node_modules/a": { version: "1.0.0" } };
    expect(setup.npmInstallNeeded(lock(a), hidden(a))).toBeNull();
  });

  it("allows optional and peer-only packages npm skipped on this platform", () => {
    const l = lock({
      "node_modules/a": { version: "1.0.0" },
      "node_modules/fsevents": { version: "2.0.0", optional: true },
    });
    expect(setup.npmInstallNeeded(l, hidden({ "node_modules/a": { version: "1.0.0" } }))).toBeNull();
  });

  it("finds this checkout's node_modules current", () => {
    const read = (f: string) => fs.readFileSync(path.join(MOBILE, f), "utf8");
    expect(setup.npmInstallNeeded(read("package-lock.json"), read("node_modules/.package-lock.json"))).toBeNull();
  });

  it.each([
    [null, "{}", /package-lock.json is missing/],
    [lock({}), null, /node_modules is missing/],
    [lock({ "node_modules/a": { version: "1.0.0" } }), hidden({}), /not installed/],
    [
      lock({ "node_modules/a": { version: "1.0.1" } }),
      hidden({ "node_modules/a": { version: "1.0.0" } }),
      /lockfile says 1.0.1/,
    ],
    [lock({}), hidden({ "node_modules/stray": { version: "1.0.0" } }), /not in the lockfile/],
    ["{", "{}", /does not parse/],
  ])("needs npm ci (%#)", (l, h, reason) => {
    expect(setup.npmInstallNeeded(l, h)).toMatch(reason);
  });
});

describe("Needle and Windows", () => {
  it("lists the Needle files a router build is missing", () => {
    const root = "/m";
    const have = (p: string) => p === path.join(root, "native", "needle", "LICENSE");
    expect(setup.missingNeedleFiles(root, have)).toEqual(["android-arm64/libneedle.a", "android-arm64/needle.h"]);
  });

  // Every profile with the router needs Needle; the others do not.
  it("ties Needle to the router flag of each profile", () => {
    const needing = Object.keys(PROFILES).filter((p) => PROFILES[p].router);
    expect(needing).toContain("full");
    expect(needing).not.toContain("default");
  });

  it.each([
    ["    LongPathsEnabled    REG_DWORD    0x1\r\n", true],
    ["    LongPathsEnabled    REG_DWORD    0x0\r\n", false],
    ["ERROR: The system was unable to find the specified registry key or value.", null],
    [null, null],
  ])("reads LongPathsEnabled from %j", (text, value) => {
    expect(setup.parseLongPathsQuery(text)).toBe(value);
  });
});
