// File picker and JSON export helpers for add-on PTE themes.
// Uses expo-file-system/legacy (matching the rest of the app under SDK 58)
// and Android's cache-scoped FileProvider share sheet (theme-share/).

import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import { shareFile } from "../native/system-actions";
import { t } from "../strings";
import { MAX_THEME_FILE_BYTES } from "./store";

export const THEME_SHARE_DIR = "theme-share";

export type PickThemeFileResult =
  | { ok: true; rawJson: string; fileName: string }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled: false; errorMessage: string };

export async function pickThemeJsonFile(): Promise<PickThemeFileResult> {
  try {
    const res = await DocumentPicker.getDocumentAsync({
      type: ["application/json", "text/plain", "*/*"],
      multiple: false,
      copyToCacheDirectory: true,
    });
    if (res.canceled || !res.assets || res.assets.length === 0) {
      return { ok: false, cancelled: true };
    }
    const asset = res.assets[0];
    if (!asset?.uri) {
      return { ok: false, cancelled: false, errorMessage: t("addonTheme.error.readFailed") };
    }
    const deleteCachedCopy = async (): Promise<void> => {
      if (asset.uri.startsWith("file://") && FileSystem.cacheDirectory) {
        const prefix = `${FileSystem.cacheDirectory.replace(/\/+$/, "")}/DocumentPicker/`;
        if (asset.uri.startsWith(prefix)) {
          await FileSystem.deleteAsync(asset.uri, { idempotent: true }).catch(() => {});
        }
      }
    };
    if (typeof asset.size === "number" && asset.size > MAX_THEME_FILE_BYTES) {
      await deleteCachedCopy();
      return { ok: false, cancelled: false, errorMessage: t("addonTheme.error.tooLarge") };
    }
    if (typeof asset.size !== "number") {
      const info = await FileSystem.getInfoAsync(asset.uri);
      if (info.exists && typeof info.size === "number" && info.size > MAX_THEME_FILE_BYTES) {
        await deleteCachedCopy();
        return { ok: false, cancelled: false, errorMessage: t("addonTheme.error.tooLarge") };
      }
    }
    let rawJson: string;
    try {
      rawJson = await FileSystem.readAsStringAsync(asset.uri, {
        encoding: FileSystem.EncodingType.UTF8,
      });
    } finally {
      await deleteCachedCopy();
    }
    return { ok: true, rawJson, fileName: asset.name ?? "theme.json" };
  } catch {
    return { ok: false, cancelled: false, errorMessage: t("addonTheme.error.readFailed") };
  }
}

export function safeThemeExportFileName(themeName: string): string {
  const base = themeName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 60);
  return `${base || "lodnarb-theme"}.json`;
}

export async function exportThemeJsonFile(
  json: string,
  themeName: string,
): Promise<{ ok: boolean; errorMessage: string | null }> {
  try {
    const root = FileSystem.cacheDirectory;
    if (!root) {
      return { ok: false, errorMessage: t("addonTheme.error.exportUnavailable") };
    }
    const dir = `${root.endsWith("/") ? root : `${root}/`}${THEME_SHARE_DIR}`;
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
    const fileName = safeThemeExportFileName(themeName);
    const filePath = `${dir}/${fileName}`;
    await FileSystem.writeAsStringAsync(filePath, json, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    const res = await shareFile(filePath, "application/json", fileName);
    if (res.status !== "shared") {
      return { ok: false, errorMessage: t("addonTheme.error.exportUnavailable") };
    }
    return { ok: true, errorMessage: null };
  } catch {
    return { ok: false, errorMessage: t("addonTheme.error.exportFailed") };
  }
}
