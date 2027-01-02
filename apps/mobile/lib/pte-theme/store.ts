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

function createBasePteStore(): PteConfigurationStore {
  return new PteConfigurationStore({
    theme: LODNARB_PTE_THEME,
    themes: [LODNARB_PTE_THEME],
  });
}

function extractSwatches(theme: PostCogThemeDefinition): ThemePreviewSwatches {
  const colors = theme.appearances?.light?.colors ?? theme.appearances?.dark?.colors ?? {};
  const fallback = LODNARB_PTE_THEME.appearances?.light?.colors ?? {};
  return {
    canvas: typeof colors.canvas === "string" ? colors.canvas : String(fallback.canvas ?? "#EAF1EF"),
    surface: typeof colors.surface === "string" ? colors.surface : String(fallback.surface ?? "#FFFFFF"),
    accent: typeof colors.accent === "string" ? colors.accent : String(fallback.accent ?? "#017279"),
    textPrimary:
      typeof colors.textPrimary === "string" ? colors.textPrimary : String(fallback.textPrimary ?? "#0F2A33"),
    textOnAccent:
      typeof colors.textOnAccent === "string" ? colors.textOnAccent : String(fallback.textOnAccent ?? "#FFFFFF"),
  };
}

function listVisibleThemes(store: PteConfigurationStore): ThemeCatalogEntrySummary[] {
  const all = store.listThemes();
  // Always keep LODNARB's own theme first, followed by user-imported themes.
  const lodnarb = all.filter((entry) => entry.id === LODNARB_PTE_THEME.id);
  const imported = all.filter((entry) => entry.origin === "imported");
  return [...lodnarb, ...imported];
}

let pteStore = createBasePteStore();
let importedSources = new Map<string, string>();
let hydratePromise: Promise<void> | null = null;

async function persistStoredState(activeThemeId: string, sources: Map<string, string>): Promise<boolean> {
  const payload: StoredThemeState = {
    version: 1,
    activeThemeId,
    imported: Array.from(sources.entries()).map(([id, rawJson]) => ({ id, rawJson })),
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
  activeTheme: PostCogThemeDefinition;
  activeThemeId: string;
  themes: ThemeCatalogEntrySummary[];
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
  hydratePromise = null;
  useAddonThemeStore.setState({
    loaded: false,
    activeTheme: pteStore.getActiveTheme(),
    activeThemeId: LODNARB_PTE_THEME.id,
    themes: listVisibleThemes(pteStore),
    warning: "",
    notice: "",
    noticeTone: "idle",
  });
}

export const useAddonThemeStore = create<AddonThemeStoreState>((set, get) => ({
  loaded: false,
  activeTheme: pteStore.getActiveTheme(),
  activeThemeId: LODNARB_PTE_THEME.id,
  themes: listVisibleThemes(pteStore),
  warning: "",
  notice: "",
  noticeTone: "idle",

  hydrate: () => {
    if (hydratePromise) return hydratePromise;
    const run = (async () => {
      const nextStore = createBasePteStore();
      const nextSources = new Map<string, string>();
      let warning = "";
      let desiredActiveId = LODNARB_PTE_THEME.id;

      let raw: string | null = null;
      try {
        raw = await getConfig(ADDON_THEME_STORAGE_KEY);
      } catch {
        warning = t("addonTheme.warning.fallbackLoadFailed");
      }

      if (raw && raw.trim()) {
        try {
          const parsed = JSON.parse(raw) as Partial<StoredThemeState>;
          if (parsed && typeof parsed === "object" && Array.isArray(parsed.imported)) {
            for (const entry of parsed.imported) {
              if (!entry || typeof entry.rawJson !== "string") continue;
              const imported = nextStore.importThemeJson(entry.rawJson, {
                activate: false,
                maxBytes: MAX_THEME_FILE_BYTES,
              });
              if (imported.accepted && imported.value && imported.value.id !== LODNARB_PTE_THEME.id) {
                nextSources.set(imported.value.id, entry.rawJson);
              }
            }
          }
          if (typeof parsed?.activeThemeId === "string" && parsed.activeThemeId.trim()) {
            desiredActiveId = parsed.activeThemeId.trim();
          }
        } catch {
          warning = t("addonTheme.warning.fallbackInvalid");
        }
      }

      if (desiredActiveId !== LODNARB_PTE_THEME.id) {
        const activated = nextStore.activateTheme(desiredActiveId);
        if (!activated) {
          nextStore.activateTheme(LODNARB_PTE_THEME.id);
          if (!warning) {
            warning = t("addonTheme.warning.fallbackMissing");
          }
        }
      } else {
        nextStore.activateTheme(LODNARB_PTE_THEME.id);
      }

      pteStore = nextStore;
      importedSources = nextSources;
      const activeTheme = pteStore.getActiveTheme();
      set({
        loaded: true,
        activeTheme,
        activeThemeId: activeTheme.id,
        themes: listVisibleThemes(pteStore),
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
    const nextActive = pteStore.getActiveTheme();
    const saved = await persistStoredState(nextActive.id, nextSources);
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
        themes: listVisibleThemes(pteStore),
        notice: msg,
        noticeTone: "warning",
      });
      return { ok: false, errorMessage: msg, contrastWarnings: preview.contrastWarnings };
    }

    importedSources = nextSources;
    const notice =
      preview.contrastWarnings.length > 0
        ? t("addonTheme.status.importedWithContrastWarning", { name: preview.name })
        : t("addonTheme.status.imported", { name: preview.name });
    set({
      activeTheme: nextActive,
      activeThemeId: nextActive.id,
      themes: listVisibleThemes(pteStore),
      warning: "",
      notice,
      noticeTone: preview.contrastWarnings.length > 0 ? "warning" : "success",
    });
    return { ok: true, errorMessage: null, contrastWarnings: preview.contrastWarnings };
  },

  selectTheme: async (themeId) => {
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
      themes: listVisibleThemes(pteStore),
      warning: "",
    });
    const saved = await persistStoredState(nextActive.id, importedSources);
    if (!saved) {
      set({ notice: t("addonTheme.error.notSaved"), noticeTone: "warning" });
      return prevId === nextActive.id ? true : false;
    }
    set({ notice: t("addonTheme.status.activated", { name: nextActive.name }), noticeTone: "success" });
    return true;
  },

  removeTheme: async (themeId) => {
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
    const saved = await persistStoredState(nextActive.id, nextSources);
    if (!saved) {
      if (prevRaw !== undefined) {
        pteStore.importThemeJson(prevRaw, { activate: prevActiveId === themeId, maxBytes: MAX_THEME_FILE_BYTES });
      }
      pteStore.activateTheme(prevActiveId);
      set({
        activeTheme: pteStore.getActiveTheme(),
        activeThemeId: pteStore.getActiveTheme().id,
        themes: listVisibleThemes(pteStore),
        notice: t("addonTheme.error.notSaved"),
        noticeTone: "warning",
      });
      return false;
    }
    importedSources = nextSources;
    set({
      activeTheme: nextActive,
      activeThemeId: nextActive.id,
      themes: listVisibleThemes(pteStore),
      warning: "",
      notice: t("addonTheme.status.removed"),
      noticeTone: "success",
    });
    return true;
  },

  restoreDefaultTheme: async () => {
    pteStore.activateTheme(LODNARB_PTE_THEME.id);
    const nextActive = pteStore.getActiveTheme();
    set({
      activeTheme: nextActive,
      activeThemeId: nextActive.id,
      themes: listVisibleThemes(pteStore),
      warning: "",
    });
    const saved = await persistStoredState(nextActive.id, importedSources);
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
