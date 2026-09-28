// The file port, on a device: expo-file-system plus the native SHA-256.
//
// Thin by design. Every method is one call plus the translation between
// expo-file-system's URI world and the plain paths the rest of the lifecycle
// uses, and there is no policy here at all - no retry, no fallback, no "if the
// move fails, copy instead" that would quietly turn an atomic promotion into a
// non-atomic one without telling anybody.
//
// PATHS IN, URIS OUT
//
// `lib/router-lifecycle/paths.ts` produces plain paths because it is pure string
// arithmetic and has to be testable with no filesystem. expo-file-system
// addresses files by URI. The conversion happens HERE and nowhere else, which is
// the same arrangement `lib/models/geniex-gguf-import.ts` already documents.
//
// THE DIGEST CAN BE ABSENT, AND ABSENT IS NOT A PASS
//
// `sha256File` returns null on a build that cannot hash - iOS, Expo Go, an older
// native build. That null is passed straight through, and the lifecycle turns it
// into `digest-unavailable`, which REFUSES the install. A device that cannot
// establish anything about the bytes does not get to load them.

import * as FileSystem from "expo-file-system/legacy";
import { sha256File } from "../native/file-hash";
import type { RouterArtifactStore } from "./ports";

/** A plain path as a `file://` URI. Idempotent, so a URI in is a URI out. */
function uri(path: string): string {
  return path.startsWith("file://") ? path : `file://${path}`;
}

export const deviceRouterArtifactStore: RouterArtifactStore = {
  async sizeOf(path: string): Promise<number | null> {
    const info = await FileSystem.getInfoAsync(uri(path));
    if (!info.exists) return null;
    return info.size ?? null;
  },

  async ensureDir(path: string): Promise<void> {
    await FileSystem.makeDirectoryAsync(uri(path), { intermediates: true });
  },

  async copy(from: string, to: string): Promise<void> {
    // Overwrite by construction: a stale `.part` from an interrupted install must
    // not make the next attempt fail, and it carries no information worth keeping
    // because it was never verified.
    await FileSystem.deleteAsync(uri(to), { idempotent: true });
    await FileSystem.copyAsync({ from: uri(from), to: uri(to) });
  },

  async move(from: string, to: string): Promise<void> {
    await FileSystem.deleteAsync(uri(to), { idempotent: true });
    await FileSystem.moveAsync({ from: uri(from), to: uri(to) });
  },

  async remove(path: string): Promise<void> {
    await FileSystem.deleteAsync(uri(path), { idempotent: true });
  },

  async readText(path: string): Promise<string> {
    return FileSystem.readAsStringAsync(uri(path));
  },

  async writeText(path: string, text: string): Promise<void> {
    await FileSystem.writeAsStringAsync(uri(path), text);
  },

  async sha256(path: string): Promise<string | null> {
    // Strips the scheme: the native hasher takes a filesystem path, not a URI.
    return sha256File(path.replace(/^file:\/\//, ""));
  },
};

/**
 * The app-internal files root the layout hangs off.
 *
 * `documentDirectory`, not `cacheDirectory` and not external storage. A router
 * model is not a cache - Android may delete a cache directory under pressure, and
 * a device that lost its router model to housekeeping would have no offline
 * routing at all. External storage is world-writable, which is the spike path
 * §6 explicitly moves away from.
 */
export function deviceFilesRoot(): string {
  return (FileSystem.documentDirectory ?? "").replace(/^file:\/\//, "").replace(/\/+$/, "");
}
