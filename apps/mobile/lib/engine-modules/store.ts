// H5/H6/H7/H8: Zustand store backing the Modules and Images pages.
// Persists registry, remembered image settings, and gallery in SQLite `config`.
// Never emits prompts or image bytes into logs or diagnostics.

import * as FileSystem from "expo-file-system/legacy";
import { create } from "zustand";
import { getConfig, setConfig } from "../storage/database";
import musicEnginePins from "../../plugins/music-engine-hashes.json";
import builtInCatalogJson from "../../assets/module-catalog.json";
import { resolveHostDspInterfaceSha256, validateModuleManifest } from "./manifest";
import {
  CATALOG_CACHE_CONFIG_KEY,
  CATALOG_LAST_ANSWER_CONFIG_KEY,
  CATALOG_PREFS_CONFIG_KEY,
  CATALOG_SOURCES_CONFIG_KEY,
  OFFICIAL_SOURCE_ID,
  OFFICIAL_SOURCE_NAME,
  compareSemver,
  createDefaultCatalogSources,
  fetchCatalogIndex,
  fetchExploreDetails,
  isServerAnswerCatalogError,
  mapNativeCatalogError,
  normalizeCatalogUrl,
  parseCatalogIndex,
  parseCatalogSources,
  shouldReplaceCachedCatalog,
  validateSourceUrl,
  verifyDownloadedPackageMatchesEntry,
  type CachedCatalogRecord,
  type CatalogModuleEntry,
  type CatalogRelease,
  type CatalogSource,
  type ExploreDetails,
} from "./catalog";
import { emit as emitDiag } from "../diagnostics/event-log";
import { RealChatEngineSuspender, type ChatSuspendToken } from "../music/chat-suspender";
import {
  allowMusicRecoveryRetry,
  clearActiveSongMarker,
  loadActiveSongMarker,
  saveActiveJobMarker,
  type ActiveImageMarkerMeta,
} from "../music/recovery";
import { useMusicAddonStore } from "../music/store";
import {
  lodnarbModuleHostNative,
  subscribeModelTransferProgress,
  subscribeModuleCancelAction,
  subscribeModuleProgress,
} from "../native/module-host";
import { ImageJobController, type ImageJobProgress } from "./image-controller";
import { buildImageDiagnosticRecord, sanitizeImageLogFields, sanitizeImageMessage } from "./image-privacy";
import { acquireNpuOwner, canStartImage, isMusicStateBusy, releaseNpuOwner } from "./npu-guard";
import {
  DEFAULT_IMAGE_SETTINGS,
  IMAGES_GALLERY_CONFIG_KEY,
  IMAGES_SETTINGS_CONFIG_KEY,
  parseImageSettings,
  validateImageCreateSettings,
  type ImageGalleryItem,
  type ImageSettings,
} from "./image-template";
import { formatBytes } from "../models/format";
import { t } from "../strings";
import {
  installLodmodPackage,
  removeModuleVersion,
  rollbackModuleVersion,
  type ModuleInstallFs,
  type PackageInspectionOk,
} from "./package";
import {
  collectModelShasToDelete,
  createEmptyModuleRegistry,
  MODULE_REGISTRY_CONFIG_KEY,
  parseModuleRegistry,
  recordInstalledVersion,
  recordRemovedVersion,
  recordRollback,
  selectActiveImageModule,
  type InstalledVersionRecord,
  type ModuleEntryState,
  type ModuleRegistryState,
} from "./registry";
import type { ModuleModelSpec } from "./types";

async function readJsonConfig(key: string): Promise<unknown> {
  try {
    const raw = await getConfig(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function writeJsonConfig(key: string, value: unknown): Promise<boolean> {
  try {
    await setConfig(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export const IMAGES_GALLERY_DAMAGED_BACKUP_KEY = "images_gallery_damaged_backup";

type StrictGalleryRead =
  | { ok: true; items: ImageGalleryItem[] }
  | { ok: false; kind: "read_error"; error: string }
  | { ok: false; kind: "corrupt"; raw: string; error: string };

/**
 * Brief 089 (4) / Brief 093 P3: Distinguishes an empty gallery, a read I/O error
 * (which blocks writing), and damaged JSON (which is backed up and rebuilt from PNGs).
 */
async function readGalleryStrict(): Promise<StrictGalleryRead> {
  let raw: string | null;
  try {
    raw = await getConfig(IMAGES_GALLERY_CONFIG_KEY);
  } catch (err) {
    return { ok: false, kind: "read_error", error: err instanceof Error ? err.message : String(err) };
  }
  if (!raw || !raw.trim()) return { ok: true, items: [] };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return { ok: false, kind: "corrupt", raw, error: "Gallery list is not an array." };
    }
    return { ok: true, items: parsed as ImageGalleryItem[] };
  } catch (err) {
    return { ok: false, kind: "corrupt", raw, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Brief 093 P1: Always replaces any existing entry with the same id or file name. */
export function upsertGalleryItem(
  items: ImageGalleryItem[],
  item: ImageGalleryItem,
): ImageGalleryItem[] {
  const fileName = galleryFileNameFromUri(item.uri);
  const rest = items.filter(
    (existing) => existing.id !== item.id && galleryFileNameFromUri(existing.uri) !== fileName,
  );
  return [item, ...rest];
}

/** Brief 089 (3): Waits for gallery persistence and retries on failure. */
async function writeGalleryWithRetry(items: ImageGalleryItem[], maxAttempts = 2): Promise<boolean> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const ok = await writeJsonConfig(IMAGES_GALLERY_CONFIG_KEY, items);
    if (ok) return true;
  }
  return false;
}

function galleryFileNameFromUri(uri: string): string {
  const idx = uri.lastIndexOf("/");
  return idx >= 0 ? uri.slice(idx + 1) : uri;
}

function toFileUri(pathOrUri: string): string {
  return pathOrUri.startsWith("file://") ? pathOrUri : `file://${pathOrUri}`;
}

function emitModuleDiag(
  event: string,
  outcome: "ok" | "cancelled" | "failed",
  fields: Record<string, unknown>,
  secret?: { prompt?: string },
): void {
  try {
    emitDiag({
      category: "action",
      event,
      outcome,
      fields: sanitizeImageLogFields(fields, secret),
    });
  } catch {
    // Diagnostics must never break user flows.
  }
}

/**
 * Every file step of an install runs natively: Expo's file library refuses to create anything
 * outside `files` and `cache`, and modules live in `no_backup`.
 */
function createAndroidInstallFs(): ModuleInstallFs {
  const host = () => {
    const native = lodnarbModuleHostNative();
    if (!native) throw new Error("Native module worker unavailable in this build.");
    return native;
  };

  return {
    async writeStagingFile() {
      throw new Error("writeStagingFile is disabled: use native streaming installLodmodFromUri.");
    },
    async promoteStaging(id, version) {
      await host().promoteStaging(id, version);
    },
    async probeHealth(id, version) {
      const native = lodnarbModuleHostNative();
      if (!native) return { ok: false, error: "Native module worker unavailable in this build." };
      const reg = useModuleHostStore.getState().registry;
      const rec = reg.modules[id]?.versions[version];
      const pending = useModuleHostStore.getState().pendingInspection;
      const entryLibrary = rec?.entryLibrary ?? pending?.manifest.entryLibrary ?? "";
      const loadOrder = [...(rec?.loadOrder ?? pending?.manifest.loadOrder ?? [])];
      const dspDir = rec?.dspLibraryDir ?? pending?.manifest.dspLibraryDir;
      return native.probeHealth(id, version, entryLibrary, loadOrder, dspDir);
    },
    async writePointerAtomic(id, current, previous) {
      await host().writeModulePointer(id, current, previous);
    },
    async readPointer(id) {
      try {
        const pointer = await host().readModulePointer(id);
        return { current: pointer.current ?? null, previous: pointer.previous ?? null };
      } catch {
        return { current: null, previous: null };
      }
    },
    async removeStaging(id, version) {
      await host().removeStaging(id, version).catch(() => undefined);
    },
    async removeVersion(id, version) {
      await host().removeModuleVersion(id, version).catch(() => undefined);
    },
    async hasVersion(id, version) {
      return host().hasModuleVersion(id, version);
    },
  };
}

export interface ModelDownloadState {
  status: "missing" | "downloading" | "paused" | "installed" | "failed";
  bytesWritten: number;
  totalBytes: number;
  error?: string;
}

export interface ModuleHostStoreState {
  loaded: boolean;
  workerAvailable: boolean;
  modulesRoot: string | null;
  modelsRoot: string | null;
  galleryRoot: string | null;
  registry: ModuleRegistryState;
  pendingInspection: PackageInspectionOk | null;
  busyMessage: string | null;
  lastError: string | null;
  modelStates: Record<string, ModelDownloadState>;
  activeModuleLayoutJson: string | null;

  // Brief 095: Offline-first module catalog state (never fetched automatically).
  catalogSources: CatalogSource[];
  catalogSourcesReadFailed: boolean;
  catalogAllowPrerelease: boolean;
  catalogCache: Record<string, CachedCatalogRecord>;
  catalogLastAnswerAt: Record<string, number>;
  catalogChecking: boolean;
  catalogErrors: Record<string, string>;
  exploreDetails: Record<string, ExploreDetails>;
  exploreLoading: Record<string, boolean>;
  exploreErrors: Record<string, string>;
  packageDownloads: Record<string, ModelDownloadState>;
  pendingCatalogInstall: {
    sourceId: string;
    sourceName: string;
    sourceUrl: string;
    expectedId: string;
    expectedVersion: string;
    expectedSha256: string;
    expectedSize: number;
    downloadedFileName: string;
  } | null;

  imageSettings: ImageSettings;
  gallery: ImageGalleryItem[];
  galleryReadFailed: boolean;
  gallerySavePending: boolean;
  lastImage: ImageGalleryItem | null;
  imageRunning: boolean;
  imageCancelRequested: boolean;
  imageProgress: ImageJobProgress | null;
  imageStatusText: string;
  imageWarningText: string | null;

  load(): Promise<void>;
  inspectPackageUri(uri: string): Promise<PackageInspectionOk | null>;
  clearPendingInspection(): void;
  confirmInstallPending(userAcceptedUntrusted: boolean): Promise<{ ok: boolean; rolledBack?: boolean; error?: string }>;
  rollback(id: string): Promise<{ ok: boolean; error?: string }>;
  remove(id: string, version?: string, opts?: { removeModels?: boolean }): Promise<void>;

  importModelFile(model: ModuleModelSpec, uri: string): Promise<boolean>;
  startModelDownload(model: ModuleModelSpec): Promise<void>;
  cancelModelDownload(model: ModuleModelSpec): Promise<void>;

  checkCatalog(): Promise<void>;
  loadExploreDetails(sourceId: string, entry: CatalogModuleEntry): Promise<void>;
  addCatalogSource(name: string, url: string): Promise<{ ok: boolean; error?: string }>;
  toggleCatalogSource(sourceId: string, enabled: boolean): Promise<void>;
  removeCatalogSource(sourceId: string): Promise<void>;
  restoreDefaultCatalogSources(): Promise<void>;
  setCatalogAllowPrerelease(allow: boolean): Promise<void>;
  downloadCatalogPackage(
    source: CatalogSource,
    entry: CatalogModuleEntry,
    release: CatalogRelease,
  ): Promise<boolean>;
  cancelCatalogPackageDownload(sha256: string): Promise<void>;

  updateImageSettings(patch: Partial<ImageSettings>): void;
  resetImageSettings(): void;
  applySettingsFromGallery(item: ImageGalleryItem): void;
  createImage(): Promise<void>;
  cancelImage(): Promise<void>;
  saveGalleryItem(item: ImageGalleryItem): Promise<boolean>;
  shareGalleryItem(item: ImageGalleryItem): Promise<void>;
  deleteGalleryItem(id: string): Promise<void>;
  retrySaveGallery(): Promise<boolean>;
  clearFeedback(): void;
}

function readInstalledLayout(root: string | null, rec: InstalledVersionRecord | null): Promise<string | null> {
  if (!root || !rec?.layoutFile) return Promise.resolve(null);
  const uri = toFileUri(`${root.replace(/\/+$/, "")}/${rec.id}/versions/${rec.version}/${rec.layoutFile}`);
  return FileSystem.readAsStringAsync(uri).catch(() => null);
}

let eventsSubscribed = false;
let startupCleanupDone = false;
let galleryRecoveryDone = false;

export function resetImageRecoveryForTests(): void {
  startupCleanupDone = false;
  galleryRecoveryDone = false;
}

/** X1: Startup cleanup runs once per app start, never while an install runs or waits. */
export function shouldRunStartupCleanup(state: {
  alreadyDone: boolean;
  installBusy: boolean;
  hasPending: boolean;
}): boolean {
  return !state.alreadyDone && !state.installBusy && !state.hasPending;
}

const HOST_DSP_INTERFACE_SHA256 = resolveHostDspInterfaceSha256(musicEnginePins);

export const useModuleHostStore = create<ModuleHostStoreState>((set, get) => ({
  loaded: false,
  workerAvailable: false,
  modulesRoot: null,
  modelsRoot: null,
  galleryRoot: null,
  registry: createEmptyModuleRegistry(),
  pendingInspection: null,
  busyMessage: null,
  lastError: null,
  modelStates: {},
  activeModuleLayoutJson: null,

  catalogSources: createDefaultCatalogSources(),
  catalogSourcesReadFailed: false,
  catalogAllowPrerelease: false,
  catalogCache: {},
  catalogLastAnswerAt: {},
  catalogChecking: false,
  catalogErrors: {},
  exploreDetails: {},
  exploreLoading: {},
  exploreErrors: {},
  packageDownloads: {},
  pendingCatalogInstall: null,

  imageSettings: { ...DEFAULT_IMAGE_SETTINGS },
  gallery: [],
  galleryReadFailed: false,
  gallerySavePending: false,
  lastImage: null,
  imageRunning: false,
  imageCancelRequested: false,
  imageProgress: null,
  imageStatusText: "",
  imageWarningText: null,

  async load() {
    let registry = parseModuleRegistry(await readJsonConfig(MODULE_REGISTRY_CONFIG_KEY));
    const imageSettings = parseImageSettings(await readJsonConfig(IMAGES_SETTINGS_CONFIG_KEY));
    // Brief 095 / Brief 096 C9: Load sources strictly so a failed read never overwrites saved sources.
    let catalogSources: CatalogSource[] = get().catalogSources;
    let catalogSourcesReadFailed = false;
    let sourcesReadError: string | null = null;
    try {
      const rawSourcesStr = await getConfig(CATALOG_SOURCES_CONFIG_KEY);
      if (!rawSourcesStr || !rawSourcesStr.trim()) {
        catalogSources = createDefaultCatalogSources();
      } else {
        const parsedSources = JSON.parse(rawSourcesStr) as unknown;
        if (!Array.isArray(parsedSources)) {
          throw new Error("Catalog sources is not an array.");
        }
        catalogSources = parseCatalogSources(parsedSources);
      }
    } catch {
      catalogSourcesReadFailed = true;
      sourcesReadError = t("modules.catalog.sourcesReadFailed");
      if (catalogSources.length === 0) catalogSources = createDefaultCatalogSources();
    }
    const rawCatalogPrefs = await readJsonConfig(CATALOG_PREFS_CONFIG_KEY);
    const catalogAllowPrerelease = Boolean(
      rawCatalogPrefs &&
      typeof rawCatalogPrefs === "object" &&
      (rawCatalogPrefs as { allowPrerelease?: unknown }).allowPrerelease === true,
    );
    const rawCache = await readJsonConfig(CATALOG_CACHE_CONFIG_KEY);
    const catalogCache: Record<string, CachedCatalogRecord> = {};
    if (rawCache && typeof rawCache === "object" && !Array.isArray(rawCache)) {
      for (const [k, v] of Object.entries(rawCache as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const rec = v as Partial<CachedCatalogRecord>;
        if (typeof rec.sourceId !== "string" || typeof rec.sourceUrl !== "string") continue;
        try {
          catalogCache[k] = {
            sourceId: rec.sourceId,
            sourceUrl: rec.sourceUrl,
            fetchedAt: typeof rec.fetchedAt === "number" ? rec.fetchedAt : 0,
            index: parseCatalogIndex(rec.index),
          };
        } catch {
          // Ignore unreadable cached catalog entry.
        }
      }
    }
    // Brief 096 C4: Always compare built-in official catalog revision against cached revision.
    try {
      const bundled = parseCatalogIndex(builtInCatalogJson);
      const existingOfficial = catalogCache[OFFICIAL_SOURCE_ID] ?? null;
      if (shouldReplaceCachedCatalog(existingOfficial, bundled)) {
        catalogCache[OFFICIAL_SOURCE_ID] = {
          sourceId: OFFICIAL_SOURCE_ID,
          sourceUrl: catalogSources.find((s) => s.id === OFFICIAL_SOURCE_ID)?.url ?? "",
          fetchedAt: existingOfficial?.fetchedAt ?? 0,
          index: bundled,
        };
      }
    } catch {
      // Keep existing cache if bundled JSON fails to parse.
    }
    const rawLastAnswer = await readJsonConfig(CATALOG_LAST_ANSWER_CONFIG_KEY);
    const catalogLastAnswerAt: Record<string, number> = {};
    if (rawLastAnswer && typeof rawLastAnswer === "object" && !Array.isArray(rawLastAnswer)) {
      for (const [k, v] of Object.entries(rawLastAnswer as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) {
          catalogLastAnswerAt[k] = v;
        }
      }
    }
    for (const [k, rec] of Object.entries(catalogCache)) {
      if (!catalogLastAnswerAt[k] && rec.fetchedAt > 0) {
        catalogLastAnswerAt[k] = rec.fetchedAt;
      }
    }
    const galleryRead = await readGalleryStrict();
    let gallery: ImageGalleryItem[] = galleryRead.ok ? galleryRead.items : get().gallery;
    let galleryReadFailed = false;
    let gallerySavePending = get().gallerySavePending;
    let loadError: string | null = null;
    let rebuiltFromCorrupt = false;
    if (!galleryRead.ok) {
      if (galleryRead.kind === "corrupt") {
        // Brief 093 P3: Keep a backup copy of the damaged text, tell the user once,
        // and rebuild the gallery list from complete PNG files instead of blocking forever.
        let backedUp = false;
        try {
          await setConfig(IMAGES_GALLERY_DAMAGED_BACKUP_KEY, galleryRead.raw);
          backedUp = true;
        } catch {
          backedUp = false;
        }
        if (backedUp) {
          gallery = [];
          galleryReadFailed = false;
          gallerySavePending = false;
          rebuiltFromCorrupt = true;
          loadError = t("images.gallery.damagedRecovered");
        } else {
          galleryReadFailed = true;
          loadError = t("images.gallery.readFailed");
        }
      } else {
        galleryReadFailed = true;
        loadError = t("images.gallery.readFailed");
      }
    }

    const native = lodnarbModuleHostNative();
    let workerAvailable = false;
    let modulesRoot: string | null = null;
    let modelsRoot: string | null = null;
    let galleryRoot: string | null = null;
    if (native) {
      workerAvailable = await native.isWorkerAvailable().catch(() => false);
      modulesRoot = await native.getModulesRoot().catch(() => null);
      modelsRoot = await native.getModelsRoot().catch(() => null);
      galleryRoot = await native.getGalleryRoot().catch(() => null);
      // X1/S2: Remove stale .incoming and .staging folders ONCE per app start,
      // and never while an install is running or waiting for user confirmation.
      if (
        shouldRunStartupCleanup({
          alreadyDone: startupCleanupDone,
          installBusy: get().busyMessage !== null,
          hasPending: get().pendingInspection !== null,
        })
      ) {
        startupCleanupDone = true;
        await native.cleanupStaleStaging().catch(() => undefined);
      }
      // V7: Rebuild registry from actual files on disk as the single source of truth.
      const diskModules = await native.listInstalledOnDisk().catch(() => null);
      if (diskModules) {
        const rebuilt: Record<string, ModuleEntryState> = {};
        for (const dm of diskModules) {
          const versions: Record<string, InstalledVersionRecord> = {};
          for (const dv of dm.versions) {
            try {
              const mf = validateModuleManifest(JSON.parse(dv.manifestJson), {
                hostDspInterfaceSha256: HOST_DSP_INTERFACE_SHA256,
              });
              const prevRec = registry.modules[dm.id]?.versions[dv.version];
              versions[dv.version] = {
                id: mf.id,
                version: mf.version,
                kind: mf.kind ?? mf.modalities[0] ?? "custom",
                sizeBytes: dv.sizeBytes,
                licenseSpdx: mf.licenseSpdx,
                trustState: prevRec?.trustState ?? "unsigned",
                packageSha256: prevRec?.packageSha256 ?? "",
                entryLibrary: mf.entryLibrary,
                loadOrder: [...mf.loadOrder],
                ...(mf.dspLibraryDir ? { dspLibraryDir: mf.dspLibraryDir } : {}),
                ...(mf.layoutFile ? { layoutFile: mf.layoutFile } : {}),
                usesHtp: mf.backends.includes("bestagon_htp") || mf.requiresExclusiveHtp,
                minRamBytes: mf.minRamBytes,
                modelsNeeded: [...(mf.modelsNeeded ?? [])],
                ...(prevRec?.sourceId !== undefined ? { sourceId: prevRec.sourceId } : {}),
                ...(prevRec?.sourceName !== undefined ? { sourceName: prevRec.sourceName } : {}),
                ...(prevRec?.sourceUrl !== undefined ? { sourceUrl: prevRec.sourceUrl } : {}),
              };
            } catch {
              // Skip unreadable/invalid manifest on disk.
            }
          }
          // Brief 108 A: List every healthy version reported natively (interrupted installs are
          // already hidden and cleaned up via `.activating` in native code). If pointer.json is
          // missing or unreadable, pick the newest healthy version and rewrite the pointer.
          const verKeys = Object.keys(versions).sort(compareSemver);
          if (verKeys.length > 0) {
            const hasUsableCurrent = Boolean(dm.current && versions[dm.current]);
            const current = hasUsableCurrent ? dm.current! : verKeys[verKeys.length - 1]!;
            const previous = dm.previous && dm.previous !== current && versions[dm.previous] ? dm.previous : null;
            if (!hasUsableCurrent) {
              await native.writeModulePointer?.(dm.id, current, previous)?.catch(() => undefined);
            }
            rebuilt[dm.id] = {
              id: dm.id,
              kind: versions[current]!.kind,
              currentVersion: current,
              previousVersion: previous,
              versions,
            };
          }
        }
        registry = { schemaVersion: 1, modules: rebuilt };
        await writeJsonConfig(MODULE_REGISTRY_CONFIG_KEY, registry);
      }
    }

    const activeImg = selectActiveImageModule(registry);
    const activeModuleLayoutJson = await readInstalledLayout(modulesRoot, activeImg);

    const modelStates: Record<string, ModelDownloadState> = {};
    if (native && activeImg) {
      for (const m of activeImg.modelsNeeded) {
        // V9: Content-addressed lookup by model SHA-256.
        const verified = await native.isModelVerified(m.sha256, m.fileName, m.sizeBytes, m.sha256).catch(() => false);
        modelStates[m.id] = {
          status: verified ? "installed" : "missing",
          bytesWritten: verified ? m.sizeBytes : 0,
          totalBytes: m.sizeBytes,
        };
      }
    }

    if (!eventsSubscribed) {
      eventsSubscribed = true;
      subscribeModuleProgress((ev) => {
        set({
          imageProgress: {
            phase: ev.stage || "render",
            step: ev.step,
            totalSteps: ev.totalSteps,
            fraction: ev.fraction,
          },
        });
      });
      subscribeModelTransferProgress((ev) => {
        set((s) => {
          if (s.packageDownloads[ev.modelId]) {
            return {
              packageDownloads: {
                ...s.packageDownloads,
                [ev.modelId]: {
                  ...s.packageDownloads[ev.modelId]!,
                  status: "downloading",
                  bytesWritten: ev.bytesWritten,
                  totalBytes: ev.totalBytes > 0 ? ev.totalBytes : s.packageDownloads[ev.modelId]!.totalBytes,
                },
              },
            };
          }
          return {
            modelStates: {
              ...s.modelStates,
              [ev.modelId]: {
                ...(s.modelStates[ev.modelId] ?? { status: "downloading", bytesWritten: 0, totalBytes: ev.totalBytes }),
                status: "downloading",
                bytesWritten: ev.bytesWritten,
                totalBytes: ev.totalBytes > 0 ? ev.totalBytes : s.modelStates[ev.modelId]?.totalBytes ?? 0,
              },
            },
          };
        });
      });
      subscribeModuleCancelAction(() => {
        void get().cancelImage();
      });
    }

    const activeMarker = await loadActiveSongMarker().catch(() => null);
    const shouldRecoverGallery =
      !galleryReadFailed &&
      !get().imageRunning &&
      (!galleryRecoveryDone || rebuiltFromCorrupt);
    if (shouldRecoverGallery) {
      let recoveredAny = false;
      if (native?.listGalleryFiles) {
        // Brief 089 (3) / Brief 093 P1: Clean up temp files & reconcile complete PNGs ONCE per start
        // (and after corrupt JSON backup), never while a picture is running.
        galleryRecoveryDone = true;
        const onDisk = await native.listGalleryFiles().catch(() => null);
        if (onDisk) {
          const known = new Set(gallery.map((g) => galleryFileNameFromUri(g.uri)));
          for (const f of onDisk) {
            if (known.has(f.fileName)) continue;
            const meta =
              activeMarker?.kind === "image" && activeMarker.imageMeta?.fileName === f.fileName
                ? activeMarker.imageMeta
                : undefined;
            gallery = upsertGalleryItem(gallery, {
              id: meta ? activeMarker!.jobId : f.fileName.replace(/\.png$/i, ""),
              uri: toFileUri(f.path),
              moduleId: meta?.moduleId ?? "unknown",
              moduleVersion: meta?.moduleVersion ?? "",
              width: meta?.width ?? f.width,
              height: meta?.height ?? f.height,
              steps: meta?.steps ?? 0,
              seed: meta?.seed ?? 0,
              prompt: meta?.prompt ?? "",
              createdAt: f.createdAt,
              durationMs: meta?.durationMs ?? 0,
            });
            recoveredAny = true;
          }
        }
      }
      if (recoveredAny || rebuiltFromCorrupt) {
        const saved = await writeGalleryWithRetry(gallery);
        if (saved) {
          gallerySavePending = false;
          if (activeMarker?.kind === "image" && activeMarker.stage === "finished" && !activeMarker.suspendToken) {
            await clearActiveSongMarker().catch(() => undefined);
          }
        } else {
          gallerySavePending = true;
          loadError = t("images.gallery.persistFailed");
        }
      } else if (activeMarker?.kind === "image" && activeMarker.stage === "finished" && !activeMarker.suspendToken) {
        await clearActiveSongMarker().catch(() => undefined);
      }
    }

    set({
      loaded: true,
      workerAvailable,
      modulesRoot,
      modelsRoot,
      galleryRoot,
      registry,
      catalogSources,
      catalogSourcesReadFailed,
      catalogAllowPrerelease,
      catalogCache,
      catalogLastAnswerAt,
      imageSettings,
      gallery,
      galleryReadFailed,
      gallerySavePending,
      // Brief 093 P1: Do not overwrite an existing lastError with null when load() has nothing new to say.
      lastError: loadError !== null ? loadError : sourcesReadError !== null ? sourcesReadError : get().lastError,
      lastImage: gallery[0] ?? null,
      modelStates,
      activeModuleLayoutJson,
    });
  },

  async inspectPackageUri(uri) {
    // X1: Ensure startup cleanup never runs after the first install begins.
    startupCleanupDone = true;
    set({ busyMessage: "inspecting", lastError: null, pendingInspection: null });
    try {
      const native = lodnarbModuleHostNative();
      if (!native) {
        set({ busyMessage: null, lastError: t("modules.hostUnavailable") });
        return null;
      }
      // S1/S2: One native streaming path for EVERY package size (small or >20 MB).
      const staged = await native.installLodmodFromUri(uri);
      let manifest: PackageInspectionOk["manifest"];
      try {
        manifest = validateModuleManifest(JSON.parse(staged.manifestJson), {
          hostDspInterfaceSha256: HOST_DSP_INTERFACE_SHA256,
        });
      } catch (err) {
        await native.removeStaging(staged.id, staged.version).catch(() => undefined);
        const msg = sanitizeImageMessage(err instanceof Error ? err.message : String(err));
        set({ busyMessage: null, lastError: msg });
        emitModuleDiag("modules.inspect_failed", "failed", { code: "invalid_manifest" });
        return null;
      }
      const inspection: PackageInspectionOk = {
        ok: true,
        manifest,
        manifestJson: staged.manifestJson,
        packageSha256: staged.packageSha256,
        trustState: "unsigned",
        requiresWarning: true,
        keyId: null,
        keyLabel: null,
        totalBytes: staged.totalBytes,
        files: new Map(),
      };
      set({ busyMessage: null, pendingInspection: inspection });
      return inspection;
    } catch (err) {
      const msg = sanitizeImageMessage(err instanceof Error ? err.message : String(err));
      set({ busyMessage: null, lastError: msg });
      return null;
    }
  },

  clearPendingInspection() {
    const pending = get().pendingInspection;
    const pendingCat = get().pendingCatalogInstall;
    set({ pendingInspection: null, pendingCatalogInstall: null });
    const native = lodnarbModuleHostNative();
    if (native) {
      if (pending) {
        void native.removeStaging(pending.manifest.id, pending.manifest.version).catch(() => undefined);
      }
      // Brief 096 C7: Delete downloaded package archive when user cancels/refuses install.
      if (pendingCat?.downloadedFileName) {
        void native.removeDownloadedPackage?.(pendingCat.downloadedFileName)?.catch(() => undefined);
      }
    }
  },

  async confirmInstallPending(userAcceptedUntrusted) {
    const inspection = get().pendingInspection;
    const root = get().modulesRoot;
    if (!inspection) return { ok: false, error: "No module selected." };
    if (!root) return { ok: false, error: "Native module worker unavailable." };

    set({ busyMessage: "installing", lastError: null });
    try {
      const fs = createAndroidInstallFs();
      const existingVer = get().registry.modules[inspection.manifest.id]?.versions[inspection.manifest.version];
      const res = await installLodmodPackage(fs, inspection, {
        userAcceptedUntrusted,
        existingVersionSha256: existingVer?.packageSha256 ?? null,
        // S1: Native staging already extracted & verified read-only files — never rewrite manifest.json.
        alreadyStaged: true,
      });
      if (res.alreadyInstalled) {
        await fs.removeStaging(inspection.manifest.id, inspection.manifest.version).catch(() => undefined);
        const dlName = get().pendingCatalogInstall?.downloadedFileName;
        if (dlName) {
          await lodnarbModuleHostNative()?.removeDownloadedPackage?.(dlName)?.catch(() => undefined);
        }
        set({ busyMessage: null, pendingInspection: null, pendingCatalogInstall: null });
        return {
          ok: true,
          rolledBack: false,
          error: t("modules.alreadyInstalled", { id: inspection.manifest.id, version: inspection.manifest.version }),
        };
      }
      if (res.rolledBack) {
        const dlName = get().pendingCatalogInstall?.downloadedFileName;
        if (dlName) {
          await lodnarbModuleHostNative()?.removeDownloadedPackage?.(dlName)?.catch(() => undefined);
        }
        const error = res.error ?? "Health check failed.";
        set({ busyMessage: null, pendingInspection: null, pendingCatalogInstall: null, lastError: error });
        emitModuleDiag("modules.install_rolled_back", "failed", {
          moduleId: inspection.manifest.id,
          moduleVersion: inspection.manifest.version,
          error,
        });
        return { ok: false, rolledBack: true, error };
      }

      const pendingCat = get().pendingCatalogInstall;
      const matchedCat =
        pendingCat &&
        pendingCat.expectedId === inspection.manifest.id &&
        pendingCat.expectedVersion === inspection.manifest.version &&
        pendingCat.expectedSha256 === inspection.packageSha256.toLowerCase()
          ? pendingCat
          : null;
      const rec: InstalledVersionRecord = {
        id: inspection.manifest.id,
        version: inspection.manifest.version,
        kind: inspection.manifest.kind ?? inspection.manifest.modalities[0] ?? "custom",
        sizeBytes: inspection.totalBytes,
        licenseSpdx: inspection.manifest.licenseSpdx,
        trustState: inspection.trustState,
        packageSha256: inspection.packageSha256,
        entryLibrary: inspection.manifest.entryLibrary,
        loadOrder: [...inspection.manifest.loadOrder],
        ...(inspection.manifest.dspLibraryDir ? { dspLibraryDir: inspection.manifest.dspLibraryDir } : {}),
        ...(inspection.manifest.layoutFile ? { layoutFile: inspection.manifest.layoutFile } : {}),
        usesHtp: inspection.manifest.backends.includes("bestagon_htp") || inspection.manifest.requiresExclusiveHtp,
        minRamBytes: inspection.manifest.minRamBytes,
        modelsNeeded: [...(inspection.manifest.modelsNeeded ?? [])],
        sourceId: matchedCat?.sourceId ?? null,
        sourceName: matchedCat?.sourceName ?? null,
        sourceUrl: matchedCat ? normalizeCatalogUrl(matchedCat.sourceUrl) : null,
      };
      const nextRegistry = recordInstalledVersion(get().registry, rec);
      writeJsonConfig(MODULE_REGISTRY_CONFIG_KEY, nextRegistry);
      // Brief 096 C7: Remove downloaded package archive from cache after successful install.
      if (pendingCat?.downloadedFileName) {
        await lodnarbModuleHostNative()?.removeDownloadedPackage?.(pendingCat.downloadedFileName)?.catch(() => undefined);
      }
      const activeImg = selectActiveImageModule(nextRegistry);
      const activeModuleLayoutJson = await readInstalledLayout(root, activeImg);
      set({
        registry: nextRegistry,
        pendingInspection: null,
        pendingCatalogInstall: null,
        busyMessage: null,
        activeModuleLayoutJson,
      });
      emitModuleDiag("modules.installed", "ok", {
        moduleId: rec.id,
        moduleVersion: rec.version,
        sizeBytes: rec.sizeBytes,
        trustState: rec.trustState,
      });
      return { ok: true, rolledBack: false };
    } catch (err) {
      const msg = sanitizeImageMessage(err instanceof Error ? err.message : String(err));
      set({ busyMessage: null, pendingInspection: null, lastError: msg });
      return { ok: false, error: msg };
    }
  },

  async rollback(id) {
    const root = get().modulesRoot;
    if (!root) return { ok: false, error: "Native module worker unavailable." };
    set({ busyMessage: "rollback", lastError: null });
    const res = await rollbackModuleVersion(createAndroidInstallFs(), id);
    if (!res.ok) {
      set({ busyMessage: null, lastError: res.error ?? "Rollback failed." });
      return { ok: false, error: res.error };
    }
    const nextRegistry = recordRollback(get().registry, id);
    const saved = await writeJsonConfig(MODULE_REGISTRY_CONFIG_KEY, nextRegistry);
    const activeModuleLayoutJson = await readInstalledLayout(root, selectActiveImageModule(nextRegistry));
    set({
      registry: nextRegistry,
      busyMessage: null,
      activeModuleLayoutJson,
      lastError: saved ? null : t("modules.persistFailed"),
    });
    emitModuleDiag("modules.rollback", "ok", { moduleId: id, moduleVersion: res.currentVersion });
    return { ok: true };
  },

  async remove(id, version, opts) {
    const root = get().modulesRoot;
    const modelsRoot = get().modelsRoot;
    if (!root) return;
    set({ busyMessage: "remove", lastError: null });
    const prevRegistry = get().registry;
    const native = lodnarbModuleHostNative();
    let rmError: string | null = null;
    try {
      if (version === undefined && native) {
        // V8: Removes all version folders of this module id, including ones older than previousVersion.
        await native.removeModuleAll(id);
      } else {
        await removeModuleVersion(createAndroidInstallFs(), id, version);
      }
    } catch (err) {
      rmError = sanitizeImageMessage(err instanceof Error ? err.message : String(err));
      set({ busyMessage: null, lastError: rmError });
      return;
    }
    // R13/V9: Only remove model SHA-256 folders NOT needed by any other installed module.
    if (opts?.removeModels && modelsRoot && native) {
      const shas = collectModelShasToDelete(prevRegistry, id);
      for (const sha of shas) {
        await native.removeModel(sha).catch(() => undefined);
      }
    }
    const nextRegistry = recordRemovedVersion(prevRegistry, id, version);
    const saved = await writeJsonConfig(MODULE_REGISTRY_CONFIG_KEY, nextRegistry);
    const activeModuleLayoutJson = await readInstalledLayout(root, selectActiveImageModule(nextRegistry));
    set({
      registry: nextRegistry,
      busyMessage: null,
      activeModuleLayoutJson,
      lastError: saved ? null : t("modules.persistFailed"),
    });
    emitModuleDiag("modules.removed", "ok", { moduleId: id, moduleVersion: version ?? "all" });
  },

  async importModelFile(model, uri) {
    const native = lodnarbModuleHostNative();
    if (!native) return false;
    set((s) => ({
      modelStates: {
        ...s.modelStates,
        [model.id]: { status: "downloading", bytesWritten: 0, totalBytes: model.sizeBytes },
      },
    }));
    try {
      // R2/V9: Stream copy + free-space check + SHA-256 verification natively under model SHA-256.
      await native.copyModelFile(model.sha256, model.fileName, uri, model.sizeBytes, model.sha256);
      set((s) => ({
        modelStates: {
          ...s.modelStates,
          [model.id]: { status: "installed", bytesWritten: model.sizeBytes, totalBytes: model.sizeBytes },
        },
      }));
      return true;
    } catch (err) {
      const msg = sanitizeImageMessage(err instanceof Error ? err.message : String(err));
      set((s) => ({
        modelStates: {
          ...s.modelStates,
          [model.id]: { status: "failed", bytesWritten: 0, totalBytes: model.sizeBytes, error: msg },
        },
      }));
      return false;
    }
  },

  async startModelDownload(model) {
    const native = lodnarbModuleHostNative();
    if (!native) return;
    const prev = get().modelStates[model.id];
    set((s) => ({
      modelStates: {
        ...s.modelStates,
        [model.id]: { status: "downloading", bytesWritten: prev?.bytesWritten ?? 0, totalBytes: model.sizeBytes },
      },
    }));
    try {
      // R2/S4/V9: Resumable native HTTP download under model SHA-256 with foreground service.
      await native.downloadModel(model.sha256, model.fileName, model.sourceUrl, model.sizeBytes, model.sha256);
      set((s) => ({
        modelStates: {
          ...s.modelStates,
          [model.id]: { status: "installed", bytesWritten: model.sizeBytes, totalBytes: model.sizeBytes },
        },
      }));
    } catch (err) {
      const msg = sanitizeImageMessage(err instanceof Error ? err.message : String(err));
      set((s) => ({
        modelStates: {
          ...s.modelStates,
          [model.id]: { ...s.modelStates[model.id], status: "failed", totalBytes: model.sizeBytes, error: msg },
        },
      }));
    }
  },

  async cancelModelDownload(model) {
    const native = lodnarbModuleHostNative();
    if (native) await native.cancelModelTransfer(model.sha256).catch(() => undefined);
    set((s) => ({
      modelStates: {
        ...s.modelStates,
        [model.id]: {
          ...(s.modelStates[model.id] ?? { bytesWritten: 0, totalBytes: model.sizeBytes }),
          status: "paused",
          totalBytes: model.sizeBytes,
        },
      },
    }));
  },

  async checkCatalog() {
    if (get().catalogChecking) return;
    set({ catalogChecking: true, catalogErrors: {} });
    const native = lodnarbModuleHostNative();
    const sources = get().catalogSources.filter((s) => s.enabled);
    const nextCache: Record<string, CachedCatalogRecord> = { ...get().catalogCache };
    const nextLastAnswerAt: Record<string, number> = { ...get().catalogLastAnswerAt };
    const nextErrors: Record<string, string> = {};
    for (const source of sources) {
      try {
        const index = await fetchCatalogIndex(source, {
          ...(native?.fetchCatalogText
            ? { nativeFetchText: (u, max, sha) => native.fetchCatalogText!(u, max, sha ?? null) }
            : {}),
        });
        const existing = nextCache[source.id] ?? null;
        const checkedAt = Date.now();
        // Brief 103 #4: Always record the time of the server's answer separately from the list,
        // even when the list is empty or has a lower revision.
        nextLastAnswerAt[source.id] = checkedAt;
        if (shouldReplaceCachedCatalog(existing, index)) {
          nextCache[source.id] = {
            sourceId: source.id,
            sourceUrl: source.url,
            fetchedAt: checkedAt,
            index,
          };
        } else if (existing && index.revision === existing.index.revision) {
          // Brief 096 C5: Keep the cached index on equal revision, but update last-checked date.
          nextCache[source.id] = {
            ...existing,
            fetchedAt: checkedAt,
          };
        }
      } catch (err) {
        // Brief 096 C8 / Brief 103 #4: Map native error codes to our own strings without leaking
        // hostnames. Record last-answer time when the server answered (404, HTTP error, etc.).
        const mapped = mapNativeCatalogError(err);
        nextErrors[source.id] = mapped.message;
        if (isServerAnswerCatalogError(mapped.code)) {
          nextLastAnswerAt[source.id] = Date.now();
        }
      }
    }
    await writeJsonConfig(CATALOG_CACHE_CONFIG_KEY, nextCache);
    await writeJsonConfig(CATALOG_LAST_ANSWER_CONFIG_KEY, nextLastAnswerAt);
    set({
      catalogChecking: false,
      catalogCache: nextCache,
      catalogLastAnswerAt: nextLastAnswerAt,
      catalogErrors: nextErrors,
    });
  },

  async loadExploreDetails(sourceId, entry) {
    const key = `${sourceId}:${entry.id}`;
    if (get().exploreLoading[key]) return;
    set((s) => ({
      exploreLoading: { ...s.exploreLoading, [key]: true },
      exploreErrors: { ...s.exploreErrors, [key]: "" },
    }));
    const native = lodnarbModuleHostNative();
    try {
      const details = await fetchExploreDetails(entry, {
        ...(native?.fetchCatalogText
          ? { nativeFetchText: (u, max, sha) => native.fetchCatalogText!(u, max, sha ?? null) }
          : {}),
      });
      set((s) => ({
        exploreDetails: { ...s.exploreDetails, [key]: details },
        exploreLoading: { ...s.exploreLoading, [key]: false },
      }));
    } catch (err) {
      // Brief 096 C8: Map native error codes to our own strings.
      const msg = mapNativeCatalogError(err).message;
      set((s) => ({
        exploreLoading: { ...s.exploreLoading, [key]: false },
        exploreErrors: { ...s.exploreErrors, [key]: msg },
      }));
    }
  },

  async addCatalogSource(name, url) {
    if (get().catalogSourcesReadFailed) {
      // Brief 096 C9: Never overwrite stored sources after a failed read.
      return { ok: false, error: t("modules.catalog.sourcesReadFailed") };
    }
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    if (!trimmedName) {
      return { ok: false, error: t("modules.catalog.invalidUrl") };
    }
    try {
      validateSourceUrl(trimmedUrl);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : t("modules.catalog.invalidUrl") };
    }
    const existing = get().catalogSources;
    const norm = normalizeCatalogUrl(trimmedUrl);
    if (existing.some((s) => normalizeCatalogUrl(s.url) === norm)) {
      return { ok: true };
    }
    const id = `community-${Date.now()}`;
    const next: CatalogSource[] = [
      ...existing,
      { id, name: trimmedName, url: trimmedUrl, enabled: true, isOfficial: false },
    ];
    await writeJsonConfig(CATALOG_SOURCES_CONFIG_KEY, next);
    set({ catalogSources: next });
    return { ok: true };
  },

  async toggleCatalogSource(sourceId, enabled) {
    if (get().catalogSourcesReadFailed) {
      set({ lastError: t("modules.catalog.sourcesReadFailed") });
      return;
    }
    const next = get().catalogSources.map((s) =>
      s.id === sourceId ? { ...s, enabled } : s,
    );
    await writeJsonConfig(CATALOG_SOURCES_CONFIG_KEY, next);
    set({ catalogSources: next });
  },

  async removeCatalogSource(sourceId) {
    if (get().catalogSourcesReadFailed) {
      set({ lastError: t("modules.catalog.sourcesReadFailed") });
      return;
    }
    if (sourceId === OFFICIAL_SOURCE_ID) return;
    const next = get().catalogSources.filter((s) => s.id !== sourceId);
    const nextCache = { ...get().catalogCache };
    delete nextCache[sourceId];
    await writeJsonConfig(CATALOG_SOURCES_CONFIG_KEY, next);
    await writeJsonConfig(CATALOG_CACHE_CONFIG_KEY, nextCache);
    set({ catalogSources: next, catalogCache: nextCache });
  },

  async restoreDefaultCatalogSources() {
    if (get().catalogSourcesReadFailed) {
      set({ lastError: t("modules.catalog.sourcesReadFailed") });
      return;
    }
    const next = createDefaultCatalogSources();
    await writeJsonConfig(CATALOG_SOURCES_CONFIG_KEY, next);
    set({ catalogSources: next, catalogErrors: {} });
  },

  async setCatalogAllowPrerelease(allow) {
    await writeJsonConfig(CATALOG_PREFS_CONFIG_KEY, { allowPrerelease: allow });
    set({ catalogAllowPrerelease: allow });
  },

  async downloadCatalogPackage(source, entry, release) {
    const native = lodnarbModuleHostNative();
    if (!native?.downloadPackage) {
      set({ lastError: t("modules.hostUnavailable") });
      return false;
    }
    try {
      validateSourceUrl(release.packageUrl);
    } catch (err) {
      set({ lastError: err instanceof Error ? err.message : t("modules.catalog.httpsOnly") });
      return false;
    }
    const key = release.sha256;
    set((s) => ({
      lastError: null,
      packageDownloads: {
        ...s.packageDownloads,
        [key]: { status: "downloading", bytesWritten: 0, totalBytes: release.sizeBytes },
      },
    }));
    const fileName = `${release.sha256}.lodmod`;
    try {
      const dl = await native.downloadPackage(
        key,
        fileName,
        release.packageUrl,
        release.sizeBytes,
        release.sha256,
      );
      set((s) => ({
        pendingCatalogInstall: {
          sourceId: source.id,
          sourceName: source.id === OFFICIAL_SOURCE_ID ? OFFICIAL_SOURCE_NAME : source.name,
          sourceUrl: source.url,
          expectedId: entry.id,
          expectedVersion: release.version,
          expectedSha256: release.sha256,
          expectedSize: release.sizeBytes,
          downloadedFileName: fileName,
        },
        packageDownloads: {
          ...s.packageDownloads,
          [key]: { status: "installed", bytesWritten: dl.bytes, totalBytes: release.sizeBytes },
        },
      }));
      const inspected = await get().inspectPackageUri(toFileUri(dl.path));
      if (!inspected) {
        await native.removeDownloadedPackage?.(fileName)?.catch(() => undefined);
        set({ pendingCatalogInstall: null });
        return false;
      }
      verifyDownloadedPackageMatchesEntry(
        entry,
        release,
        { id: inspected.manifest.id, version: inspected.manifest.version },
        dl.sha256,
        dl.bytes,
      );
      return true;
    } catch (err) {
      // Brief 096 C8: Map native error codes to our own strings.
      const msg = mapNativeCatalogError(err).message;
      const pending = get().pendingInspection;
      if (pending) {
        get().clearPendingInspection();
      } else {
        // Brief 096 C7: Only delete completed archive on verification failure (keep .part for resume).
        await native.removeDownloadedPackage?.(fileName)?.catch(() => undefined);
      }
      set((s) => ({
        lastError: msg,
        pendingCatalogInstall: null,
        packageDownloads: {
          ...s.packageDownloads,
          [key]: {
            ...(s.packageDownloads[key] ?? { bytesWritten: 0, totalBytes: release.sizeBytes }),
            status: "failed",
            error: msg,
          },
        },
      }));
      return false;
    }
  },

  async cancelCatalogPackageDownload(sha256) {
    const native = lodnarbModuleHostNative();
    if (native) await native.cancelModelTransfer(sha256).catch(() => undefined);
    set((s) => ({
      packageDownloads: {
        ...s.packageDownloads,
        [sha256]: {
          ...(s.packageDownloads[sha256] ?? { bytesWritten: 0, totalBytes: 0 }),
          status: "paused",
        },
      },
    }));
  },

  updateImageSettings(patch) {
    const next = parseImageSettings({ ...get().imageSettings, ...patch });
    writeJsonConfig(IMAGES_SETTINGS_CONFIG_KEY, next);
    set({ imageSettings: next });
  },

  resetImageSettings() {
    const next = { ...DEFAULT_IMAGE_SETTINGS };
    writeJsonConfig(IMAGES_SETTINGS_CONFIG_KEY, next);
    set({ imageSettings: next });
  },

  applySettingsFromGallery(item) {
    const next: ImageSettings = {
      prompt: item.prompt,
      size: (item.width === 768 || item.width === 1024 ? item.width : 512),
      steps: item.steps,
      seed: String(item.seed),
    };
    writeJsonConfig(IMAGES_SETTINGS_CONFIG_KEY, next);
    set({ imageSettings: next });
  },

  async createImage() {
    // R9: Synchronous re-entrancy guard before any await so double-tapping Create never starts two jobs.
    if (get().imageRunning) return;
    const state = get();
    const active = selectActiveImageModule(state.registry);
    const native = lodnarbModuleHostNative();
    const root = state.modulesRoot;
    if (!active || !native || !root) return;

    const guard = canStartImage();
    if (!guard.allowed) {
      // S5: Explain why Create was refused instead of failing silently.
      const musicWaitingStop = useMusicAddonStore.getState().stopUnconfirmed;
      set({
        imageStatusText:
          guard.reason === "music_running"
            ? musicWaitingStop
              ? t("music.status.stopUnconfirmed")
              : t("images.status.musicRunning")
            : t("images.status.alreadyRunning"),
      });
      return;
    }
    const musicBusy = () => {
      const { engineState, queue } = useMusicAddonStore.getState();
      return isMusicStateBusy({ status: engineState?.status, queue });
    };
    if (musicBusy()) {
      set({
        imageStatusText: useMusicAddonStore.getState().stopUnconfirmed
          ? t("music.status.stopUnconfirmed")
          : t("images.status.musicRunning"),
      });
      return;
    }

    const validated = validateImageCreateSettings(state.imageSettings);
    if (!validated.ok) {
      set({ imageStatusText: t("images.status.stepsInvalid") });
      return;
    }

    const jobId = `img-${Date.now()}`;
    const claim = acquireNpuOwner("image", jobId);
    if (!claim.ok) return;
    set({ imageRunning: true, imageCancelRequested: false, imageProgress: null, imageStatusText: "", imageWarningText: null });
    // The queue as it is now: the phone may have cooled since the list was read. Giving the claim back starts its song.
    await useMusicAddonStore.getState().refreshQueue();
    if (musicBusy()) {
      set({ imageRunning: false, imageStatusText: t("images.status.musicRunning") });
      releaseNpuOwner("image", jobId);
      return;
    }
    // S3: Reset cancel flag ONCE at Create (never inside runJob).
    // V5: Check worker thread is free BEFORE suspending chat.
    const threadBusy = await native.isWorkerThreadBusy().catch(() => false);
    if (threadBusy) {
      releaseNpuOwner("image", jobId);
      set({ imageRunning: false, imageStatusText: t("images.status.genericFailed") });
      return;
    }
    await native.resetCancel().catch(() => undefined);

    let workerAlive = false;
    let restoreErrKind: string | null = null;
    let finishedToken: ChatSuspendToken | null = null;
    try {
      const settings = state.imageSettings;
      const seed = validated.seed;
      const modelsRoot = (state.modelsRoot ?? `${root.replace(/\/+$/, "")}/../module-models`).replace(/\/+$/, "");
      const galleryRoot = (state.galleryRoot ?? `${root.replace(/\/+$/, "")}/../module-gallery`).replace(/\/+$/, "");
      const fileName = `${jobId}.png`;
      const outputFile = `${galleryRoot}/${fileName}`;
      const imageMeta: ActiveImageMarkerMeta = {
        fileName,
        moduleId: active.id,
        moduleVersion: active.version,
        prompt: validated.prompt,
        width: validated.size,
        height: validated.size,
        steps: validated.steps,
        seed,
      };
      const jobStartedAt = Date.now();
      const modelsMap: Record<string, string> = {};
      const missingModels: string[] = [];
      for (const m of active.modelsNeeded) {
        // V9: Content-addressed path by model SHA-256.
        const verified = await native.isModelVerified(m.sha256, m.fileName, m.sizeBytes, m.sha256).catch(() => false);
        if (!verified) missingModels.push(m.label ?? m.fileName);
        else modelsMap[m.id] = `${modelsRoot}/${m.sha256}/${m.fileName}`;
      }
      const suspender = new RealChatEngineSuspender();

      const mem = await native.getMemoryInfo().catch(() => ({
        totalBytes: 0,
        availableBytes: 0,
        reclaimableBytes: 0,
      }));

      const controller = new ImageJobController({
        // The claim keeps songs out from here on. A song added to the queue meanwhile waits for this picture.
        isMusicRunning: () => isMusicStateBusy({ status: useMusicAddonStore.getState().engineState?.status }),
        suspendChat: (id) => {
          if (suspender.isBusy()) throw new Error(t("images.status.chatBusy"));
          return suspender.suspend({ jobId: id, device: active.usesHtp ? "npu" : "cpu" });
        },
        onChatSuspended: async (req, token) => {
          await saveActiveJobMarker({
            kind: "image",
            jobId: req.jobId,
            startedAt: jobStartedAt,
            stage: "running",
            suspendToken: token,
            imageMeta,
          }).catch(() => undefined);
        },
        onImageFinished: async (req, token, res) => {
          finishedToken = token;
          await saveActiveJobMarker({
            kind: "image",
            jobId: req.jobId,
            startedAt: jobStartedAt,
            stage: "finished",
            suspendToken: token,
            imageMeta: { ...imageMeta, durationMs: res.durationMs },
          }).catch(() => undefined);
        },
        onChatRestored: async (req, info) => {
          restoreErrKind = info.errorKind;
          if (info.errorKind === "no_room") {
            allowMusicRecoveryRetry();
            return;
          }
          if (info.imageFinished) {
            await saveActiveJobMarker({
              kind: "image",
              jobId: req.jobId,
              startedAt: jobStartedAt,
              stage: "finished",
              suspendToken: null,
              imageMeta,
            }).catch(() => undefined);
          } else {
            await clearActiveSongMarker().catch(() => undefined);
          }
        },
        restoreChat: (tok) => suspender.restore(tok),
        readMemory: () => ({
          totalBytes: mem.totalBytes,
          availableBytes: mem.availableBytes,
          reclaimableBytes: mem.reclaimableBytes,
          floorBytes: 1024 * 1024 * 1024,
        }),
        setKeepAlive: (a, st, p, c) => native.setKeepAlive(a, st, p, c),
        probeHtpAvailable: async () => native.probeHtpAvailable(),
        isWorkerAlive: () => workerAlive,
        isCancelRequested: () => get().imageCancelRequested,
        onWarnings: (warnings) => {
          // Shown while the picture is made. The warning's own text has raw figures and stays out of the page.
          const low = warnings.some((w) => w.code === "low_reclaimable_memory");
          if (low && mem.availableBytes > 0) {
            set({ imageWarningText: t("images.status.lowMemoryWarn", { available: formatBytes(mem.availableBytes) }) });
          }
        },
        runModuleJob: async (req, onProgress) => {
          workerAlive = true;
          try {
            const res = await native.runJob({
              moduleId: req.moduleId,
              version: req.moduleVersion,
              entryLibrary: req.entryLibrary,
              loadOrder: [...req.loadOrder],
              ...(req.dspLibraryDir ? { dspLibraryDir: req.dspLibraryDir } : {}),
              modelDir: req.modelDir ?? modelsRoot,
              requestJson: JSON.stringify({
                prompt: req.prompt,
                width: req.width,
                height: req.height,
                steps: req.steps,
                seed: req.seed,
                ...(req.models ? { models: req.models } : {}),
                ...(req.stepDelayMs !== undefined ? { step_delay_ms: req.stepDelayMs } : {}),
              }),
              outputPath: outputFile,
            });
            onProgress({ phase: "done", step: req.steps, totalSteps: req.steps, fraction: 1 });
            return {
              status: res.status === 0 ? "ok" : res.status === 6 ? "cancelled" : "failed",
              durationMs: Math.round(res.durationUs / 1000),
              peakRamBytes: res.peakRamBytes,
              mimeType: res.mimeType,
              metaJson: res.metaJson,
              blob: new Uint8Array(0),
              errorMessage: res.error,
            };
          } finally {
            workerAlive = await native.isWorkerAlive().catch(() => false);
          }
        },
        stopWorker: async () => {
          await native.stopWorker();
          workerAlive = await native.isWorkerAlive().catch(() => false);
        },
      });

      const outcome = await controller.run(
        {
          jobId,
          moduleId: active.id,
          moduleVersion: active.version,
          moduleDir: `${root.replace(/\/+$/, "")}/${active.id}/versions/${active.version}`,
          entryLibrary: active.entryLibrary,
          loadOrder: [...active.loadOrder],
          ...(active.dspLibraryDir ? { dspLibraryDir: active.dspLibraryDir } : {}),
          modelDir: modelsRoot,
          models: modelsMap,
          missingModels,
          usesHtp: active.usesHtp ?? false,
          estimatedBytes: active.minRamBytes ?? 1024 * 1024 * 1024,
          prompt: validated.prompt,
          width: validated.size,
          height: validated.size,
          steps: validated.steps,
          seed,
        },
        (p) => set({ imageProgress: p }),
      );

      const diag = buildImageDiagnosticRecord({
        moduleId: active.id,
        moduleVersion: active.version,
        outcome: outcome.ok ? "ok" : outcome.reason === "cancelled" ? "cancelled" : "failed",
        durationMs: outcome.durationMs,
        peakRamBytes: outcome.peakRamBytes,
        availableRamBytes: mem.availableBytes || null,
        errorCode: outcome.ok ? null : outcome.reason,
        errorMessage: outcome.ok ? null : outcome.message,
        prompt: settings.prompt,
      });
      emitModuleDiag(`images.job_${diag.outcome}`, diag.outcome, { ...diag }, { prompt: settings.prompt });

      if (outcome.ok) {
        const item: ImageGalleryItem = {
          id: jobId,
          uri: toFileUri(outputFile),
          moduleId: active.id,
          moduleVersion: active.version,
          width: validated.size,
          height: validated.size,
          steps: validated.steps,
          seed,
          prompt: validated.prompt,
          createdAt: Date.now(),
          durationMs: outcome.durationMs,
        };
        const nextGallery = upsertGalleryItem(get().gallery, item);
        const warnText = restoreErrKind === "no_room" ? t("images.status.chatNoRoom") : null;
        if (get().galleryReadFailed) {
          // Brief 089 (4): Never overwrite an unreadable stored gallery list.
          set({
            gallery: nextGallery,
            lastImage: item,
            gallerySavePending: true,
            lastError: t("images.gallery.readFailed"),
            imageStatusText: t("images.gallery.readFailed"),
            imageWarningText: warnText,
          });
        } else {
          const saved = await writeGalleryWithRetry(nextGallery);
          if (saved) {
            if (restoreErrKind !== "no_room") {
              await clearActiveSongMarker().catch(() => undefined);
            }
            set({
              gallery: nextGallery,
              lastImage: item,
              gallerySavePending: false,
              lastError: null,
              imageStatusText: `${(outcome.durationMs / 1000).toFixed(1)} s`,
              imageWarningText: warnText,
            });
          } else {
            await saveActiveJobMarker({
              kind: "image",
              jobId,
              startedAt: jobStartedAt,
              stage: "finished",
              suspendToken: restoreErrKind === "no_room" ? finishedToken : null,
              imageMeta: { ...imageMeta, durationMs: outcome.durationMs },
            }).catch(() => undefined);
            set({
              gallery: nextGallery,
              lastImage: item,
              gallerySavePending: true,
              lastError: t("images.gallery.persistFailed"),
              imageStatusText: t("images.gallery.persistFailed"),
              imageWarningText: warnText,
            });
          }
        }
      } else {
        set({
          imageStatusText: outcome.message,
          imageWarningText: restoreErrKind === "no_room" ? t("images.status.chatNoRoom") : null,
        });
      }
    } catch (err) {
      const msg = sanitizeImageMessage(err instanceof Error ? err.message : String(err));
      set({ imageStatusText: msg, imageWarningText: null });
    } finally {
      set({ imageRunning: false, imageProgress: null });
      releaseNpuOwner("image", jobId);
    }
  },

  async saveGalleryItem(item) {
    const native = lodnarbModuleHostNative();
    if (!native) return false;
    try {
      await native.saveImageToGallery(item.uri, `${item.id}.png`);
      return true;
    } catch (err) {
      set({ lastError: sanitizeImageMessage(err instanceof Error ? err.message : String(err)) });
      return false;
    }
  },

  async shareGalleryItem(item) {
    const native = lodnarbModuleHostNative();
    if (!native) return;
    await native.shareImage(item.uri).catch(() => undefined);
  },

  async cancelImage() {
    set({ imageCancelRequested: true });
    const native = lodnarbModuleHostNative();
    if (native) await native.cancelJob(10_000).catch(() => undefined);
  },

  async deleteGalleryItem(id) {
    if (get().galleryReadFailed) {
      // Brief 089 (4): Never overwrite an unreadable stored gallery list.
      set({ lastError: t("images.gallery.readFailed") });
      return;
    }
    const item = get().gallery.find((g) => g.id === id);
    if (item) {
      const native = lodnarbModuleHostNative();
      const name = item.uri.slice(item.uri.lastIndexOf("/") + 1);
      if (native && name) {
        await native.removeGalleryImage(name).catch(() => undefined);
      } else {
        await FileSystem.deleteAsync(item.uri, { idempotent: true }).catch(() => undefined);
      }
    }
    const next = get().gallery.filter((g) => g.id !== id);
    const saved = await writeGalleryWithRetry(next);
    set({
      gallery: next,
      lastImage: next[0] ?? null,
      gallerySavePending: !saved,
      lastError: saved ? null : t("images.gallery.persistFailed"),
    });
  },

  async retrySaveGallery() {
    if (get().galleryReadFailed) {
      set({ lastError: t("images.gallery.readFailed") });
      return false;
    }
    const saved = await writeGalleryWithRetry(get().gallery);
    if (saved) {
      const marker = await loadActiveSongMarker().catch(() => null);
      if (marker?.kind === "image" && marker.stage === "finished" && !marker.suspendToken) {
        await clearActiveSongMarker().catch(() => undefined);
      }
      set({ gallerySavePending: false, lastError: null });
      return true;
    }
    set({ gallerySavePending: true, lastError: t("images.gallery.persistFailed") });
    return false;
  },

  clearFeedback() {
    set({ lastError: null, imageWarningText: null });
  },
}));
