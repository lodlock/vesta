// Failing-first UI test for brief 090: AddOnThemeCard in Settings.

import React from "react";
import { Text } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

const mockConfig: Record<string, string> = {};
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    mockConfig[key] = value;
  }),
}));

const mockPickTheme = jest.fn();
const mockExportTheme = jest.fn();
jest.mock("../../lib/pte-theme/files", () => ({
  pickThemeJsonFile: () => mockPickTheme(),
  exportThemeJsonFile: (json: string, name: string) => mockExportTheme(json, name),
}));

import { AddOnThemeCard } from "../../components/settings/AddOnThemeCard";
import { LODNARB_PTE_THEME } from "../../lib/music/theme";
import { resetAddonThemeStoreForTests, useAddonThemeStore } from "../../lib/pte-theme/store";

let tree: ReactTestRenderer | null = null;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  resetAddonThemeStoreForTests();
  await useAddonThemeStore.getState().hydrate();
});

afterEach(async () => {
  if (tree) {
    await act(async () => {
      tree?.unmount();
    });
    tree = null;
  }
});

describe("Brief 090: AddOnThemeCard UI", () => {
  it("shows active theme, scope note, actions, and hides Remove on LODNARB's own theme", async () => {
    await act(async () => {
      tree = renderer.create(<AddOnThemeCard />);
    });
    const text = tree!.root.findAllByType(Text).map((n) => String(n.props.children)).join("\n");
    expect(text).toContain("LODNARB");
    expect(text).toMatch(/add-on pages/i);
    expect(tree!.root.findAllByProps({ testID: "addon-theme-import" }).length).toBeGreaterThan(0);
    expect(tree!.root.findAllByProps({ testID: "addon-theme-export" }).length).toBeGreaterThan(0);
    expect(tree!.root.findAllByProps({ testID: "addon-theme-restore" }).length).toBeGreaterThan(0);
    expect(tree!.root.findAllByProps({ testID: `addon-theme-remove-${LODNARB_PTE_THEME.id}` })).toHaveLength(0);
  });

  it("previews an imported theme with contrast warnings before activating, and asks before replacing", async () => {
    const lowContrast = JSON.stringify({
      schemaVersion: "1.1.0",
      id: "custom.sun",
      name: "Sunburst",
      version: "1.0.0",
      appearances: {
        light: {
          colors: {
            surface: "#FFFFFF",
            textPrimary: "#EEEEEE",
            accent: "#DDDDDD",
            textOnAccent: "#CCCCCC",
          },
        },
      },
    });
    mockPickTheme.mockResolvedValueOnce({ ok: true, rawJson: lowContrast, fileName: "sun.json" });

    await act(async () => {
      tree = renderer.create(<AddOnThemeCard />);
    });
    await act(async () => {
      await tree!.root.findByProps({ testID: "addon-theme-import" }).props.onPress();
    });
    const previewText = tree!.root.findAllByType(Text).map((n) => String(n.props.children)).join("\n");
    expect(previewText).toContain("Sunburst");
    expect(previewText).toMatch(/contrast/i);
    // Still not active until confirmed.
    expect(useAddonThemeStore.getState().activeTheme.id).toBe(LODNARB_PTE_THEME.id);

    await act(async () => {
      await tree!.root.findByProps({ testID: "addon-theme-preview-apply" }).props.onPress();
    });
    expect(useAddonThemeStore.getState().activeTheme.id).toBe("custom.sun");
    expect(tree!.root.findAllByProps({ testID: "addon-theme-remove-custom.sun" }).length).toBeGreaterThan(0);

    // Import same id again -> shows replace prompt.
    mockPickTheme.mockResolvedValueOnce({ ok: true, rawJson: lowContrast, fileName: "sun2.json" });
    await act(async () => {
      await tree!.root.findByProps({ testID: "addon-theme-import" }).props.onPress();
    });
    const replaceText = tree!.root.findAllByType(Text).map((n) => String(n.props.children)).join("\n");
    expect(replaceText).toMatch(/replace/i);
  });

  it("shows an unusable stored theme as not usable with a disabled select button and Remove", async () => {
    mockConfig["addon_pte_themes_v1"] = JSON.stringify({
      version: 1,
      activeThemeId: "custom.bad",
      imported: [{ id: "custom.bad", rawJson: "{broken" }],
    });
    resetAddonThemeStoreForTests();
    await useAddonThemeStore.getState().hydrate();

    await act(async () => {
      tree = renderer.create(<AddOnThemeCard />);
    });
    const text = tree!.root.findAllByType(Text).map((n) => String(n.props.children)).join("\n");
    expect(text).toContain("custom.bad");
    expect(text).toMatch(/not usable/i);
    const selectBtn = tree!.root.findByProps({ testID: "addon-theme-select-custom.bad" });
    expect(selectBtn.props.disabled).toBe(true);
    expect(tree!.root.findAllByProps({ testID: "addon-theme-remove-custom.bad" }).length).toBeGreaterThan(0);

    await act(async () => {
      await tree!.root.findByProps({ testID: "addon-theme-remove-custom.bad" }).props.onPress();
    });
    expect(tree!.root.findAllByProps({ testID: "addon-theme-remove-custom.bad" })).toHaveLength(0);
  });
});
