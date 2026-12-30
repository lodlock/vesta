// The expo-build-properties settings LODNARB's native build depends on.
//
// Both are configuration, not code, which is exactly why they need a test:
// deleting a line from app.json produces a build that still succeeds.
//
// - CMake 3.31.6: AGP's default CMake 3.22.1 bundles a Ninja without Windows
//   long-path support, and the app, llama.rn and expo-modules-core native builds
//   fail with "Filename longer than 260 characters" from a worktree path. 3.31.6
//   ships Ninja 1.12.1. ExpoRootProjectPlugin applies `android.cmakeVersion` to
//   the app and every Android library subproject.
// - R8 keep rules: R8 is on by default since SDK 58. GenieX and LiteRT-LM ship no
//   consumer rules, and their JNI resolves Java classes and members by name;
//   build 1201, made without these rules, had renamed them.

import * as fs from "fs";
import * as path from "path";

type PluginEntry = string | [string, Record<string, unknown>];

const appJson = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "..", "..", "app.json"), "utf8"),
) as { expo: { plugins: PluginEntry[] } };

function buildProperties(): { android?: Record<string, unknown> } {
  const entry = appJson.expo.plugins.find(
    (p): p is [string, Record<string, unknown>] => Array.isArray(p) && p[0] === "expo-build-properties",
  );
  if (!entry) throw new Error("expo-build-properties is not configured in app.json");
  return entry[1] as { android?: Record<string, unknown> };
}

describe("expo-build-properties in app.json", () => {
  it("declares CMake 3.31.6 for every native module", () => {
    expect(buildProperties().android?.cmakeVersion).toBe("3.31.6");
  });

  it("does not quietly turn R8 off", () => {
    // An opt-out must be a deliberate, documented change, not a stray line.
    expect(buildProperties().android?.enableMinifyInReleaseBuilds).toBeUndefined();
  });

  describe("R8 keep rules", () => {
    const rules = String(buildProperties().android?.extraProguardRules ?? "");

    it.each([
      "-keep class com.geniex.** { *; }",
      "-keep class com.google.ai.edge.litertlm.** { *; }",
      "-keep class com.postcog.lodnarb.** { *; }",
      "-keep class com.postcog.lodnarb.LodnarbNpuModule { public <init>(com.facebook.react.bridge.ReactApplicationContext); }",
      "-keep class com.postcog.lodnarb.LodnarbRouterModule { public <init>(com.facebook.react.bridge.ReactApplicationContext); }",
      "-keepnames class * extends java.lang.Throwable",
      "-keep class com.postcog.yue2.runtime.engine.NativeEngine$LineListener { void onLine(byte[]); }",
      "-keepclassmembers class * implements com.postcog.yue2.runtime.engine.NativeEngine$LineListener { void onLine(byte[]); }",
    ])("keeps %s", (rule) => {
      expect(rules.split("\n")).toContain(rule);
    });
  });
});
