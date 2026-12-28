// A download from Hugging Face that stopped before it was complete.
//
// The row says so by itself, because the app may have been closed since: it still reads
// "downloading", or it failed and `resumeToken` says that a partial file was kept. Whether a
// download is running right now is the screen's `progress`, not this.

import type { InstalledModel } from "./types";

export function isUnfinishedDownload(
  m: Pick<InstalledModel, "backend" | "artifact" | "hfRepo" | "hfFile" | "state" | "resumeToken">,
): boolean {
  if (m.backend !== "llama_cpp" || m.artifact !== "gguf" || !m.hfRepo || !m.hfFile) return false;
  return m.state === "downloading" || m.state === "paused" || (m.state === "error" && m.resumeToken !== null);
}
