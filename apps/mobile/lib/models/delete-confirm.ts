// What the "Delete model" question says: the size it frees, or that the file stays and for whom.

import { t } from "../strings";
import { formatBytes } from "./format";
import { isUnfinishedDownload } from "./unfinished-download";
import type { InstalledModel } from "./types";

export function deleteConfirmText(model: InstalledModel, installed: readonly InstalledModel[]): string {
  const name = model.displayName;
  if (isUnfinishedDownload(model)) return t("models.delete.unfinished", { model: name });
  const size = model.sizeBytes > 0 ? formatBytes(model.sizeBytes) : t("models.delete.sizeUnknown");
  const sharer = model.filePath
    ? installed.find((m) => m.id !== model.id && m.filePath === model.filePath) : undefined;
  return sharer
    ? t("models.delete.shared", { model: name, size, other: sharer.displayName })
    : t("models.delete.frees", { model: name, size });
}
