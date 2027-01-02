// Failing-first tests for brief 092 Part 2 (theme-files T1, T2, T3, T4).

const mockConfig: Record<string, string> = {};
const mockGetConfig = jest.fn(async (key: string) => mockConfig[key] ?? null);
const mockSetConfig = jest.fn(async (key: string, value: string) => {
  mockConfig[key] = value;
});

jest.mock("../../storage/database", () => ({
  getConfig: (key: string) => mockGetConfig(key),
  setConfig: (key: string, value: string) => mockSetConfig(key, value),
}));

const mockGetDocumentAsync = jest.fn();
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: (...args: unknown[]) => mockGetDocumentAsync(...args),
}));

const mockGetInfoAsync = jest.fn();
const mockReadAsStringAsync = jest.fn();
const mockDeleteAsync = jest.fn(async (..._args: unknown[]) => {});
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  EncodingType: { UTF8: "utf8" },
  getInfoAsync: (...args: unknown[]) => mockGetInfoAsync(...args),
  readAsStringAsync: (...args: unknown[]) => mockReadAsStringAsync(...args),
  deleteAsync: (...args: unknown[]) => mockDeleteAsync(...args),
  makeDirectoryAsync: jest.fn(async () => {}),
  writeAsStringAsync: jest.fn(async () => {}),
}));

import fs from "node:fs";
import path from "node:path";
import { resolveTheme } from "@postcog/core";
import type { PostCogThemeDefinition } from "@postcog/schemas";
import { LODNARB_PTE_THEME } from "../../music/theme";
import { pickThemeJsonFile } from "../files";
import {
  ADDON_THEME_STORAGE_KEY,
  MAX_THEME_FILE_BYTES,
  resetAddonThemeStoreForTests,
  resolveThemeAppearance,
  useAddonThemeStore,
} from "../store";

function makeThemeJson(
  id: string,
  name: string,
  appearances: PostCogThemeDefinition["appearances"],
): string {
  return JSON.stringify({
    schemaVersion: "1.1.0",
    id,
    name,
    version: "1.0.0",
    appearances,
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

describe("Brief 092 Part 2: theme-files fixes", () => {
  it("T1a: writes nothing after a failed read in hydrate() until a read succeeds", async () => {
    const existing = JSON.stringify({
      version: 1,
      activeThemeId: "custom.keep",
      imported: [
        {
          id: "custom.keep",
          rawJson: makeThemeJson("custom.keep", "Keep Me", {
            light: { colors: { canvas: "#FFFFFF", surface: "#FFFFFF", textPrimary: "#111111", accent: "#0055AA", textOnAccent: "#FFFFFF" } },
          }),
        },
      ],
    });
    mockConfig[ADDON_THEME_STORAGE_KEY] = existing;
    mockGetConfig.mockRejectedValueOnce(new Error("SQLITE_BUSY"));

    await useAddonThemeStore.getState().hydrate();
    expect(useAddonThemeStore.getState().warning).toBeTruthy();

    const extra = makeThemeJson("custom.new", "New Theme", {
      light: { colors: { canvas: "#F8F8F8", surface: "#FFFFFF", textPrimary: "#222222", accent: "#123456", textOnAccent: "#FFFFFF" } },
    });
    const commitRes = await useAddonThemeStore.getState().commitThemeImport(extra, { activate: true });
    expect(commitRes.ok).toBe(false);
    await useAddonThemeStore.getState().restoreDefaultTheme();
    await useAddonThemeStore.getState().selectTheme(LODNARB_PTE_THEME.id);
    expect(mockSetConfig).not.toHaveBeenCalled();
    expect(mockConfig[ADDON_THEME_STORAGE_KEY]).toBe(existing);

    // Once a read succeeds, writes are allowed again.
    await useAddonThemeStore.getState().hydrate();
    expect(useAddonThemeStore.getState().activeThemeId).toBe("custom.keep");
    const restored = await useAddonThemeStore.getState().restoreDefaultTheme();
    expect(restored).toBe(true);
    expect(mockSetConfig).toHaveBeenCalled();
  });

  it("T1b: keeps an invalid stored theme stored, marks it unusable, and allows removing it", async () => {
    const brokenRaw = "{not valid json";
    mockConfig[ADDON_THEME_STORAGE_KEY] = JSON.stringify({
      version: 1,
      activeThemeId: "custom.broken",
      imported: [{ id: "custom.broken", rawJson: brokenRaw }],
    });

    await useAddonThemeStore.getState().hydrate();
    const state = useAddonThemeStore.getState();
    expect(state.activeThemeId).toBe(LODNARB_PTE_THEME.id);
    expect(state.warning).toBeTruthy();

    const brokenEntry = state.themes.find((entry) => entry.id === "custom.broken") as
      | { id: string; usable?: boolean }
      | undefined;
    expect(brokenEntry).toBeDefined();
    expect(brokenEntry?.usable).toBe(false);

    // Cannot activate an unusable theme.
    expect(await state.selectTheme("custom.broken")).toBe(false);
    expect(useAddonThemeStore.getState().activeThemeId).toBe(LODNARB_PTE_THEME.id);

    // Importing another valid theme must NOT drop the invalid stored theme.
    const goodRaw = makeThemeJson("custom.good", "Good Theme", {
      light: { colors: { canvas: "#FFFFFF", surface: "#FFFFFF", textPrimary: "#111111", accent: "#0055AA", textOnAccent: "#FFFFFF" } },
    });
    const imported = await useAddonThemeStore.getState().commitThemeImport(goodRaw, { activate: true });
    expect(imported.ok).toBe(true);
    const savedAfterImport = JSON.parse(mockConfig[ADDON_THEME_STORAGE_KEY]!) as {
      imported: { id: string; rawJson: string }[];
    };
    expect(savedAfterImport.imported.some((e) => e.id === "custom.broken" && e.rawJson === brokenRaw)).toBe(true);

    // Explicit Remove deletes the unusable entry cleanly.
    expect(await useAddonThemeStore.getState().removeTheme("custom.broken")).toBe(true);
    const savedAfterRemove = JSON.parse(mockConfig[ADDON_THEME_STORAGE_KEY]!) as {
      imported: { id: string; rawJson: string }[];
    };
    expect(savedAfterRemove.imported.some((e) => e.id === "custom.broken")).toBe(false);
    expect(savedAfterRemove.imported.some((e) => e.id === "custom.good")).toBe(true);
  });

  it("T2: checks cached file size via getInfoAsync BEFORE reading when picker omits size", async () => {
    const uri = "file:///cache/DocumentPicker/huge.json";
    mockGetDocumentAsync.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri, name: "huge.json" }],
    });
    mockGetInfoAsync.mockResolvedValueOnce({
      exists: true,
      isDirectory: false,
      uri,
      size: MAX_THEME_FILE_BYTES + 1,
    });

    const res = await pickThemeJsonFile();
    expect(res.ok).toBe(false);
    if (!res.ok && !res.cancelled) {
      expect(res.errorMessage).toMatch(/large|size/i);
    }
    expect(mockGetInfoAsync).toHaveBeenCalledWith(uri);
    expect(mockReadAsStringAsync).not.toHaveBeenCalled();
    expect(mockDeleteAsync).toHaveBeenCalledWith(uri, { idempotent: true });
  });

  it("T3: images.tsx uses the light default appearance like music.tsx", () => {
    const imagesSource = fs.readFileSync(
      path.resolve(__dirname, "../../../app/images.tsx"),
      "utf8",
    );
    expect(imagesSource).not.toMatch(/appearance="dark"/);
    expect(imagesSource).toMatch(/appearance=\{resolveThemeAppearance\(activeTheme,\s*"light"\)\}/);
    const musicSource = fs.readFileSync(
      path.resolve(__dirname, "../../../app/music.tsx"),
      "utf8",
    );
    expect(musicSource).toMatch(/appearance=\{resolveThemeAppearance\(activeTheme,\s*"light"\)\}/);
  });

  it("T4: dark-only and light-only themes resolve to their defined appearance and preview matches pages", () => {
    const darkOnlyRaw = makeThemeJson("custom.darkonly", "Midnight", {
      dark: {
        colors: {
          canvas: "#0B0E14",
          surface: "#151A24",
          textPrimary: "#F0F4F8",
          accent: "#4CC9F0",
          textOnAccent: "#0B0E14",
        },
      },
    });
    const darkPreview = useAddonThemeStore.getState().previewThemeImport(darkOnlyRaw);
    expect(darkPreview.ok).toBe(true);
    if (!darkPreview.ok) return;

    expect(resolveThemeAppearance(darkPreview.theme, "light")).toBe("dark");
    expect(darkPreview.swatches.canvas).toBe("#0B0E14");
    expect(darkPreview.swatches.surface).toBe("#151A24");
    expect(darkPreview.swatches.textPrimary).toBe("#F0F4F8");

    const resolvedDark = resolveTheme({
      hostContext: {
        hostId: "lodnarb",
        profileId: "default",
        appearance: resolveThemeAppearance(darkPreview.theme, "light"),
        mode: "hosted",
        capabilities: {},
        policy: { allowUserThemeCustomization: true, allowUserColorOverrides: true },
      },
      hostTheme: darkPreview.theme,
    });
    expect(resolvedDark.theme.colors.canvas).toBe("#0B0E14");
    expect(resolvedDark.theme.colors.surface).toBe("#151A24");
    expect(resolvedDark.theme.colors.accent).toBe("#4CC9F0");

    const lightOnlyRaw = makeThemeJson("custom.lightonly", "Paper", {
      light: {
        colors: {
          canvas: "#FDF6E3",
          surface: "#FFFFFF",
          textPrimary: "#222222",
          accent: "#B58900",
          textOnAccent: "#FFFFFF",
        },
      },
    });
    const lightPreview = useAddonThemeStore.getState().previewThemeImport(lightOnlyRaw);
    expect(lightPreview.ok).toBe(true);
    if (!lightPreview.ok) return;
    expect(resolveThemeAppearance(lightPreview.theme, "light")).toBe("light");
    expect(resolveThemeAppearance(lightPreview.theme, "dark")).toBe("light");
    expect(lightPreview.swatches.canvas).toBe("#FDF6E3");
    expect(lightPreview.swatches.surface).toBe("#FFFFFF");
  });
});
