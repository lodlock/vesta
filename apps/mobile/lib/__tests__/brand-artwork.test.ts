import crypto from "crypto";
import fs from "fs";
import path from "path";

// Guards the LODNARB artwork wiring (assets/brand/ARTWORK.md): persistent sources
// only, every configured file present and byte-identical to the approved package,
// and no upstream Vesta art left active.

const MOBILE = path.resolve(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), "utf8");
const appJson = JSON.parse(read("app.json")).expo;
const plugin = (name: string) => {
  const entry = appJson.plugins.find((p: unknown) => Array.isArray(p) && p[0] === name);
  return entry?.[1];
};
const DENSITIES = ["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"];

describe("LODNARB artwork", () => {
  it("app.json points the launcher, adaptive, splash and notification icons at LODNARB files that exist", () => {
    const configured = [
      appJson.icon,
      appJson.android.adaptiveIcon.foregroundImage,
      appJson.android.adaptiveIcon.backgroundImage,
      appJson.android.adaptiveIcon.monochromeImage,
      plugin("expo-splash-screen").image,
      plugin("expo-notifications").icon,
    ];
    for (const p of configured) {
      expect(p).toMatch(/lodnarb/);
      expect({ p, exists: fs.existsSync(path.join(MOBILE, p)) }).toEqual({ p, exists: true });
    }
    expect(appJson.android.adaptiveIcon.backgroundColor).toBe("#F8F5F0");
    expect(plugin("expo-splash-screen").backgroundColor).toBe("#F8F5F0");
  });

  it("no active source references upstream Vesta artwork", () => {
    const sources = [
      "app.json",
      "app/(shell)/index.tsx",
      "components/FlameIndicator.tsx",
      "native/android/src/main/res/layout/lodnarb_widget_layout.xml",
      "native/android/src/main/java/com/postcog/lodnarb/LodnarbQuickChatActivity.kt",
    ];
    for (const s of sources) {
      expect({ s, hit: /vesta-(app-icon|flame|wordmark)|flame-192|ic_lodnarb_flame/.test(read(s)) }).toEqual({
        s,
        hit: false,
      });
    }
    expect(fs.existsSync(path.join(MOBILE, "native/android/src/main/res/drawable/ic_lodnarb_flame.png"))).toBe(false);
  });

  it("the foreground service uses the LODNARB white-mask small icon, present at every density", () => {
    const service = read("native/android/src/main/java/com/postcog/lodnarb/LodnarbService.kt");
    expect(service).toContain(".setSmallIcon(R.drawable.ic_lodnarb_notification)");
    expect(service).not.toContain("android.R.drawable.ic_dialog_info");
    for (const d of DENSITIES) {
      const f = `native/android/src/main/res/drawable-${d}/ic_lodnarb_notification.png`;
      expect({ f, exists: fs.existsSync(path.join(MOBILE, f)) }).toEqual({ f, exists: true });
    }
  });

  it("every integrated file matches the SHA-256 recorded in ARTWORK.md", () => {
    const doc = read("assets/brand/ARTWORK.md");
    const block = /## SHA-256\s+```text\n([\s\S]*?)```/.exec(doc.replace(/\r\n/g, "\n"))?.[1] ?? "";
    const entries = block
      .trim()
      .split("\n")
      .map((l) => l.trim().split(/\s+/));
    expect(entries.length).toBe(20);
    for (const [sha, rel] of entries) {
      const actual = crypto.createHash("sha256").update(fs.readFileSync(path.join(MOBILE, rel))).digest("hex");
      expect({ rel, sha: actual }).toEqual({ rel, sha });
    }
  });
});
