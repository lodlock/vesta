// Unit tests for plugins/with-music-engine.js (brief 044 §B).

/* eslint-disable @typescript-eslint/no-require-imports */

import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const JSZip = require("jszip");
const plugin = require("../with-music-engine");
const mobile = path.join(__dirname, "..", "..");

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

async function makeFakePackage(dir: string) {
  const engineBytes = Buffer.from("fake-yue2engine");
  const probeBytes = Buffer.from("fake-yue2probe");
  const zip = new JSZip();
  zip.file("jni/arm64-v8a/libyue2engine.so", engineBytes);
  zip.file("jni/arm64-v8a/libyue2probe.so", probeBytes);
  const aarBytes: Buffer = await zip.generateAsync({ type: "nodebuffer" });
  const htpSha = "b".repeat(64);
  fs.mkdirSync(path.join(dir, "licenses"), { recursive: true });
  fs.writeFileSync(path.join(dir, "yue2.aar"), aarBytes);
  fs.writeFileSync(path.join(dir, "licenses", "YuE2-LICENSE"), "license");
  const pins = {
    aar: { file: "yue2.aar", sha256: sha(aarBytes), yue2_tree: "a".repeat(40), yue2_cpp_commit: "c".repeat(40), llama_commit: "d".repeat(40) },
    native: { "libyue2engine.so": sha(engineBytes), "libyue2probe.so": sha(probeBytes) },
    needs: { library: "libbestagon-bigmoe-htp-v81.so", sha256: htpSha, interface_sha256: "e".repeat(64) },
    licenses: { "YuE2-LICENSE": sha("license") },
  };
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({ sha256: pins.aar.sha256, needs: { sha256: htpSha } }),
  );
  const bigmoeHashes = { "libbestagon-bigmoe-server.so": "f".repeat(64), "libbestagon-bigmoe-htp-v81.so": htpSha };
  return { pins, bigmoeHashes };
}

describe("with-music-engine plugin", () => {
  let root: string;
  let android: string;
  let pkg: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "music-plugin-"));
    android = path.join(root, "android");
    pkg = path.join(root, "pkg");
    fs.cpSync(path.join(mobile, plugin.SOURCE_DIR), path.join(root, plugin.SOURCE_DIR), { recursive: true });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("is off by default so LODNARB builds cleanly without the AAR", () => {
    const before = process.env[plugin.ENV];
    try {
      delete process.env[plugin.ENV];
      expect(plugin.requested()).toBe(false);
    } finally {
      if (before === undefined) delete process.env[plugin.ENV];
      else process.env[plugin.ENV] = before;
    }
  });

  it("copies AAR, Kotlin bridge, tests, and licenses when hashes match, and removes all when disabled", async () => {
    const { pins, bigmoeHashes } = await makeFakePackage(pkg);
    await plugin.syncFiles(root, android, true, { packageDir: pkg, musicPins: pins, bigmoeHashes });
    expect(fs.existsSync(path.join(android, plugin.AAR_DEST))).toBe(true);
    expect(fs.existsSync(path.join(android, "app/src/main/java/com/postcog/lodnarb/LodnarbMusicModule.kt"))).toBe(true);
    expect(fs.existsSync(path.join(android, "app/src/test/java/com/postcog/lodnarb/MusicBridgeCoreTest.kt"))).toBe(true);
    expect(fs.existsSync(path.join(android, "app/src/main/assets/licenses/music/YuE2-LICENSE"))).toBe(true);

    await plugin.syncFiles(root, android, false, { packageDir: pkg, musicPins: pins, bigmoeHashes });
    expect(fs.existsSync(path.join(android, plugin.AAR_DEST))).toBe(false);
    expect(fs.existsSync(path.join(android, "app/src/main/java/com/postcog/lodnarb/LodnarbMusicModule.kt"))).toBe(false);
  });

  it("stops the build when the Bestagon NPU library hash does not match", async () => {
    const { pins, bigmoeHashes } = await makeFakePackage(pkg);
    const wrong = { ...bigmoeHashes, "libbestagon-bigmoe-htp-v81.so": "0".repeat(64) };
    await expect(plugin.syncFiles(root, android, true, { packageDir: pkg, musicPins: pins, bigmoeHashes: wrong }))
      .rejects.toThrow(/Bestagon library mismatch/);
  });

  it("stops the build when the AAR SHA-256 is wrong", async () => {
    const { pins, bigmoeHashes } = await makeFakePackage(pkg);
    fs.writeFileSync(path.join(pkg, "yue2.aar"), "tampered");
    await expect(plugin.syncFiles(root, android, true, { packageDir: pkg, musicPins: pins, bigmoeHashes }))
      .rejects.toThrow(/SHA-256 mismatch/);
  });

  it("C4: stops the build on unknown, tampered, or missing license files", async () => {
    const { pins, bigmoeHashes } = await makeFakePackage(pkg);
    // 1. Unknown file in licenses/
    fs.writeFileSync(path.join(pkg, "licenses", "UNKNOWN.txt"), "extra");
    await expect(plugin.syncFiles(root, android, true, { packageDir: pkg, musicPins: pins, bigmoeHashes }))
      .rejects.toThrow(/Unknown license file/);
    fs.unlinkSync(path.join(pkg, "licenses", "UNKNOWN.txt"));

    // 2. Tampered pinned license file
    fs.writeFileSync(path.join(pkg, "licenses", "YuE2-LICENSE"), "tampered");
    await expect(plugin.syncFiles(root, android, true, { packageDir: pkg, musicPins: pins, bigmoeHashes }))
      .rejects.toThrow(/License SHA-256 mismatch/);

    // 3. Missing pinned license file
    fs.unlinkSync(path.join(pkg, "licenses", "YuE2-LICENSE"));
    await expect(plugin.syncFiles(root, android, true, { packageDir: pkg, musicPins: pins, bigmoeHashes }))
      .rejects.toThrow(/Missing pinned license file/);
  });

  it("patches MainApplication.onCreate once for :yue2engine and removes it cleanly", () => {
    const src = [
      "class MainApplication : Application() {",
      "  override fun onCreate() {",
      "    super.onCreate()",
      "    initSomething()",
      "  }",
      "}",
    ].join("\n");
    const patched = plugin.patchMainApplication(src, true);
    expect(patched).toContain(":yue2engine");
    expect(patched.indexOf("super.onCreate()")).toBeLessThan(patched.indexOf(":yue2engine"));
    expect(patched.indexOf(":yue2engine")).toBeLessThan(patched.indexOf("initSomething()"));
    expect(plugin.patchMainApplication(patched, true)).toBe(patched);
    expect(plugin.patchMainApplication(patched, false)).toBe(src);
  });

  it("injects and removes the Gradle block idempotently", () => {
    const base = "apply plugin: 'com.android.application'\n";
    const once = plugin.injectBlock(base, plugin.gradleBlock());
    expect(once).toContain("libs/yue2.aar");
    expect(once).toContain("useLegacyPackaging = true");
    expect(plugin.injectBlock(once, plugin.gradleBlock())).toBe(once);
    expect(plugin.injectBlock(once, null).trim()).toBe(base.trim());
  });

  it("works without the music engine even with today's repo pins", async () => {
    await expect(plugin.syncFiles(root, android, false)).resolves.toBeUndefined();
    const props = plugin.applyMusicGradleProperties(
      [{ type: "property", key: "android.compileSdkVersion", value: "35" }],
      false,
    );
    expect(props.find((p: { key: string }) => p.key === plugin.MIN_SDK_PROPERTY)).toBeUndefined();
    expect(props.find((p: { key: string }) => p.key === "lodnarb.music")).toBeUndefined();
  });

  it("raises minSdk to 27 only with music enabled and rejects compileSdk below 36 or minSdk below 27", () => {
    const raised = plugin.applyMusicGradleProperties([], true);
    expect(raised).toEqual(
      expect.arrayContaining([
        { type: "property", key: "lodnarb.music", value: "true" },
        { type: "property", key: plugin.MIN_SDK_PROPERTY, value: "27" },
      ]),
    );
    const higherKept = plugin.applyMusicGradleProperties(
      [{ type: "property", key: plugin.MIN_SDK_PROPERTY, value: "29" }],
      true,
    );
    expect(higherKept.find((p: { key: string }) => p.key === plugin.MIN_SDK_PROPERTY)?.value).toBe("29");

    expect(() =>
      plugin.applyMusicGradleProperties([{ type: "property", key: plugin.COMPILE_SDK_PROPERTY, value: "35" }], true),
    ).toThrow(/compileSdk 36/);
    expect(() =>
      plugin.applyMusicGradleProperties([{ type: "property", key: plugin.COMPILE_SDK_PROPERTY, value: "36" }], true),
    ).not.toThrow();

    expect(() => plugin.checkMusicSdkInGradle("android { compileSdk 35 }", true)).toThrow(/compileSdk 36/);
    expect(() => plugin.checkMusicSdkInGradle("android { compileSdk 36\n minSdk 24 }", true)).toThrow(/minSdk 27/);
    expect(() => plugin.checkMusicSdkInGradle("android { compileSdk 35\n minSdk 24 }", false)).not.toThrow();
    expect(() => plugin.checkMusicSdkInGradle("android { compileSdk 36\n minSdk 27 }", true)).not.toThrow();
  });

  it("with-system-actions preserves minSdkVersion=27 when lodnarb.music=true (LIFO mod ordering)", () => {
    const sysSrc = fs.readFileSync(path.join(mobile, "plugins/with-system-actions.js"), "utf8");
    expect(sysSrc).toContain('item.key === "lodnarb.music" && item.value === "true"');
    expect(sysSrc).toContain("if (npu || musicEnabled)");
  });

  it("with-needle-router removes only its own tests when off, leaving Music and BigMoE tests intact", () => {
    const withRouter = require("../with-needle-router");
    const testDir = path.join(android, "app/src/test/java/com/postcog/lodnarb");
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(path.join(testDir, "MusicBridgeCoreTest.kt"), "// music");
    fs.writeFileSync(path.join(testDir, "BigMoeEngineProcessTest.kt"), "// bigmoe");
    fs.writeFileSync(path.join(testDir, "RouterHostCoreTest.kt"), "// router");

    const before = process.env.LODNARB_ENABLE_ROUTER;
    delete process.env.LODNARB_ENABLE_ROUTER;
    try {
      const cfg = withRouter({ name: "test", slug: "test", mods: {} });
      const mod = cfg.mods?.android?.dangerous;
      if (typeof mod === "function") {
        // Run the dangerous mod synchronously/async with our temp android root.
        const maybe = mod({ modRequest: { projectRoot: root, platformProjectRoot: android }, modResults: {} });
        if (maybe && typeof maybe.then === "function") {
          return maybe.then(() => {
            expect(fs.existsSync(path.join(testDir, "RouterHostCoreTest.kt"))).toBe(false);
            expect(fs.existsSync(path.join(testDir, "MusicBridgeCoreTest.kt"))).toBe(true);
            expect(fs.existsSync(path.join(testDir, "BigMoeEngineProcessTest.kt"))).toBe(true);
          });
        }
      }
    } finally {
      if (before === undefined) delete process.env.LODNARB_ENABLE_ROUTER;
      else process.env.LODNARB_ENABLE_ROUTER = before;
    }
    const routerSrc = fs.readFileSync(path.join(mobile, "plugins/with-needle-router.js"), "utf8");
    expect(routerSrc).not.toMatch(/function removeEmptyUpTo\(dir, stopAt\)\s*\{\s*removeIfPresent\(dir\)/);
  });
});
