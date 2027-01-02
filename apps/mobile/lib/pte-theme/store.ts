// Store for user-imported PTE themes used by add-on pages (Music, Images).
// Delegates all parsing, validation, safety checks, trusted-theme protection, and
// lossless export directly to the vendored `@postcog/core` PteConfigurationStore.

import { create } from "zustand";
import {
  measureUtf8Bytes,
  PteConfigurationStore,
  type PteDiagnostic,
  type ThemeCatalogEntrySummary,
} from "@postcog/core";
import type { PostCogThemeDefinition } from "@postcog/schemas";
import { getConfig, setConfig } from "../storage/database";
import { LODNARB_PTE_THEME } from "../music/theme";
import { t } from "../strings";
import { checkThemeContrast, type ThemeContrastWarning } from "./contrast";
import { formatThemeDiagnosticsError } from "./errors";

/** Dedicated config key so importing/switching/removing themes never touches other settings. */
export const ADDON_THEME_STORAGE_KEY = "addon_pte_themes_v1";

/** Maximum allowed size of an imported theme JSON file (128 KiB UTF-8). */
export const MAX_THEME_FILE_BYTES = 128 * 1024;

export interface ThemePreviewSwatches {
  canvas: string;
  surface: string;
  accent: string;
  textPrimary: string;
  textOnAccent: string;
}

export type ThemeImportPreviewResult =
  | {
      ok: true;
      id: string;
      name: string;
      rawJson: string;
      theme: PostCogThemeDefinition;
      replacesExisting: boolean;
      contrastWarnings: ThemeContrastWarning[];
      swatches: ThemePreviewSwatches;
    }
  | {
      ok: false;
      errorMessage: string;
      diagnostics: PteDiagnostic[];
    };

export interface ThemeCommitResult {
  ok: boolean;
  errorMessage: string | null;
  contrastWarnings: ThemeContrastWarning[];
}

interface StoredImportedTheme {
  id: string;
  rawJson: string;
}

interface StoredThemeState {
  version: 1;
  activeThemeId: string;
  imported: StoredImportedTheme[];
}

export interface AddonThemeListEntry extends ThemeCatalogEntrySummary {
  usable: boolean;
  reason?: string;
}

interface InvalidStoredTheme {
  id: string;
  name: string;
  rawJson: string;
  reason: string;
}

export function resolveThemeAppearance(
  theme: PostCogThemeDefinition,
  preferred: "light" | "dark" = "light",
): "light" | "dark" {
  const hasLight = Boolean(
    theme.appearances?.light?.colors && Object.keys(theme.appearances.light.colors).length > 0,
  );
  const hasDark = Boolean(
    theme.appearances?.dark?.colors && Object.keys(theme.appearances.dark.colors).length > 0,
  );
  if (preferred === "light") {
    if (hasLight) return "light";
    if (hasDark) return "dark";
    return "light";
  }
  if (hasDark) return "dark";
  if (hasLight) return "light";
  return "dark";
}

const DARK_FALLBACK_SWATCHES: ThemePreviewSwatches = {
  canvas: "#12151C",
  surface: "#1C212B",
  accent: "#38BDF8",
  textPrimary: "#F1F5F9",
  textOnAccent: "#0B1120",
};

function createBasePteStore(): PteConfigurationStore {
  return new PteConfigurationStore({
    theme: LODNARB_PTE_THEME,
    themes: [LODNARB_PTE_THEME],
  });
}

function extractSwatches(theme: PostCogThemeDefinition): ThemePreviewSwatches {
  const appearance = resolveThemeAppearance(theme, "light");
  const colors = theme.appearances?.[appearance]?.colors ?? {};
  const lightFallback = LODNARB_PTE_THEME.appearances?.light?.colors ?? {};
  const fallback = appearance === "dark" ? DARK_FALLBACK_SWATCHES : {
    canvas: String(lightFallback.canvas ?? "#EAF1EF"),
    surface: String(lightFallback.surface ?? "#FFFFFF"),
    accent: String(lightFallback.accent ?? "#017279"),
    textPrimary: String(lightFallback.textPrimary ?? "#0F2A33"),
    textOnAccent: String(lightFallback.textOnAccent ?? "#FFFFFF"),
  };
  return {
    canvas: typeof colors.canvas === "string" ? colors.canvas : fallback.canvas,
    surface: typeof colors.surface === "string" ? colors.surface : fallback.surface,
    accent: typeof colors.accent === "string" ? colors.accent : fallback.accent,
    textPrimary: typeof colors.textPrimary === "string" ? colors.textPrimary : fallback.textPrimary,
    textOnAccent: typeof colors.textOnAccent === "string" ? colors.textOnAccent : fallback.textOnAccent,
  };
}

function listVisibleThemes(
  store: PteConfigurationStore,
  invalid: InvalidStoredTheme[],
): AddonThemeListEntry[] {
  const all = store.listThemes();
  // Always keep LODNARB's own theme first, followed by user-imported themes (usable and unusable).
  const lodnarb = all
    .filter((entry) => entry.id === LODNARB_PTE_THEME.id)
    .map((entry) => ({ ...entry, usable: true }));
  const imported = all
    .filter((entry) => entry.origin === "imported")
    .map((entry) => ({ ...entry, usable: true }));
  const unusable: AddonThemeListEntry[] = invalid.map((entry) => ({
    id: entry.id,
    name: entry.name,
    origin: "imported",
    usable: false,
    reason: entry.reason,
  }));
  return [...lodnarb, ...imported, ...unusable];
}

let pteStore = createBasePteStore();
let importedSources = new Map<string, string>();
let invalidEntries: InvalidStoredTheme[] = [];
let loadFailed = false;
let hydratePromise: Promise<void> | null = null;

async function persistStoredState(
  activeThemeId: string,
  sources: Map<string, string>,
  invalid: InvalidStoredTheme[],
): Promise<boolean> {
  if (loadFailed) return false;
  const imported: StoredImportedTheme[] = [
    ...Array.from(sources.entries()).map(([id, rawJson]) => ({ id, rawJson })),
    ...invalid.map((entry) => ({ id: entry.id, rawJson: entry.rawJson })),
  ];
  const payload: StoredThemeState = {
    version: 1,
    activeThemeId,
    imported,
  };
  try {
    await setConfig(ADDON_THEME_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export interface AddonThemeStoreState {
  loaded: boolean;
  loadFailed: boolean;
  activeTheme: PostCogThemeDefinition;
  activeThemeId: string;
  themes: AddonThemeListEntry[];
  warning: string;
  notice: string;
  noticeTone: "idle" | "success" | "warning" | "danger";

  hydrate: () => Promise<void>;
  previewThemeImport: (rawJson: string) => ThemeImportPreviewResult;
  commitThemeImport: (
    rawJson: string,
    options?: { allowReplace?: boolean; activate?: boolean },
  ) => Promise<ThemeCommitResult>;
  selectTheme: (themeId: string) => Promise<boolean>;
  removeTheme: (themeId: string) => Promise<boolean>;
  restoreDefaultTheme: () => Promise<boolean>;
  exportActiveThemeJson: () => string;
  clearNotice: () => void;
}

export function resetAddonThemeStoreForTests(): void {
  pteStore = createBasePteStore();
  importedSources = new Map();
  invalidEntries = [];
  loadFailed = false;
  hydratePromise = null;
  useAddonThemeStore.setState({
    loaded: false,
    loadFailed: false,
    activeTheme: pteStore.getActiveTheme(),
    activeThemeId: LODNARB_PTE_THEME.id,
    themes: listVisibleThemes(pteStore, invalidEntries),
    warning: "",
    notice: "",
    noticeTone: "idle",
  });
}

export const useAddonThemeStore = create<AddonThemeStoreState>((set, get) => ({
  loaded: false,
  loadFailed: false,
  activeTheme: pteStore.getActiveTheme(),
  activeThemeId: LODNARB_PTE_THEME.id,
  themes: listVisibleThemes(pteStore, invalidEntries),
  warning: "",
  notice: "",
  noticeTone: "idle",

  hydrate: () => {
    if (hydratePromise) return hydratePromise;
    const run = (async () => {
      const nextStore = createBasePteStore();
      const nextSources = new Map<string, string>();
      const nextInvalid: InvalidStoredTheme[] = [];
      let nextLoadFailed = false;
      let warning = "";
      let desiredActiveId = LODNARB_PTE_THEME.id;

      let raw: string | null = null;
      let readOk = false;
      try {
        raw = await getConfig(ADDON_THEME_STORAGE_KEY);
        readOk = true;
      } catch {
        nextLoadFailed = true;
        warning = t("addonTheme.warning.fallbackLoadFailed");
      }

      if (readOk && raw && raw.trim()) {
        try {
          const parsed = JSON.parse(raw) as Partial<StoredThemeState>;
          if (
            !parsed ||
            typeof parsed !== "object" ||
            (parsed.imported !== undefined && !Array.isArray(parsed.imported))
          ) {
            nextLoadFailed = true;
            warning = t("addonTheme.warning.fallbackInvalid");
          } else {
            if (Array.isArray(parsed.imported)) {
              for (let i = 0; i < parsed.imported.length; i += 1) {
                const entry = parsed.imported[i];
                if (!entry || typeof entry.rawJson !== "string") continue;
                const fallbackId =
                  typeof entry.id === "string" && entry.id.trim()
                    ? entry.id.trim()
                    : `invalid-${i + 1}`;
                const imported = nextStore.importThemeJson(entry.rawJson, {
                  activate: false,
                  maxBytes: MAX_THEME_FILE_BYTES,
                });
                if (imported.accepted && imported.value && imported.value.id !== LODNARB_PTE_THEME.id) {
                  nextSources.set(imported.value.id, entry.rawJson);
                } else {
                  const reason = imported.accepted
                    ? t("addonTheme.error.reservedId")
                    : formatThemeDiagnosticsError(imported.diagnostics);
                  nextInvalid.push({
                    id: fallbackId,
                    name: fallbackId,
                    rawJson: entry.rawJson,
                    reason,
                  });
                }
              }
            }
            if (typeof parsed.activeThemeId === "string" && parsed.activeThemeId.trim()) {
              desiredActiveId = parsed.activeThemeId.trim();
            }
          }
        } catch {
          nextLoadFailed = true;
          warning = t("addonTheme.warning.fallbackInvalid");
        }
      }

      if (nextLoadFailed) {
        loadFailed = true;
        pteStore = nextStore;
        importedSources = new Map();
        invalidEntries = [];
        const activeTheme = pteStore.getActiveTheme();
        set({
          loaded: true,
          loadFailed: true,
          activeTheme,
          activeThemeId: activeTheme.id,
          themes: listVisibleThemes(pteStore, invalidEntries),
          warning,
        });
        return;
      }

      if (desiredActiveId !== LODNARB_PTE_THEME.id) {
        const isInvalidActive = nextInvalid.some((entry) => entry.id === desiredActiveId);
        const activated = !isInvalidActive && nextStore.activateTheme(desiredActiveId);
        if (!activated) {
          nextStore.activateTheme(LODNARB_PTE_THEME.id);
          if (!warning) {
            warning = isInvalidActive
              ? t("addonTheme.warning.fallbackInvalid")
              : t("addonTheme.warning.fallbackMissing");
          }
        }
      } else {
        nextStore.activateTheme(LODNARB_PTE_THEME.id);
      }

      loadFailed = false;
      pteStore = nextStore;
      importedSources = nextSources;
      invalidEntries = nextInvalid;
      const activeTheme = pteStore.getActiveTheme();
      set({
        loaded: true,
        loadFailed: false,
        activeTheme,
        activeThemeId: activeTheme.id,
        themes: listVisibleThemes(pteStore, invalidEntries),
        warning,
      });
    })();
    let tracked!: Promise<void>;
    tracked = run.finally(() => {
      if (hydratePromise === tracked) hydratePromise = null;
    });
    hydratePromise = tracked;
    return tracked;
  },

  previewThemeImport: (rawJson) => {
    if (measureUtf8Bytes(rawJson) > MAX_THEME_FILE_BYTES) {
      return {
        ok: false,
        errorMessage: t("addonTheme.error.tooLarge"),
        diagnostics: [],
      };
    }
    // Validate inside a disposable PteConfigurationStore so a refused file changes nothing.
    const scratch = createBasePteStore();
    const outcome = scratch.importThemeJson(rawJson, {
      activate: false,
      maxBytes: MAX_THEME_FILE_BYTES,
    });
    if (!outcome.accepted || !outcome.value) {
      return {
        ok: false,
        errorMessage: formatThemeDiagnosticsError(outcome.diagnostics),
        diagnostics: outcome.diagnostics,
      };
    }
    const candidate = outcome.value;
    const liveOrigin = pteStore.getThemeOrigin(candidate.id);
    if (candidate.id === LODNARB_PTE_THEME.id || liveOrigin === "builtin" || liveOrigin === "trusted") {
      return {
        ok: false,
        errorMessage: t("addonTheme.error.reservedId"),
        diagnostics: outcome.diagnostics,
      };
    }
    const replacesExisting = liveOrigin === "imported";
    const contrastWarnings = checkThemeContrast(candidate);
    return {
      ok: true,
      id: candidate.id,
      name: candidate.name,
      rawJson,
      theme: candidate,
      replacesExisting,
      contrastWarnings,
      swatches: extractSwatches(candidate),
    };
  },

  commitThemeImport: async (rawJson, options) => {
    if (loadFailed) {
      const msg = t("addonTheme.warning.fallbackLoadFailed");
      set({ notice: msg, noticeTone: "warning" });
      return { ok: false, errorMessage: msg, contrastWarnings: [] };
    }
    const preview = get().previewThemeImport(rawJson);
    if (!preview.ok) {
      set({ notice: preview.errorMessage, noticeTone: "danger" });
      return { ok: false, errorMessage: preview.errorMessage, contrastWarnings: [] };
    }
    if (preview.replacesExisting && !options?.allowReplace) {
      const msg = t("addonTheme.error.confirmReplaceNeeded");
      return { ok: false, errorMessage: msg, contrastWarnings: preview.contrastWarnings };
    }
    const prevActiveId = pteStore.getActiveTheme().id;
    const prevRaw = importedSources.get(preview.id);
    const shouldActivate = options?.activate ?? true;

    const outcome = pteStore.importThemeJson(rawJson, {
      activate: shouldActivate,
      maxBytes: MAX_THEME_FILE_BYTES,
    });
    if (!outcome.accepted || !outcome.value) {
      const msg = formatThemeDiagnosticsError(outcome.diagnostics);
      set({ notice: msg, noticeTone: "danger" });
      return { ok: false, errorMessage: msg, contrastWarnings: [] };
    }

    const nextSources = new Map(importedSources);
    nextSources.set(preview.id, rawJson);
    const nextInvalid = invalidEntries.filter((entry) => entry.id !== preview.id);
    const nextActive = pteStore.getActiveTheme();
    const saved = await persistStoredState(nextActive.id, nextSources, nextInvalid);
    if (!saved) {
      // Roll back live store so nothing claims to be saved when the write failed.
      if (prevRaw !== undefined) {
        pteStore.importThemeJson(prevRaw, { activate: false, maxBytes: MAX_THEME_FILE_BYTES });
      } else {
        pteStore.removeImportedTheme(preview.id);
      }
      pteStore.activateTheme(prevActiveId);
      const msg = t("addonTheme.error.notSaved");
      set({
        activeTheme: pteStore.getActiveTheme(),
        activeThemeId: pteStore.getActiveTheme().id,
        themes: listVisibleThemes(pteStore, invalidEntries),
        notice: msg,
        noticeTone: "warning",
      });
      return { ok: false, errorMessage: msg, contrastWarnings: preview.contrastWarnings };
    }

    importedSources = nextSources;
    invalidEntries = nextInvalid;
    const notice =
      preview.contrastWarnings.length > 0
        ? t("addonTheme.status.importedWithContrastWarning", { name: preview.name })
        : t("addonTheme.status.imported", { name: preview.name });
    set({
      activeTheme: nextActive,
      activeThemeId: nextActive.id,
      themes: listVisibleThemes(pteStore, invalidEntries),
      warning: "",
      notice,
      noticeTone: preview.contrastWarnings.length > 0 ? "warning" : "success",
    });
    return { ok: true, errorMessage: null, contrastWarnings: preview.contrastWarnings };
  },

  selectTheme: async (themeId) => {
    if (loadFailed) {
      set({ notice: t("addonTheme.warning.fallbackLoadFailed"), noticeTone: "warning" });
      return false;
    }
    if (invalidEntries.some((entry) => entry.id === themeId)) {
      set({ notice: t("addonTheme.warning.fallbackInvalid"), noticeTone: "warning" });
      return false;
    }
    const prevId = pteStore.getActiveTheme().id;
    const ok = pteStore.activateTheme(themeId);
    if (!ok) {
      const msg = t("addonTheme.warning.fallbackMissing");
      set({ notice: msg, noticeTone: "warning" });
      return false;
    }
    const nextActive = pteStore.getActiveTheme();
    set({
      activeTheme: nextActive,
      activeThemeId: nextActive.id,
      themes: listVisibleThemes(pteStore, invalidEntries),
      warning: "",
    });
    const saved = await persistStoredState(nextActive.id, importedSources, invalidEntries);
    if (!saved) {
      set({ notice: t("addonTheme.error.notSaved"), noticeTone: "warning" });
      return prevId === nextActive.id ? true : false;
    }
    set({ notice: t("addonTheme.status.activated", { name: nextActive.name }), noticeTone: "success" });
    return true;
  },

  removeTheme: async (themeId) => {
    if (loadFailed) {
      set({ notice: t("addonTheme.warning.fallbackLoadFailed"), noticeTone: "warning" });
      return false;
    }
    const invalidIdx = invalidEntries.findIndex((entry) => entry.id === themeId);
    if (invalidIdx >= 0) {
      const nextInvalid = invalidEntries.filter((entry) => entry.id !== themeId);
      const saved = await persistStoredState(pteStore.getActiveTheme().id, importedSources, nextInvalid);
      if (!saved) {
        set({ notice: t("addonTheme.error.notSaved"), noticeTone: "warning" });
        return false;
      }
      invalidEntries = nextInvalid;
      set({
        themes: listVisibleThemes(pteStore, invalidEntries),
        notice: t("addonTheme.status.removed"),
        noticeTone: "success",
      });
      return true;
    }
    const origin = pteStore.getThemeOrigin(themeId);
    if (themeId === LODNARB_PTE_THEME.id || origin !== "imported") {
      set({ notice: t("addonTheme.error.cannotRemoveBuiltin"), noticeTone: "warning" });
      return false;
    }
    const prevActiveId = pteStore.getActiveTheme().id;
    const prevRaw = importedSources.get(themeId);
    const removed = pteStore.removeImportedTheme(themeId);
    if (!removed) return false;
    if (prevActiveId === themeId) {
      pteStore.activateTheme(LODNARB_PTE_THEME.id);
    }
    const nextSources = new Map(importedSources);
    nextSources.delete(themeId);
    const nextActive = pteStore.getActiveTheme();
    const saved = await persistStoredState(nextActive.id, nextSources, invalidEntries);
    if (!saved) {
      if (prevRaw !== undefined) {
        pteStore.importThemeJson(prevRaw, { activate: prevActiveId === themeId, maxBytes: MAX_THEME_FILE_BYTES });
      }
      pteStore.activateTheme(prevActiveId);
      set({
        activeTheme: pteStore.getActiveTheme(),
        activeThemeId: pteStore.getActiveTheme().id,
        themes: listVisibleThemes(pteStore, invalidEntries),
        notice: t("addonTheme.error.notSaved"),
        noticeTone: "warning",
      });
      return false;
    }
    importedSources = nextSources;
    set({
      activeTheme: nextActive,
      activeThemeId: nextActive.id,
      themes: listVisibleThemes(pteStore, invalidEntries),
      warning: "",
      notice: t("addonTheme.status.removed"),
      noticeTone: "success",
    });
    return true;
  },

  restoreDefaultTheme: async () => {
    if (loadFailed) {
      set({ notice: t("addonTheme.warning.fallbackLoadFailed"), noticeTone: "warning" });
      return false;
    }
    pteStore.activateTheme(LODNARB_PTE_THEME.id);
    const nextActive = pteStore.getActiveTheme();
    set({
      activeTheme: nextActive,
      activeThemeId: nextActive.id,
      themes: listVisibleThemes(pteStore, invalidEntries),
      warning: "",
    });
    const saved = await persistStoredState(nextActive.id, importedSources, invalidEntries);
    if (!saved) {
      set({ notice: t("addonTheme.error.notSaved"), noticeTone: "warning" });
      return false;
    }
    set({ notice: t("addonTheme.status.restored"), noticeTone: "success" });
    return true;
  },

  exportActiveThemeJson: () => pteStore.exportThemeJson(),

  clearNotice: () => set({ notice: "", noticeTone: "idle" }),
}));
