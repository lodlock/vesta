// Why earlier runs of the app ended, by Android's own record. Counts and one time only, no content.
// Android 10 and older keep no such record, and Android may drop old entries.

import { appExits, type AppExit } from "../native/bug-reports";
import { getConfig, setConfig } from "../storage/database";

const KEY = "app_ends";
/** From this importance on the app was only kept in case it is needed again; ending it is normal. */
const ONLY_CACHED = 400;
/** The last write of an answer can be recorded a moment after Android's own time. */
const SLACK_MS = 5_000;

export interface AppEnds {
  /** Counted from here on. */
  since: number;
  seen: number;
  counts: Record<string, number>;
  last: { at: number; reason: string } | null;
}

let read: Promise<AppExit[] | null> | null = null;
/** Once per run: Android writes the entry of a run only after it is over. */
const exits = (): Promise<AppExit[] | null> => (read ??= appExits(50).catch(() => null));

/** Whether the first end after this moment was one for memory. */
export async function lowMemoryEndAfter(at: number): Promise<boolean> {
  const after = ((await exits()) ?? []).filter((e) => e.at >= at - SLACK_MS).sort((a, b) => a.at - b.at);
  return after[0]?.reason === "low_memory";
}

export async function appEnds(): Promise<AppEnds | null> {
  try {
    const saved = JSON.parse((await getConfig(KEY)) || "null") as AppEnds | null;
    return saved && typeof saved.seen === "number" && saved.counts ? saved : null;
  } catch {
    return null;
  }
}

/** Counts the ends since the last start. Returns the newest one for memory that the user may have noticed. */
export async function countAppEnds(now = Date.now()): Promise<{ at: number } | null> {
  const list = await exits();
  if (!list) return null;
  const before = await appEnds();
  // Without an earlier look there is nothing to compare with: old entries are not news.
  const fresh = before ? list.filter((e) => e.at > before.seen && e.at <= now).sort((a, b) => b.at - a.at) : [];
  const counts = { ...before?.counts };
  for (const e of fresh) counts[e.reason] = (counts[e.reason] ?? 0) + 1;
  const last = fresh[0] ? { at: fresh[0].at, reason: fresh[0].reason } : (before?.last ?? null);
  await setConfig(KEY, JSON.stringify({ since: before?.since ?? now, seen: now, counts, last } satisfies AppEnds));
  const noticed = fresh.find((e) => e.reason === "low_memory" && e.importance < ONLY_CACHED);
  return noticed ? { at: noticed.at } : null;
}

export function appEndsLines(ends: AppEnds | null): [string, string][] {
  if (!ends) return [["Ends of the app", "not recorded"]];
  const rows = Object.entries(ends.counts).sort((a, b) => b[1] - a[1]);
  return [
    ["Counted since", new Date(ends.since).toISOString()],
    ["Closed for low memory", String(ends.counts.low_memory ?? 0)],
    ["All ends", rows.length ? rows.map(([reason, n]) => `${reason} ${n}`).join(", ") : "none"],
    ["Last end", ends.last ? `${ends.last.reason}, ${new Date(ends.last.at).toISOString()}` : "none"],
  ];
}
