// The public profile's generated tree, made by the real plugins.

/* eslint-disable @typescript-eslint/no-require-imports */

import fs from "fs";
import os from "os";
import path from "path";
import { DEFAULT_ENV, FULL_ENV, PUBLIC_ENV, TREE_FILES, editTreeFile, generateTree, setTreeProperty } from "./fixtures/generated-tree";

const features = require("../build-features");
const pub = require("../public-build");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-public-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const read = (android: string, rel: string) => fs.readFileSync(path.join(android, rel), "utf8");
const problems = (profile: string, android: string): string =>
  JSON.stringify(features.verifyTree(android, profile));

describe("the public profile", () => {
  it("compiles llama.rn from source, drops its DSP parts and has no GenieX", async () => {
    const android = await generateTree(path.join(root, "public"), PUBLIC_ENV);
    const props = read(android, "gradle.properties");
    expect(props).toMatch(/^rnllamaBuildFromSource=true$/m);
    expect(props).toMatch(/^reactNativeArchitectures=arm64-v8a$/m);
    expect(props).toMatch(/^expo\.useLegacyPackaging=true$/m);
    expect(props).toMatch(/^lodnarb\.features\.publicBuild=true$/m);
    expect(props).toMatch(/^lodnarb\.features\.npu=false$/m);
    const gradle = read(android, TREE_FILES.BUILD_GRADLE);
    expect(gradle).toContain("syncRNLlamaHtpAssets");
    expect(gradle).not.toMatch(/geniex/i);
    const manifest = read(android, TREE_FILES.MANIFEST);
    expect(manifest).toMatch(/uses-native-library[^>]*libcdsprpc\.so[^>]*tools:node="remove"/);
    expect(features.verifyTree(android, "public")).toMatchObject({ ok: true });
    expect(features.verifyTree(android, "default")).toMatchObject({ ok: false });
  });

  it("leaves the other profiles without any trace of it", async () => {
    for (const [name, env] of [["default", DEFAULT_ENV], ["full", FULL_ENV]] as const) {
      const android = await generateTree(path.join(root, name), env);
      expect(read(android, "gradle.properties")).not.toContain("rnllamaBuildFromSource");
      expect(read(android, TREE_FILES.BUILD_GRADLE)).not.toContain("lodnarb public build");
      expect(read(android, TREE_FILES.MANIFEST)).not.toContain("libcdsprpc.so");
      expect(features.verifyTree(android, name)).toMatchObject({ ok: true });
      expect(features.verifyTree(android, "public")).toMatchObject({ ok: false });
    }
  });

  it("is refused together with the NPU", async () => {
    await expect(generateTree(path.join(root, "both"), { ...PUBLIC_ENV, LODNARB_ENABLE_NPU: "1" })).rejects.toThrow(
      "must not contain Qualcomm's GenieX",
    );
  });

  it("the tree check notices each part that was undone", async () => {
    const android = await generateTree(path.join(root, "undone"), PUBLIC_ENV);
    setTreeProperty(android, "rnllamaBuildFromSource", null);
    expect(problems("public", android)).toContain("rnllamaBuildFromSource");
    setTreeProperty(android, "rnllamaBuildFromSource", "true");
    editTreeFile(android, TREE_FILES.BUILD_GRADLE, (t) => t.replace("task.enabled = false", ""));
    expect(problems("public", android)).toContain("public-build Gradle block");
    fs.mkdirSync(path.join(android, pub.HTP_ASSETS_DIR), { recursive: true });
    expect(problems("public", android)).toContain("DSP libraries in the assets");
  });
});

describe("the declaration of the phone's DSP library", () => {
  type Entry = { $: Record<string, string> };
  const manifest = (entries: Entry[]) => ({ $: {}, application: [{ $: {}, "uses-native-library": entries }] });
  const declared = { $: { "android:name": "libcdsprpc.so", "android:required": "false" } };

  it("is removed in a public build, and kept once, as optional, with the Bestagon engine", () => {
    const entries = (m: ReturnType<typeof manifest>) => m.application[0]["uses-native-library"];
    expect(entries(pub.setDspDeclaration(manifest([declared]), true))).toEqual([
      { $: { "android:name": "libcdsprpc.so", "tools:node": "remove" } },
    ]);
    expect(entries(pub.setDspDeclaration(manifest([declared]), true, true))).toEqual([declared]);
    expect(entries(pub.setDspDeclaration(manifest([]), true, true))).toEqual([declared]);
  });

  it("passes the tree check only with the engine's mark", async () => {
    const android = await generateTree(path.join(root, "engine"), PUBLIC_ENV);
    editTreeFile(android, TREE_FILES.MANIFEST, (t) =>
      t.replace(/(libcdsprpc\.so"[^>]*)tools:node="remove"/, '$1android:required="false"'),
    );
    expect(problems("public", android)).toContain("declaration of libcdsprpc.so");
    setTreeProperty(android, "lodnarb.bigmoe", "true");
    expect(features.verifyTree(android, "public")).toMatchObject({ ok: true });
  });
});

describe("the Gradle block", () => {
  it("goes in once and comes out completely", () => {
    const before = "android {\n}\n";
    const once = pub.injectPublicBuildBlock(before, pub.GRADLE_BLOCK);
    expect(pub.injectPublicBuildBlock(once, pub.GRADLE_BLOCK)).toBe(once);
    expect(pub.injectPublicBuildBlock(once, null).trim()).toBe(before.trim());
    expect(() => pub.injectPublicBuildBlock(pub.BLOCK_START, null)).toThrow("not its end");
  });
});

// The switches above are llama.rn's own. If an update renames one, the public
// build would silently use the prebuilt libraries again (the gate would still
// refuse the APK, after a long build).
it("llama.rn still has the switches this relies on", () => {
  const dir = path.dirname(require.resolve("llama.rn/package.json"));
  const gradle = fs.readFileSync(path.join(dir, "android", "build.gradle"), "utf8");
  expect(gradle).toContain("rnllamaBuildFromSource");
  expect(gradle).toContain("syncRNLlamaHtpAssets");
  expect(gradle).toContain("HEXAGON_SDK_ROOT");
  expect(gradle).toContain(".hexagon-sdk/6.4.0.2");
});
