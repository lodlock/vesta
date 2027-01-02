// TypeScript wrapper for the optional native `LodnarbModuleHost` bridge (H1/H2/H3, R1-R10).
// When built without `LODNARB_ENABLE_MODULE_HOST=1`, returns null cleanly.

import { NativeEventEmitter, NativeModules, Platform } from "react-native";

export interface NativeModuleProgressEvent {
  jobId: number;
  stageCode: number;
  step: number;
  totalSteps: number;
  fraction: number;
  elapsedUs: number;
  stage: string;
  message: string;
}

export interface NativeModelTransferEvent {
  modelId: string;
  bytesWritten: number;
  totalBytes: number;
}

export interface NativeModuleRunRequest {
  moduleId: string;
  version: string;
  entryLibrary: string;
  loadOrder: string[];
  dspLibraryDir?: string;
  modelDir?: string;
  requestJson: string;
  outputPath: string;
}

export interface NativeModuleRunResult {
  status: number;
  durationUs: number;
  peakRamBytes: number;
  mimeType: string;
  metaJson: string;
  outputPath: string;
  error: string;
}

export interface NativeInstalledLodmod {
  id: string;
  version: string;
  entryLibrary: string;
  loadOrder: string[];
  dspLibraryDir?: string | null;
  layoutFile?: string | null;
  licenseSpdx: string;
  totalBytes: number;
  packageSha256: string;
  manifestJson: string;
}

export interface NativeDiskModuleEntry {
  id: string;
  current?: string | null;
  previous?: string | null;
  versions: {
    version: string;
    manifestJson: string;
    sizeBytes: number;
  }[];
}

export interface NativeGalleryFileEntry {
  fileName: string;
  path: string;
  sizeBytes: number;
  createdAt: number;
  width: number;
  height: number;
}

export interface NativeModuleHostBridge {
  isWorkerAvailable(): Promise<boolean>;
  isWorkerAlive(): Promise<boolean>;
  isWorkerThreadBusy(): Promise<boolean>;
  resetCancel(): Promise<void>;
  getModulesRoot(): Promise<string>;
  getModelsRoot(): Promise<string>;
  getGalleryRoot(): Promise<string>;
  listInstalledOnDisk(): Promise<NativeDiskModuleEntry[]>;
  getMemoryInfo(): Promise<{ totalBytes: number; availableBytes: number; reclaimableBytes: number }>;
  setKeepAlive(active: boolean, status: string, progress: number, canCancel: boolean): Promise<void>;
  isModelVerified(modelId: string, fileName: string, expectedSize: number, expectedSha256: string): Promise<boolean>;
  copyModelFile(modelId: string, fileName: string, sourceUri: string, expectedSize: number, expectedSha256: string): Promise<{ bytes: number; sha256: string; path: string }>;
  downloadModel(modelId: string, fileName: string, url: string, expectedSize: number, expectedSha256: string): Promise<{ bytes: number; sha256: string; path: string }>;
  downloadPackage?(packageKey: string, fileName: string, url: string, expectedSize: number, expectedSha256: string): Promise<{ bytes: number; sha256: string; path: string }>;
  removeDownloadedPackage?(fileName: string): Promise<void>;
  fetchCatalogText?(url: string, maxBytes: number, expectedSha256?: string | null): Promise<string>;
  cancelModelTransfer(modelId: string): Promise<void>;
  installLodmodFromUri(sourceUri: string): Promise<NativeInstalledLodmod>;
  probeHealth(moduleId: string, version: string, entryLibrary: string, loadOrder: string[], dspLibraryDir?: string): Promise<{ ok: boolean; error?: string }>;
  runJob(req: NativeModuleRunRequest): Promise<NativeModuleRunResult>;
  cancelJob(graceMs: number): Promise<void>;
  probeHtpAvailable(): Promise<{ available: boolean; reason?: string }>;
  saveImageToGallery(pngPath: string, displayName: string): Promise<string>;
  shareImage(pngPath: string): Promise<void>;
  stopWorker(): Promise<void>;
  chmodReadOnly(path: string): Promise<void>;
  removeModuleVersion(moduleId: string, version: string): Promise<void>;
  removeModuleAll(moduleId: string): Promise<void>;
  removeStaging(moduleId: string, version: string): Promise<void>;
  promoteStaging(moduleId: string, version: string): Promise<void>;
  hasModuleVersion(moduleId: string, version: string): Promise<boolean>;
  writeModulePointer(moduleId: string, current: string | null, previous: string | null): Promise<void>;
  readModulePointer(moduleId: string): Promise<{ current: string | null; previous: string | null }>;
  removeModel(modelKey: string): Promise<void>;
  removeGalleryImage(fileName: string): Promise<void>;
  listGalleryFiles?(): Promise<NativeGalleryFileEntry[]>;
  cleanupStaleStaging(): Promise<void>;
  addListener?(eventName: string): void;
  removeListeners?(count: number): void;
}

const raw = Platform.OS === "android"
  ? (NativeModules.LodnarbModuleHost as NativeModuleHostBridge | undefined)
  : undefined;

export function lodnarbModuleHostNative(): NativeModuleHostBridge | null {
  return raw ?? null;
}

export function subscribeModuleProgress(
  handler: (ev: NativeModuleProgressEvent) => void,
): () => void {
  if (!raw) return () => undefined;
  const emitter = new NativeEventEmitter(raw as never);
  const sub = emitter.addListener("LodnarbModuleProgress", (ev) => handler(ev as NativeModuleProgressEvent));
  return () => sub.remove();
}

export function subscribeModelTransferProgress(
  handler: (ev: NativeModelTransferEvent) => void,
): () => void {
  if (!raw) return () => undefined;
  const emitter = new NativeEventEmitter(raw as never);
  const sub = emitter.addListener("LodnarbModuleModelProgress", (ev) => handler(ev as NativeModelTransferEvent));
  return () => sub.remove();
}

export function subscribeModuleCancelAction(handler: () => void): () => void {
  if (!raw) return () => undefined;
  const emitter = new NativeEventEmitter(raw as never);
  const sub = emitter.addListener("LodnarbModuleCancelRequested", handler);
  return () => sub.remove();
}
