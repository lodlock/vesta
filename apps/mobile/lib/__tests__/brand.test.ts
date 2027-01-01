import fs from "fs";
import path from "path";
import { DEFAULT_ASSISTANT_NAME, PLATFORM } from "../brand";
import { buildStablePrefix } from "../orchestrator/prompt-builder";

const MOBILE = path.resolve(__dirname, "..", "..");
const appJson = JSON.parse(fs.readFileSync(path.join(MOBILE, "app.json"), "utf8")).expo;

describe("LODNARB platform identity", () => {
  it("agrees with app.json", () => {
    expect(appJson.name).toBe(PLATFORM.productName);
    expect(appJson.slug).toBe("lodnarb");
    expect(appJson.scheme).toBe(PLATFORM.scheme);
    expect(appJson.android.package).toBe(PLATFORM.applicationId);
    expect(appJson.version).toBe("0.4.1");
  });

  it("carries no upstream EAS owner or project association", () => {
    expect(appJson.owner).toBeUndefined();
    expect(appJson.extra?.eas).toBeUndefined();
  });

  it("the Kotlin namespace is the application id, and every Kotlin source declares it", () => {
    const dirs = ["native/android/src/main/java/com/postcog/lodnarb", "native/android-npu", "native/android-router"];
    for (const d of dirs) {
      for (const f of fs.readdirSync(path.join(MOBILE, d)).filter((n) => n.endsWith(".kt"))) {
        const src = fs.readFileSync(path.join(MOBILE, d, f), "utf8");
        expect({ f, pkg: /^package (\S+)/m.exec(src)?.[1] }).toEqual({ f, pkg: PLATFORM.applicationId });
      }
    }
  });

  it("JNI symbols and the AIDL package match the namespace", () => {
    const jni = fs.readFileSync(path.join(MOBILE, "native/android-router/cpp/needle/needle_jni.cpp"), "utf8");
    const symbols = jni.match(/Java_[A-Za-z0-9_]+/g) ?? [];
    expect(symbols.length).toBeGreaterThan(0);
    for (const s of symbols) expect(s.startsWith("Java_com_postcog_lodnarb_NeedleNative_")).toBe(true);
    const aidlDir = path.join(MOBILE, "native/android-router/aidl/com/postcog/lodnarb");
    for (const f of fs.readdirSync(aidlDir)) {
      expect(fs.readFileSync(path.join(aidlDir, f), "utf8")).toMatch(/^package com\.postcog\.lodnarb;/m);
    }
  });

  it("R8 keeps the classes SystemActionsPackage loads by name", () => {
    const rules: string = appJson.plugins.find((p: unknown) => Array.isArray(p) && p[0] === "expo-build-properties")[1]
      .android.extraProguardRules;
    const pkg = fs.readFileSync(
      path.join(MOBILE, "native/android/src/main/java/com/postcog/lodnarb/SystemActionsPackage.kt"),
      "utf8",
    );
    const reflective = [...pkg.matchAll(/"(com\.postcog\.lodnarb\.[A-Za-z]+)"/g)].map((m) => m[1]);
    expect(reflective.sort()).toEqual([
      "com.postcog.lodnarb.LodnarbBigMoeModule", "com.postcog.lodnarb.LodnarbModuleHostModule",
      "com.postcog.lodnarb.LodnarbMusicModule", "com.postcog.lodnarb.LodnarbNpuModule",
      "com.postcog.lodnarb.LodnarbRouterModule", "com.postcog.lodnarb.LodnarbVulkanModule",
    ]);
    for (const cls of reflective) expect(rules).toContain(`-keep class ${cls} {`);
    expect(rules).toContain("-keep class com.postcog.lodnarb.** { *; }");
    expect(rules).not.toMatch(/cosmico|vesta/i);
  });

  it("the system prompt names the default assistant, in both languages", () => {
    expect(buildStablePrefix("en")).toMatch(new RegExp(`^You are ${DEFAULT_ASSISTANT_NAME}, `));
    expect(buildStablePrefix("it")).toMatch(new RegExp(`^Sei ${DEFAULT_ASSISTANT_NAME}, `));
  });
});
