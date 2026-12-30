// The BigMoE engine's prebuild step: off by default, reversible, and only ever with the pinned
// pair of files.

/* eslint-disable @typescript-eslint/no-require-imports */

import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

jest.mock("expo/config-plugins", () => ({
  withDangerousMod: (c: unknown) => c,
  withAppBuildGradle: (c: unknown) => c,
  withGradleProperties: (c: unknown) => c,
  withAndroidManifest: (c: unknown) => c,
}));

const plugin = require("../with-bigmoe-engine");
const mobile = path.join(__dirname, "..", "..");

const files = (root: string): string[] =>
  !fs.existsSync(root) ? [] : fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).replace(/\\/g, "/"))
    .sort();

describe("the generated tree", () => {
  let project: string;
  let android: string;
  let libraries: Record<string, string>;
  const licenses = Object.fromEntries(plugin.LICENSES.map((n: string) => [n, createHash("sha256").update("licence").digest("hex")]));
  const sync = (on: boolean) => plugin.syncFiles(project, android, on, libraries, undefined, licenses);

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "bigmoe-plugin-"));
    android = path.join(project, "android");
    fs.cpSync(path.join(mobile, plugin.SOURCE_DIR), path.join(project, plugin.SOURCE_DIR), { recursive: true });
    const pack = path.join(project, plugin.PACKAGE_DIR);
    fs.mkdirSync(path.join(pack, "licenses"), { recursive: true });
    libraries = {};
    for (const name of Object.keys(plugin.LIBRARIES)) {
      fs.writeFileSync(path.join(pack, name), `bytes of ${name}`);
      libraries[name] = createHash("sha256").update(`bytes of ${name}`).digest("hex");
    }
    for (const name of plugin.LICENSES) {
      fs.mkdirSync(path.dirname(path.join(pack, "licenses", name)), { recursive: true });
      fs.writeFileSync(path.join(pack, "licenses", name), "licence");
    }
  });
  afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

  it("gets both libraries, the Kotlin, the licences and the network rule, and gives all of it back", () => {
    sync(true);
    const made = files(android);
    for (const name of Object.keys(libraries)) expect(made).toContain(`app/src/main/jniLibs/arm64-v8a/${name}`);
    expect(made).toContain("app/src/main/java/com/postcog/lodnarb/LodnarbBigMoeModule.kt");
    expect(made.filter((f) => f.includes("assets/licenses/bigmoe/"))).toHaveLength(plugin.LICENSES.length + 1);
    sync(false);
    expect(files(android)).toEqual([]);
  });

  it("stops the build for a licence text that the app would not carry", () => {
    fs.writeFileSync(path.join(project, plugin.PACKAGE_DIR, "licenses", "New-LICENSE"), "licence");
    expect(() => sync(true)).toThrow(/New-LICENSE is new/);
  });

  it("stops the build for a licence text that is missing or not the pinned one", () => {
    const file = path.join(project, plugin.PACKAGE_DIR, "licenses", "picolibc-NOTICES.txt");
    fs.writeFileSync(file, "shorter");
    expect(() => sync(true)).toThrow(/picolibc-NOTICES.txt is not the pinned text/);
    fs.rmSync(file);
    expect(() => sync(true)).toThrow(/picolibc-NOTICES.txt is missing/);
    expect(files(android)).toEqual([]);
  });

  it("allows unencrypted traffic to this phone only, in a release build", () => {
    sync(true);
    const xml = fs.readFileSync(path.join(android, "app/src/main/res/xml/lodnarb_bigmoe_network.xml"), "utf8");
    expect(xml).toContain('<base-config cleartextTrafficPermitted="false" />');
    expect(xml.match(/<domain [^>]*>([^<]*)</g)).toEqual(['<domain includeSubdomains="false">127.0.0.1<']);
  });

  it("stops the build for a missing or a replaced library, before anything is copied", () => {
    const second = path.join(project, plugin.PACKAGE_DIR, Object.keys(libraries)[1]);
    fs.writeFileSync(second, "another build");
    expect(() => sync(true)).toThrow(/not the pinned file/);
    fs.rmSync(second);
    expect(() => sync(true)).toThrow(/is missing/);
    expect(files(android)).toEqual([]);
  });
});

it("is off by default and does not need the GenieX build", () => {
  const before = { ...process.env };
  try {
    delete process.env.LODNARB_ENABLE_BIGMOE;
    delete process.env.LODNARB_ENABLE_NPU;
    expect(plugin.requested()).toBe(false);
    expect(() => plugin({})).not.toThrow();
    process.env.LODNARB_ENABLE_BIGMOE = "1";
    expect(plugin.gradleBlock()).toContain("useLegacyPackaging = true");
    expect(() => plugin({})).not.toThrow();
  } finally {
    process.env = before;
  }
});

it("pins exactly the pair, in the one file for it", () => {
  const pins = JSON.parse(fs.readFileSync(path.join(mobile, "plugins", "bigmoe-engine-hashes.json"), "utf8"));
  expect(plugin.LIBRARIES).toEqual(pins);
  expect(Object.keys(pins)).toEqual(["libbestagon-bigmoe-server.so", "libbestagon-bigmoe-htp-v81.so"]);
  for (const hash of Object.values(pins)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
});

it("pins the licences of everything in the two files, and YuE2's copy of the notice is the same text", () => {
  for (const part of ["Android-NDK/", "Bestagon-", "BigMoeOnEdge-", "llama.cpp-LICENSE", "llama.cpp-vendor/", "picolibc-", "Bestagon-third-party/LLVM-compiler-rt"]) {
    expect(plugin.LICENSES.some((n: string) => n.startsWith(part))).toBe(true);
  }
  const pins = require("../bigmoe-engine-licenses.json");
  for (const hash of Object.values(pins)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  expect(require("../music-engine-hashes.json").licenses["Bestagon-NOTICE"]).toBe(pins["Bestagon-NOTICE"]);
  // Two texts may not end up in one file of the app.
  expect(new Set(plugin.LICENSES.map(plugin.licenseAsset)).size).toBe(plugin.LICENSES.length);
});

it("supports suspending only when the pin says suspend: true, as today's does", () => {
  expect(plugin.supportsSuspend()).toBe(true);
  expect(plugin.supportsSuspend({ repository: "lodlock/Bestagon", commit: "x" })).toBe(false);
  expect(plugin.supportsSuspend({ repository: "lodlock/Bestagon", commit: "x", suspend: true })).toBe(true);
  expect(plugin.capabilitiesKotlin(false)).toContain("SUPPORTS_SUSPEND: Boolean = false");
  expect(plugin.capabilitiesKotlin(true)).toContain("SUPPORTS_SUSPEND: Boolean = true");
});

it("puts the Gradle block in once and takes it out again", () => {
  const original = "apply plugin: 'com.android.application'\n";
  const once = plugin.injectBlock(original, plugin.gradleBlock());
  expect(plugin.injectBlock(once, plugin.gradleBlock())).toBe(once);
  for (const hash of Object.values(plugin.LIBRARIES)) expect(once).toContain(hash);
  expect(plugin.injectBlock(once, null).trim()).toBe(original.trim());
});

describe("the manifest", () => {
  const manifest = () => ({ manifest: { application: [{ $: { "android:name": ".MainApplication" } }] } });

  it("is changed once, and changed back", () => {
    const m = manifest();
    plugin.applyManifest(m, true);
    const once = JSON.stringify(m);
    expect(JSON.stringify(plugin.applyManifest(m, true))).toBe(once);
    expect(once).toContain(plugin.NETWORK_REFERENCE);
    expect(once).toContain("libcdsprpc.so");
    plugin.applyManifest(m, false);
    expect(m.manifest.application).toEqual(manifest().manifest.application);
  });

  it("does not replace a network rule of somebody else", () => {
    const m = manifest();
    (m.manifest.application[0].$ as Record<string, string>)["android:networkSecurityConfig"] = "@xml/other";
    expect(() => plugin.applyManifest(m, true)).toThrow(/already has a network security config/);
    plugin.applyManifest(m, false);
    expect(JSON.stringify(m)).toContain("@xml/other");
  });
});

it("is registered in the app, and its package folder is ignored by Git", () => {
  const { expo } = JSON.parse(fs.readFileSync(path.join(mobile, "app.json"), "utf8"));
  expect(expo.plugins).toContain("./plugins/with-bigmoe-engine");
  expect(fs.readFileSync(path.join(mobile, ".gitignore"), "utf8")).toContain("/native/bigmoe-package/");
});
