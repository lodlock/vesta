import { getInfoAsync } from "expo-file-system/legacy";
import { getDeviceInfo } from "../native/system-actions";

/** What Android can give now, in bytes. Null: not readable. */
export async function freeMemory(): Promise<number | null> {
  const info = await getDeviceInfo();
  return info ? info.availMemMb * 1024 * 1024 : null;
}

/** All files together, or null when one is missing. */
export async function fileBytes(files: readonly string[]): Promise<number | null> {
  let total = 0;
  for (const file of files) {
    const info = await getInfoAsync(file);
    if (!info.exists) return null;
    total += info.size;
  }
  return total;
}
