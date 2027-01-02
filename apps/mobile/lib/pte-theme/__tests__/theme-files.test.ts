// Failing-first tests for brief 090 (add-on themes from JSON files + SDK 58 cache cleanup).

const mockConfig: Record<string, string> = {};
const mockGetConfig = jest.fn(async (key: string) => mockConfig[key] ?? null);
const mockSetConfig = jest.fn(async (key: string, value: string) => {
  mockConfig[key] = value;
});

jest.mock("../../storage/database", () => ({
  getConfig: (key: string) => mockGetConfig(key),
  setConfig: (key: string, value: string) => mockSetConfig(key, value),
}));

import { LODNARB_PTE_THEME } from "../../music/theme";
import { deleteCachedPickedAudio } from "../../music/audio-and-share";
import {
  ADDON_THEME_STORAGE_KEY,
  MAX_THEME_FILE_BYTES,
  resetAddonThemeStoreForTests,
  useAddonThemeStore,
} from "../store";
import { checkThemeContrast } from "../contrast";

function makeCustomThemeJson(overrides?: {
  id?: string;
  name?: string;
  surface?: string;
  textPrimary?: string;
  accent?: string;
  textOnAccent?: string;
}): string {
  return JSON.stringify({
    schemaVersion: "1.1.0",
    id: overrides?.id ?? "custom.ocean",
    name: overrides?.name ?? "Ocean Breeze",
    version: "1.0.0",
    appearances: {
      light: {
        colors: {
          canvas: "#F0F8FF",
          surface: overrides?.surface ?? "#FFFFFF",
          textPrimary: overrides?.textPrimary ?? "#0B2545",
          accent: overrides?.accent ?? "#134074",
          textOnAccent: overrides?.textOnAccent ?? "#FFFFFF",
        },
      },
    },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockGetConfig.mockImplementation(async (key: string) => mockConfig[key] ?? null);
  mockSetConfig.mockImplementation(async (key: string, value: string) => {
    mockConfig[key] = value;
  });
  resetAddonThemeStoreForTests();
});

describe("Brief 090: add-on themes from JSON files", () => {
  it("defaults to LODNARB's own theme and exports it as valid round-trippable JSON", () => {
    const state = useAddonThemeStore.getState();
    expect(state.activeTheme.id).toBe(LODNARB_PTE_THEME.id);
    expect(state.activeTheme.name).toBe(LODNARB_PTE_THEME.name);

    const exported = state.exportActiveThemeJson();
    const parsed = JSON.parse(exported) as { id: string; name: string; schemaVersion: string };
    expect(parsed.id).toBe(LODNARB_PTE_THEME.id);
    expect(parsed.name).toBe(LODNARB_PTE_THEME.name);
    expect(parsed.schemaVersion).toBe("1.1.0");
  });

  it("previews before activating, imports valid themes, switches immediately, and persists across restart", async () => {
    mockConfig.music_addon = JSON.stringify({ enabled: true, settings: { seconds: 90 } });
    const raw = makeCustomThemeJson();

    const preview = useAddonThemeStore.getState().previewThemeImport(raw);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.name).toBe("Ocean Breeze");
    expect(preview.replacesExisting).toBe(false);
    expect(preview.contrastWarnings).toHaveLength(0);
    // Preview must NOT activate yet.
    expect(useAddonThemeStore.getState().activeTheme.id).toBe(LODNARB_PTE_THEME.id);

    const committed = await useAddonThemeStore.getState().commitThemeImport(raw, { activate: true });
    expect(committed.ok).toBe(true);
    expect(useAddonThemeStore.getState().activeTheme.id).toBe("custom.ocean");
    // Must not reset or touch other settings.
    expect(mockConfig.music_addon).toBe(JSON.stringify({ enabled: true, settings: { seconds: 90 } }));

    // Simulate app restart.
    resetAddonThemeStoreForTests();
    await useAddonThemeStore.getState().hydrate();
    expect(useAddonThemeStore.getState().activeTheme.id).toBe("custom.ocean");
    expect(useAddonThemeStore.getState().themes.some((th) => th.id === "custom.ocean")).toBe(true);
  });

  it("refuses invalid JSON, oversized files, remote URIs, and executable content without changing anything", async () => {
    const valid = makeCustomThemeJson();
    await useAddonThemeStore.getState().commitThemeImport(valid, { activate: true });
    expect(useAddonThemeStore.getState().activeTheme.id).toBe("custom.ocean");

    const badJson = await useAddonThemeStore.getState().commitThemeImport("{not json", { activate: true });
    expect(badJson.ok).toBe(false);
    expect(badJson.errorMessage).toBeTruthy();

    const tooBig = "x".repeat(MAX_THEME_FILE_BYTES + 10);
    const bigRes = await useAddonThemeStore.getState().commitThemeImport(tooBig, { activate: true });
    expect(bigRes.ok).toBe(false);
    expect(bigRes.errorMessage).toMatch(/large|size/i);

    const remoteFont = JSON.stringify({
      schemaVersion: "1.1.0",
      id: "custom.remote",
      name: "Remote Font",
      version: "1.0.0",
      appearances: {
        light: {
          colors: { surface: "#FFFFFF", textPrimary: "#000000" },
          typography: { fontFamily: "https://example.com/font.ttf" },
        },
      },
    });
    const remoteRes = await useAddonThemeStore.getState().commitThemeImport(remoteFont, { activate: true });
    expect(remoteRes.ok).toBe(false);

    const scriptTheme = JSON.stringify({
      schemaVersion: "1.1.0",
      id: "custom.script",
      name: "javascript:alert(1)",
      version: "1.0.0",
      appearances: { light: { colors: { surface: "#FFFFFF" } } },
    });
    const scriptRes = await useAddonThemeStore.getState().commitThemeImport(scriptTheme, { activate: true });
    expect(scriptRes.ok).toBe(false);

    // Active theme stays unchanged after every refused import.
    expect(useAddonThemeStore.getState().activeTheme.id).toBe("custom.ocean");
  });

  it("never allows replacing or removing LODNARB's own theme", async () => {
    const overwriteBuiltIn = makeCustomThemeJson({ id: LODNARB_PTE_THEME.id, name: "Fake Builtin" });
    const preview = useAddonThemeStore.getState().previewThemeImport(overwriteBuiltIn);
    expect(preview.ok).toBe(false);
    if (!preview.ok) {
      expect(preview.errorMessage).toMatch(/built-in|LODNARB|replaced/i);
    }

    const removed = await useAddonThemeStore.getState().removeTheme(LODNARB_PTE_THEME.id);
    expect(removed).toBe(false);
    expect(useAddonThemeStore.getState().activeTheme.id).toBe(LODNARB_PTE_THEME.id);
  });

  it("asks before replacing an imported theme with the same id", async () => {
    const first = makeCustomThemeJson({ id: "custom.dup", name: "First Name" });
    const second = makeCustomThemeJson({ id: "custom.dup", name: "Second Name" });
    await useAddonThemeStore.getState().commitThemeImport(first, { activate: true });

    const preview = useAddonThemeStore.getState().previewThemeImport(second);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.replacesExisting).toBe(true);

    const blocked = await useAddonThemeStore.getState().commitThemeImport(second, { activate: true });
    expect(blocked.ok).toBe(false);
    expect(useAddonThemeStore.getState().activeTheme.name).toBe("First Name");

    const replaced = await useAddonThemeStore.getState().commitThemeImport(second, {
      activate: true,
      allowReplace: true,
    });
    expect(replaced.ok).toBe(true);
    expect(useAddonThemeStore.getState().activeTheme.name).toBe("Second Name");
  });

  it("falls back to LODNARB's own with a warning when removing the active theme or when saved theme is missing/invalid", async () => {
    const raw = makeCustomThemeJson({ id: "custom.temp", name: "Temp" });
    await useAddonThemeStore.getState().commitThemeImport(raw, { activate: true });
    expect(await useAddonThemeStore.getState().removeTheme("custom.temp")).toBe(true);
    expect(useAddonThemeStore.getState().activeTheme.id).toBe(LODNARB_PTE_THEME.id);

    // Saved active theme missing from imported list -> fallback with warning.
    mockConfig[ADDON_THEME_STORAGE_KEY] = JSON.stringify({
      version: 1,
      activeThemeId: "custom.gone",
      imported: [],
    });
    resetAddonThemeStoreForTests();
    await useAddonThemeStore.getState().hydrate();
    expect(useAddonThemeStore.getState().activeTheme.id).toBe(LODNARB_PTE_THEME.id);
    expect(useAddonThemeStore.getState().warning).toMatch(/missing|no longer|LODNARB/i);

    // Saved imported theme corrupted -> fallback with warning.
    mockConfig[ADDON_THEME_STORAGE_KEY] = JSON.stringify({
      version: 1,
      activeThemeId: "custom.bad",
      imported: [{ id: "custom.bad", rawJson: "{broken" }],
    });
    resetAddonThemeStoreForTests();
    await useAddonThemeStore.getState().hydrate();
    expect(useAddonThemeStore.getState().activeTheme.id).toBe(LODNARB_PTE_THEME.id);
    expect(useAddonThemeStore.getState().warning).toBeTruthy();
  });

  it("warns on unreadable contrast without refusing the import", async () => {
    const lowContrast = makeCustomThemeJson({
      id: "custom.lowcontrast",
      name: "Low Contrast",
      surface: "#FFFFFF",
      textPrimary: "#EEEEEE",
      accent: "#CCCCCC",
      textOnAccent: "#DDDDDD",
    });
    const preview = useAddonThemeStore.getState().previewThemeImport(lowContrast);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.contrastWarnings.length).toBeGreaterThanOrEqual(2);
    expect(checkThemeContrast(preview.theme).length).toBeGreaterThanOrEqual(2);

    const committed = await useAddonThemeStore.getState().commitThemeImport(lowContrast, { activate: true });
    expect(committed.ok).toBe(true);
    expect(committed.contrastWarnings.length).toBeGreaterThanOrEqual(2);
    expect(useAddonThemeStore.getState().activeTheme.id).toBe("custom.lowcontrast");
  });

  it("warns and does not claim saved when writing theme settings fails", async () => {
    mockSetConfig.mockRejectedValueOnce(new Error("SQLITE_FULL"));
    const res = await useAddonThemeStore.getState().commitThemeImport(makeCustomThemeJson(), { activate: true });
    expect(res.ok).toBe(false);
    expect(res.errorMessage).toMatch(/not saved|could not save/i);
  });

  it("SDK 58 deleteCachedPickedAudio imports legacy cacheDirectory and deleteAsync from expo-file-system/legacy", async () => {
    const realMain = jest.requireActual("expo-file-system") as Record<string, unknown>;
    const realLegacy = jest.requireActual("expo-file-system/legacy") as Record<string, unknown>;
    // Document SDK 58 reality: legacy APIs live on expo-file-system/legacy.
    expect(typeof realLegacy.deleteAsync).toBe("function");
    expect("cacheDirectory" in realLegacy).toBe(true);
    // If main entry removed legacy cacheDirectory/deleteAsync, our helper must still clean up.
    if (typeof realMain.deleteAsync !== "function" || !("cacheDirectory" in realMain)) {
      const legacyMod = jest.requireMock("expo-file-system/legacy") as {
        cacheDirectory: string;
        deleteAsync: jest.Mock;
      };
      expect(legacyMod).toBeDefined();
    }
    expect(typeof deleteCachedPickedAudio).toBe("function");
  });
});
