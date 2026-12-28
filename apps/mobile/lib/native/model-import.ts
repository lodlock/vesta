// Imports a model file through Android's file picker, natively: the bytes go once from where they
// are (the phone, a USB stick) into LODNARB's model folder, are hashed on the way and read back.

import * as FileSystem from "expo-file-system/legacy";
import { DeviceEventEmitter, NativeModules, Platform } from "react-native";
import { MODELS_DIR } from "../models/download-manager";

export type ImportPhase = "copy" | "check";
export interface ImportedFile {
  sizeBytes: number;
  sha256: string;
  /** The original lies on the phone and Android lets LODNARB delete it. */
  originalDeletable: boolean;
}
export type ImportFailure = "CANCELLED" | "NO_SPACE" | "NOT_GGUF" | "IMPORT_ERROR";

interface Native {
  importFile(uri: string, targetPath: string): Promise<ImportedFile>;
  cancelImport(): void;
  deleteOriginal(uri: string, keptPath: string): Promise<void>;
}
const native = (): Native | null =>
  Platform.OS === "android" ? (NativeModules.LodnarbModelImport ?? null) : null;

const UNFINISHED = ".importing";
export const unfinishedImportPath = (finalPath: string) => finalPath + UNFINISHED;

export async function importModelFile(
  uri: string, targetPath: string, onProgress: (phase: ImportPhase, done: number, total: number) => void,
): Promise<ImportedFile> {
  const module = native();
  if (!module) throw new Error("This build cannot import files.");
  const events = DeviceEventEmitter.addListener("lodnarbModelImport",
    (e: { phase: ImportPhase; done: number; total: number }) => onProgress(e.phase, e.done, e.total));
  try {
    return await module.importFile(uri, targetPath);
  } finally {
    events.remove();
  }
}

export function cancelModelImport(): void {
  native()?.cancelImport();
}

export async function deleteImportedOriginal(uri: string, keptPath: string): Promise<void> {
  await native()?.deleteOriginal(uri, keptPath);
}

/** Removes what an import left when the app was killed in the middle of it. Not while one runs. */
export async function removeUnfinishedImports(): Promise<void> {
  try {
    for (const name of await FileSystem.readDirectoryAsync(MODELS_DIR)) {
      if (name.endsWith(UNFINISHED)) await FileSystem.deleteAsync(MODELS_DIR + name, { idempotent: true });
    }
  } catch {
    // No folder yet, or not readable: the next start tries again.
  }
}
