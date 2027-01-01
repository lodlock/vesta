// R8 / keep-rules check for Brief 079 Part A:
// verifies that every YuE2 class/function used by LodnarbMusicModule is directly referenced
// from the kept bridge class (no reflection) and present in the pinned yue2.aar when available.

import fs from "fs";
import JSZip from "jszip";
import path from "path";

const MOBILE_ROOT = path.resolve(__dirname, "../..");
const APP_JSON_PATH = path.join(MOBILE_ROOT, "app.json");
const MODULE_KT_PATH = path.join(MOBILE_ROOT, "native/android-music/LodnarbMusicModule.kt");
const AAR_CANDIDATES = [
  path.join(MOBILE_ROOT, "native/music-package/yue2.aar"),
  path.resolve(MOBILE_ROOT, "../../../../YuE2-Android/.local/aar/out-r83c/yue2.aar"),
  path.resolve(MOBILE_ROOT, "../../../../trip-build/apps/mobile/native/music-package/yue2.aar"),
];

const PART_A_CLASSES = [
  "com/postcog/yue2/core/engine/ScoreAdherenceMode.class",
  "com/postcog/yue2/core/engine/SamplingParams.class",
  "com/postcog/yue2/core/engine/EngineOptions.class",
  "com/postcog/yue2/core/engine/HeatMode.class",
  "com/postcog/yue2/core/engine/NpuMemoryCheck.class",
  "com/postcog/yue2/core/engine/EngineRequest.class",
  "com/postcog/yue2/core/preflight/ScoreDuration.class",
  "com/postcog/yue2/core/preflight/SongPreflight.class",
  "com/postcog/yue2/core/preflight/AbcInLyricsCheck.class",
  "com/postcog/yue2/runtime/library/SongDetails.class",
  "com/postcog/yue2/core/song/SongTags.class",
  "com/postcog/yue2/core/abc/NativeAbc.class",
  "com/postcog/yue2/core/abc/MidiFile.class",
  "com/postcog/yue2/core/abc/convert/ScoreComparison.class",
  "com/postcog/yue2/core/engine/SongFix.class",
  "com/postcog/yue2/core/engine/EndingPlan.class",
  "com/postcog/yue2/core/engine/SectionCheck.class",
  "com/postcog/yue2/core/preflight/ScoreSourceStatus.class",
  "com/postcog/yue2/core/abc/AbcInputNormalizer.class",
  "com/postcog/yue2/core/Samples.class",
  "com/postcog/yue2/core/abc/convert/AbcConverter.class",
  "com/postcog/yue2/core/abc/convert/ArrangementMode.class",
  "com/postcog/yue2/core/abc/convert/ConversionOptions.class",
  "com/postcog/yue2/core/abc/convert/ConversionPolicy.class",
  "com/postcog/yue2/core/abc/convert/OutroOption.class",
  "com/postcog/yue2/core/engine/AutomaticLength.class",
  "com/postcog/yue2/core/engine/AutomaticLength$Estimate.class",
  "com/postcog/yue2/core/engine/AutomaticLength$ForScore.class",
];

describe("Music R8 keep rules check (Brief 079 Part A)", () => {
  it("keeps com.postcog.lodnarb.** and NativeEngine$LineListener.onLine(byte[]) in app.json", () => {
    const appJson = JSON.parse(fs.readFileSync(APP_JSON_PATH, "utf8")) as {
      expo: { plugins: unknown[] };
    };
    const buildProps = appJson.expo.plugins.find(
      (p) => Array.isArray(p) && p[0] === "expo-build-properties",
    ) as [string, { android: { extraProguardRules: string } }] | undefined;
    expect(buildProps).toBeDefined();
    const rules = buildProps![1].android.extraProguardRules;
    expect(rules).toContain("-keep class com.postcog.lodnarb.** { *; }");
    expect(rules).toContain(
      "-keep class com.postcog.yue2.runtime.engine.NativeEngine$LineListener { void onLine(byte[]); }",
    );
  });

  it("references all Part A YuE2 types directly in LodnarbMusicModule.kt (no Class.forName)", () => {
    const kt = fs.readFileSync(MODULE_KT_PATH, "utf8");
    expect(kt).not.toMatch(/Class\.forName\s*\(/);
    for (const symbol of [
      "ScoreAdherenceMode",
      "SamplingParams",
      "EngineOptions",
      "HeatMode",
      "ScoreDuration",
      "NpuMemoryCheck",
      "EngineRequest",
      "SongPreflight",
      "AbcInLyricsCheck",
      "adherenceMode",
      "abcSampling",
      "semanticSampling",
      "lmSeed",
      "restedSeconds",
      "SongDetails",
      "SongTags",
      "NativeAbc",
      "MidiFile",
      "ScoreComparison",
      "stripChords",
      "retag",
      "validKey",
      "SongFix",
      "EndingPlan",
      "pauseGeneration",
      "unfinished",
      "resume",
      "enqueue",
      "removeQueued",
      "holdQueue",
      "checkQueue",
      "ScoreSourceStatus",
      "AbcInputNormalizer",
      "Samples",
      "timingSummary",
      "heatNow",
      "speedTest",
      "AbcConverter",
      "ArrangementMode",
      "ConversionOptions",
      "ConversionPolicy",
      "OutroOption",
      "TRANSCRIBER",
      "transcribe",
      "AutomaticLength",
      "endedBy",
      "limitSeconds",
      "automaticLength",
    ]) {
      expect(kt).toContain(symbol);
    }
  });

  it("finds every Part A class in the pinned yue2.aar when present locally", async () => {
    const aar = AAR_CANDIDATES.find((p) => fs.existsSync(p));
    if (!aar) return;
    const outer = await JSZip.loadAsync(fs.readFileSync(aar));
    const jar = await JSZip.loadAsync(await outer.file("classes.jar")!.async("nodebuffer"));
    const entries = new Set(Object.keys(jar.files));
    for (const cls of PART_A_CLASSES) {
      expect(entries.has(cls)).toBe(true);
    }
  });
});
