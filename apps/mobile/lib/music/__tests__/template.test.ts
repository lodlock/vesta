// Validates the Music PTE template and LODNARB theme mapping against @postcog/core.

import { createHostedContext, resolveTheme, validateUiDefinition } from "@postcog/core";
import { MUSIC_ACTION_PREFIX, MUSIC_UI_TEMPLATE, translateMusicKey } from "../template";
import { LODNARB_PTE_THEME } from "../theme";
import { LODNARB_LIGHT } from "../../theme/presets";
import { EN } from "../../strings";

function collectActionIds(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectActionIds(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (obj.action && typeof obj.action === "object") {
    const actionId = (obj.action as Record<string, unknown>).actionId;
    if (typeof actionId === "string") out.push(actionId);
  }
  for (const val of Object.values(obj)) {
    collectActionIds(val, out);
  }
}

function collectLocalizationKeys(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectLocalizationKeys(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (k.endsWith("Key") && k !== "stateKey" && typeof v === "string") out.push(v);
    else collectLocalizationKeys(v, out);
  }
}

describe("Music PTE template and theme", () => {
  it("validates cleanly against PTE schema 1.1.0 with zero errors", () => {
    const result = validateUiDefinition(MUSIC_UI_TEMPLATE);
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("uses the music action prefix exclusively and resolves every text ID in English", () => {
    const actions: string[] = [];
    collectActionIds(MUSIC_UI_TEMPLATE, actions);
    expect(actions.length).toBeGreaterThanOrEqual(4);
    for (const id of actions) {
      expect(id.startsWith(`${MUSIC_ACTION_PREFIX}.`)).toBe(true);
    }

    const keys: string[] = [];
    collectLocalizationKeys(MUSIC_UI_TEMPLATE, keys);
    expect(keys.length).toBeGreaterThan(20);
    for (const key of keys) {
      expect(Object.prototype.hasOwnProperty.call(EN, key)).toBe(true);
      expect(translateMusicKey(key, "FALLBACK")).not.toBe("FALLBACK");
    }
  });

  it("maps LODNARB theme colours and keeps textOnAccent paired with accent", () => {
    const light = resolveTheme({
      hostContext: createHostedContext({
        hostId: "lodnarb",
        profileId: "default",
        appearance: "light",
      }),
      hostTheme: LODNARB_PTE_THEME,
    });
    expect(light.theme.colors.canvas).toBe(LODNARB_LIGHT.surface.background);
    expect(light.theme.colors.surface).toBe(LODNARB_LIGHT.surface.raised);
    expect(light.theme.colors.accent).toBe(LODNARB_LIGHT.accent.default);
    expect(light.theme.colors.textOnAccent).toBe(LODNARB_LIGHT.accent.onAccent);
    expect(light.theme.colors.danger).toBe(LODNARB_LIGHT.status.error);
  });

  it("B5: disables Delete saved song texts while a song is running", () => {
    const raw = JSON.stringify(MUSIC_UI_TEMPLATE);
    expect(raw).toContain('"id":"music.compose.deleteTextsBtn","type":"button","enabledWhen":{"kind":"falsy","stateKey":"isRunning"}');
  });
});
