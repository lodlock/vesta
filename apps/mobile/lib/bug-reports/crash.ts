// Crashes. While the app goes down only a short note is written; the report is made from it at
// the next start. The error's words are not kept, see capture.ts.
//
// What this cannot see: Android 10 and older keep no record of how an app ended, so a native
// crash there leaves nothing. The record holds a reason and no native stack trace. Android may
// drop old entries. And a kill for memory in the background is normal, so only one that hit the
// app on screen is reported.

import { appExits, type AppExit } from "../native/bug-reports";
import { t } from "../strings";
import { addCaptured, collectFacts, collectLog, framesOf, mayCapture, phoneAt, runningVersion, withheld } from "./capture";
import { clearMeta, getMeta, getSettings, setMeta } from "./store";
import type { Fact, Incident } from "./types";

interface CrashNote {
  at: number;
  name: string;
  message: string | null;
  stack: string | null;
}

interface Start {
  at: number;
  version: string | null;
  commit: string | null;
}

const MAX_NOTE = 8_000;
/** Android's own entry for a JavaScript crash follows within moments. */
const SAME_CRASH_MS = 60_000;
const ON_SCREEN = 100;

interface ErrorUtilsLike {
  getGlobalHandler(): ((error: unknown, fatal?: boolean) => void) | undefined;
  setGlobalHandler(handler: (error: unknown, fatal?: boolean) => void): void;
}

let installed = false;

/** Once per JavaScript runtime. The handler that was there always runs, whatever happens here. */
export function installCrashRecorder(
  utils: ErrorUtilsLike | undefined = (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils,
): void {
  if (installed || !utils) return;
  installed = true;
  const before = utils.getGlobalHandler();
  utils.setGlobalHandler((error, fatal) => {
    if (fatal) {
      try {
        const e = error instanceof Error ? error : new Error(String(error));
        setMeta("crash", {
          at: Date.now(),
          name: e.name,
          message: withheld(e.message),
          stack: framesOf(e.stack, e.message)?.slice(0, MAX_NOTE) ?? null,
        } satisfies CrashNote);
      } catch {
        // No second fault out of the first.
      }
    }
    before?.(error, fatal);
  });
}

const isFault = (e: AppExit) =>
  ["crash", "native_crash", "not_responding", "too_many_resources", "start_failed"].includes(e.reason) ||
  (["low_memory", "signal"].includes(e.reason) && e.importance <= ON_SCREEN);

/** The version that ran when it happened, not the one reading about it now. */
function versionThen(at: number, start: Start | null): Fact[] {
  const known = start !== null && start.at <= at;
  return (["version", "commit"] as const).map((id) => {
    const base = { id: `app.${id}`, label: t(`bug.fact.${id}`), section: "app" as const, when: "incident" as const };
    const value = known ? start[id] : null;
    return value ? { ...base, value } : { ...base, missing: "notCollected" as const };
  });
}

function exitFacts(exit: AppExit | undefined): Fact[] {
  if (!exit) return [];
  const rows = {
    exitReason: exit.reason, exitStatus: exit.status, exitImportance: exit.importance,
    exitMemoryMb: exit.memoryMb === null ? null : Math.round(exit.memoryMb), exitDescription: exit.description,
  };
  return Object.entries(rows).map(([id, value]) => {
    const base = { id: `app.${id}`, label: t(`bug.fact.${id as keyof typeof rows}`), section: "app" as const, when: "incident" as const };
    return value === null || value === "" ? { ...base, missing: "unavailable" as const } : { ...base, value };
  });
}

/**
 * Looks at how the last run ended, once per start. Returns the new reports, newest first. Never
 * throws: a start must not fail because of this.
 */
export async function checkLastRun(now = Date.now()): Promise<string[]> {
  try {
    const last = getMeta<Start>("start");
    const seen = getMeta<number>("exitsSeen");
    const note = getMeta<CrashNote>("crash");
    // First of all, so that a fault below cannot come again at every start.
    setMeta("start", { at: now, ...runningVersion() } satisfies Start);
    setMeta("exitsSeen", now);
    clearMeta("crash");
    if (!(await mayCapture())) return [];

    const exits = ((await appExits(20).catch(() => null)) ?? [])
      // Without an earlier start there is nothing to compare with: old entries are not news.
      .filter((e) => seen !== null && e.at > seen && e.at <= now)
      .sort((a, b) => b.at - a.at);
    const own = note && exits.find((e) => e.reason === "crash" && Math.abs(e.at - note.at) < SAME_CRASH_MS);
    const faults: Pick<Incident, "kind" | "at" | "code" | "message" | "stack" | "facts">[] = [
      ...(note ? [{
        kind: "jsCrash" as const, at: note.at, code: note.name, message: note.message, stack: note.stack,
        facts: exitFacts(own ?? undefined),
      }] : []),
      ...exits.filter((e) => isFault(e) && e !== own).slice(0, 5).map((e) => ({
        kind: "appExit" as const, at: e.at, code: e.reason, message: null, stack: null, facts: exitFacts(e),
      })),
    ];
    if (faults.length === 0) return [];

    const facts = await collectFacts("report");
    const ids: string[] = [];
    for (const fault of faults) {
      const id = addCaptured({
        ...fault,
        facts: [...versionThen(fault.at, last), ...fault.facts, ...phoneAt(fault.at), ...facts],
        ...(await collectLog(fault.at)),
        conversationId: null,
        messageId: null,
      });
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

/** Whether the user wants to be asked after a crash. */
export function offersAfterCrash(): boolean {
  try {
    return getSettings().offerAfterCrash;
  } catch {
    return false;
  }
}

/** Tests only. */
export function __forgetRecorderForTests(): void {
  installed = false;
}
