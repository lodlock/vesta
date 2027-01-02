/** What the songs page says above the queue. */

import { t } from "../strings";
import type { MusicQueueState } from "./engine";

export function queueStatusText(queue: MusicQueueState, waitingForImage: boolean): string {
  const count = queue.items.length;
  if (count === 0) return t("music.queue.empty");
  if (queue.held) return t("music.queue.held");
  if (waitingForImage) return t("music.queue.waitingImage", { count });
  if (queue.hostWait) return t("music.queue.waitingChat", { count });
  return t(queue.cool ? "music.queue.waitingTurn" : "music.queue.waitingCool", { count });
}
