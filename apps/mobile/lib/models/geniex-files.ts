// Deleting a GenieX model's files in an app without GenieX.
//
// GenieX's own manager deletes them where it exists. Without it, only what the registry row
// recorded can be deleted: the files it lists, and the manager's own four small files beside them.
// Everything else in the folder is left alone and reported. The folder must lie in GenieX's own
// model folder inside this app's storage, and a file another row names is never touched.

import * as FileSystem from "expo-file-system/legacy";
import type { InstalledModel } from "./types";

type Row = Pick<InstalledModel, "id" | "filePath" | "tokenizerPath" | "bundleFiles" | "runtimeModelName">;

/** GenieX's model folder, relative to the app's files folder (`ModelManagerWrapper.init`). */
const ROOT = "geniex/models/";
const MANAGER_FILES = ["geniex.json", ".lock", ".inflight", ".progress"];
/** Expo reads a path as an address, where `%`, `#` and `?` would name a different file. */
const PLAIN_NAME = /^[A-Za-z0-9._ +()@,=~-]+$/;

export interface GenieXFolder {
  /** Relative to the app's files folder, no slash at the end. */
  dir: string;
  /** The model's own files, relative to the app's files folder. */
  files: string[];
}

export type GenieXDeletion =
  | { ok: true; shared: string[]; unknown: string[] }
  | { ok: false; reason: "place" | "failed"; left: string[] };

function plain(path: string): string {
  const bare = path.startsWith("file://") ? path.slice("file://".length) : path;
  // Two names Android gives the same folder.
  return bare.replace(/^\/data\/user\/0\//, "/data/data/");
}

/** `path` relative to the app's files folder, or null when it lies elsewhere or has an unsafe name. */
function inAppFiles(path: string | null, docs: string): string | null {
  if (!path) return null;
  const root = plain(docs);
  const full = plain(path);
  if (!root.endsWith("/") || !full.startsWith(root)) return null;
  const relative = full.slice(root.length);
  const safe = relative.split("/").every((p) => p !== "." && p !== ".." && PLAIN_NAME.test(p));
  return safe ? relative : null;
}

/** Where the row's files are, or null when that cannot be said for certain. */
export function genieXFolder(row: Row, docs: string): GenieXFolder | null {
  const file = inAppFiles(row.filePath, docs);
  if (!row.runtimeModelName || !file?.startsWith(ROOT)) return null;
  const recorded = row.bundleFiles.map((f) => f.path);
  const listed = recorded.find((p) => file.endsWith(`/${p}`));
  const dir = file.slice(0, listed ? -(listed.length + 1) : file.lastIndexOf("/"));
  if (!dir.startsWith(ROOT) || dir.length <= ROOT.length) return null;
  const files = new Set([file]);
  for (const p of recorded) {
    const inside = inAppFiles(`${docs}${dir}/${p}`, docs);
    if (inside) files.add(inside);
  }
  const tokenizer = inAppFiles(row.tokenizerPath, docs);
  if (tokenizer?.startsWith(`${dir}/`)) files.add(tokenizer);
  return { dir, files: [...files] };
}

/** Every file below `dir` and every folder, deepest folder first. */
async function walk(docs: string, dir: string): Promise<{ files: string[]; dirs: string[] }> {
  const files: string[] = [];
  const dirs: string[] = [];
  for (const name of await FileSystem.readDirectoryAsync(`${docs}${dir}`)) {
    const path = `${dir}/${name}`;
    const info = PLAIN_NAME.test(name) ? await FileSystem.getInfoAsync(`${docs}${path}`) : null;
    if (info?.exists && info.isDirectory) {
      const inner = await walk(docs, path);
      files.push(...inner.files);
      dirs.push(...inner.dirs, path);
    } else {
      files.push(path);
    }
  }
  return { files, dirs };
}

export async function deleteGenieXFiles(
  row: Row, others: readonly Row[], docs = FileSystem.documentDirectory ?? "",
): Promise<GenieXDeletion> {
  const folder = genieXFolder(row, docs);
  if (!folder) return { ok: false, reason: "place", left: [] };
  if (!(await FileSystem.getInfoAsync(`${docs}${folder.dir}`)).exists) return { ok: true, shared: [], unknown: [] };

  const used = new Set<string>();
  let folderUsed = false;
  for (const other of others) {
    if (other.id === row.id) continue;
    for (const path of [other.filePath, other.tokenizerPath]) {
      const inside = inAppFiles(path, docs);
      if (inside) used.add(inside);
    }
    const theirs = genieXFolder(other, docs);
    theirs?.files.forEach((f) => used.add(f));
    if (theirs?.dir === folder.dir) folderUsed = true;
  }

  const own = new Set(folder.files);
  const manager = new Set(MANAGER_FILES.map((name) => `${folder.dir}/${name}`));
  const found = await walk(docs, folder.dir);
  const shared: string[] = [];
  const unknown: string[] = [];
  const left: string[] = [];
  for (const file of found.files) {
    if (used.has(file) || (folderUsed && manager.has(file))) { shared.push(file); continue; }
    if (!own.has(file) && !manager.has(file)) { unknown.push(file); continue; }
    try {
      await FileSystem.deleteAsync(`${docs}${file}`, { idempotent: true });
      if ((await FileSystem.getInfoAsync(`${docs}${file}`)).exists) left.push(file);
    } catch {
      left.push(file);
    }
  }
  if (left.length > 0) return { ok: false, reason: "failed", left };
  // Only folders that are empty now. A folder that stays is no loss, so an error here is not one.
  for (const dir of [...found.dirs, folder.dir]) {
    try {
      if ((await FileSystem.readDirectoryAsync(`${docs}${dir}`)).length === 0) {
        await FileSystem.deleteAsync(`${docs}${dir}`, { idempotent: true });
      }
    } catch { /* stays */ }
  }
  return { ok: true, shared, unknown };
}
