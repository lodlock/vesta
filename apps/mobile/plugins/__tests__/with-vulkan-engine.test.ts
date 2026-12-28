// The Vulkan engine's prebuild step: off by default, reversible, and only with the file its build recorded.

/* eslint-disable @typescript-eslint/no-require-imports */

import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

jest.mock("expo/config-plugins", () => ({
  withDangerousMod: (c: unknown) => c, withAppBuildGradle: (c: unknown) => c,
  withGradleProperties: (c: unknown) => c, withAndroidManifest: (c: unknown) => c,
}));

const plugin = require("../with-vulkan-engine");
const bigMoe = require("../with-bigmoe-engine");
const { configureArguments } = require("../../scripts/build-vulkan-engine");
const mobile = path.join(__dirname, "..", "..");
const LIBRARY = `lib/arm64-v8a/${plugin.LIBRARY}`;

const files = (root: string): string[] =>
  !fs.existsSync(root) ? [] : fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => path.relative(root, path.join(e.parentPath, e.name)).replace(/\\/g, "/"));

describe("the generated tree", () => {
  let project: string;
  let android: string;
  let pack: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "vulkan-plugin-"));
    android = path.join(project, "android");
    pack = path.join(project, plugin.PACKAGE_DIR);
    fs.cpSync(path.join(mobile, plugin.SOURCE_DIR), path.join(project, plugin.SOURCE_DIR), { recursive: true });
    fs.mkdirSync(path.join(pack, "licenses"), { recursive: true });
    fs.writeFileSync(path.join(pack, plugin.LIBRARY), "engine");
    fs.writeFileSync(path.join(pack, "engine.json"),
      JSON.stringify([{ path: LIBRARY, sha256: createHash("sha256").update("engine").digest("hex") }]));
    for (const name of Object.keys(plugin.LICENSES)) fs.writeFileSync(path.join(pack, "licenses", name), "licence");
  });
  afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

  it("gets the engine, the Kotlin, the licences and the network rule, and gives all of it back", () => {
    plugin.syncFiles(project, android, true);
    const made = files(android);
    expect(made).toContain(`app/src/main/jniLibs/arm64-v8a/${plugin.LIBRARY}`);
    expect(made).toContain("app/src/main/java/com/postcog/lodnarb/LodnarbVulkanModule.kt");
    expect(made.filter((f) => f.includes("assets/licenses/vulkan/"))).toHaveLength(Object.keys(plugin.LICENSES).length);
    const xml = fs.readFileSync(path.join(android, "app/src/main/res/xml/lodnarb_vulkan_network.xml"), "utf8");
    expect(xml).toContain('<base-config cleartextTrafficPermitted="false" />');
    expect(xml.match(/<domain [^>]*>([^<]*)</g)).toEqual(['<domain includeSubdomains="false">127.0.0.1<']);
    plugin.syncFiles(project, android, false);
    expect(files(android)).toEqual([]);
  });

  it("stops for another file than the recorded one, and for a missing licence", () => {
    fs.rmSync(path.join(pack, "licenses", "glslang.txt"));
    expect(() => plugin.syncFiles(project, android, true)).toThrow(/glslang.txt is missing/);
    fs.writeFileSync(path.join(pack, "licenses", "glslang.txt"), "licence");
    fs.writeFileSync(path.join(pack, plugin.LIBRARY), "other");
    expect(() => plugin.syncFiles(project, android, true)).toThrow(/is not the file engine.json names/);
  });
});

it("is off unless asked for, and puts its Gradle block in once and out again", () => {
  expect(plugin.requested({})).toBe(false);
  const before = "android {\n}\n";
  const block = plugin.gradleBlock("a".repeat(64));
  const once = plugin.injectBlock(before, block);
  expect(plugin.injectBlock(once, block)).toBe(once);
  expect(once).toContain("useLegacyPackaging = true");
  expect(plugin.injectBlock(once, null).trim()).toBe(before.trim());
});

describe("the manifest", () => {
  const empty = () => ({ manifest: { application: [{ $: {} as Record<string, string> }], "uses-permission": [] } });
  const network = (m: ReturnType<typeof empty>) => m.manifest.application[0].$["android:networkSecurityConfig"];

  it("has the rule for this phone, and leaves the place to BigMoE's when both are in the app", () => {
    expect(network(plugin.applyManifest(empty(), true))).toBe(plugin.NETWORK_REFERENCE);
    const both = plugin.applyManifest(plugin.applyManifest(empty(), true), true, true);
    expect(network(both)).toBeUndefined();
    expect(network(bigMoe.applyManifest(both, true))).toBe(bigMoe.NETWORK_REFERENCE);
    expect(network(plugin.applyManifest(plugin.applyManifest(empty(), true), false))).toBeUndefined();
  });

  it("replaces no rule of another", () => {
    const other = empty();
    other.manifest.application[0].$["android:networkSecurityConfig"] = "@xml/other";
    expect(() => plugin.applyManifest(other, true)).toThrow(/already has a network security config/);
  });
});

it("is built from named commits, for processors without i8mm and pages of 16 KB", () => {
  const sources = JSON.parse(fs.readFileSync(path.join(mobile, "native/vulkan-engine/sources.json"), "utf8"));
  for (const s of Object.values(sources) as { url: string; commit: string }[]) {
    expect(s.url).toMatch(/^https:\/\/github\.com\//);
    expect(s.commit).toMatch(/^[0-9a-f]{40}$/);
  }
  const args = configureArguments({ work: "w", source: "s", build: "b", headers: "h", ndk: "n", ninja: "x" }).join(" ");
  expect(args).toContain("-DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod ");
  expect(args).toContain("-ffile-prefix-map=w=.");
  expect(args).toContain("max-page-size=16384");
});
