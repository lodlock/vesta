// What was read from a model file, kept for this very file: walking past its vocabulary can take a
// second or two on a phone.

import * as FileSystem from "expo-file-system/legacy";

const reading = new Map<string, Promise<unknown>>();

/** `read` runs once per file. What it returns is kept, also null; what it throws is not. */
export async function keptOfFile<T>(kind: string, path: string, read: () => Promise<T>): Promise<T> {
  const info = await FileSystem.getInfoAsync(path);
  if (!info.exists || info.isDirectory) throw new Error("the file is not there");
  const key = `${kind}:${path.slice(path.lastIndexOf("/") + 1)}:${info.size ?? 0}:${info.modificationTime ?? 0}`;
  let work = reading.get(key) as Promise<T> | undefined;
  if (!work) {
    work = once(key, read).finally(() => reading.delete(key));
    reading.set(key, work);
  }
  return work;
}

async function once<T>(key: string, read: () => Promise<T>): Promise<T> {
  const { getConfig, setConfig } = require("../storage/database") as typeof import("../storage/database");
  const kept = await getConfig(key).catch(() => null);
  if (kept) return JSON.parse(kept) as T;
  const value = await read();
  // Not kept: read again next time, which only costs time.
  await setConfig(key, JSON.stringify(value)).catch(() => undefined);
  return value;
}
