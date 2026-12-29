// The test of how much memory one NPU session can have mapped (its window), and its last result.
//
// The engine measures in a process of its own. A mark is written before, so that a test that took
// the app or the phone down is seen at the next start and never repeats itself. What is measured is
// only shown: models still use the engine's assumed value until the test itself has been proven on
// a phone. The engine's record names the phone and its system. Only the size is taken from it: the
// database can be part of Android's backup, so the record itself is not kept.

import { checkScope } from "../compute/device";
import { bigMoeNative } from "../native/bigmoe";
import { getConfig, setConfig } from "../storage/database";
import engineHashes from "../../plugins/bigmoe-engine-hashes.json";
import { computeOffers } from "./compute";
import { withPhoneToItself } from "./exclusive";

export type WindowOutcome = "measured" | "atLeast" | "memory" | "time" | "driver" | "error" | "interrupted";

export interface WindowResult {
  outcome: WindowOutcome;
  /** Only when it was measured, or as much as was reached before memory ran short. */
  windowBytes?: number;
  at: number;
}

interface Kept extends Omit<WindowResult, "outcome"> {
  outcome: WindowOutcome | "running";
  scope: string;
}

const KEY = "npu_window";
const SKIPPED = "npu_window_skipped";

/** Valid for this phone, Android build and engine. */
async function scopeNow(): Promise<string> {
  const { phone, system } = await checkScope(null);
  return JSON.stringify([phone, system, ...Object.values(engineHashes)]);
}

let running: Promise<WindowResult> | null = null;

async function kept(): Promise<Kept | null> {
  const last = JSON.parse((await getConfig(KEY)) || "null") as Kept | null;
  if (last?.outcome !== "running" || running) return last;
  const ended: Kept = { ...last, outcome: "interrupted" };
  await setConfig(KEY, JSON.stringify(ended));
  return ended;
}

export interface WindowState {
  /** False: this phone or this build has no NPU that could be tested. */
  possible: boolean;
  last: WindowResult | null;
  /** The last result is from another Android build or engine. */
  outdated: boolean;
  /** Neither tested nor declined on this Android build with this engine. */
  offer: boolean;
}

export async function loadWindowState(): Promise<WindowState> {
  const probe = (await bigMoeNative()?.probe().catch(() => null)) ?? null;
  const possible = computeOffers(probe).some((o) => o.compute === "npu_reads" && o.reason === null);
  const [last, scope, skipped] = await Promise.all([kept(), scopeNow(), getConfig(SKIPPED)]);
  const current = last?.scope === scope;
  return {
    possible, outdated: last !== null && !current, offer: possible && !current && skipped !== scope,
    last: last && last.outcome !== "running" ? { outcome: last.outcome, windowBytes: last.windowBytes, at: last.at } : null,
  };
}

export async function skipWindowTest(): Promise<void> {
  await setConfig(SKIPPED, await scopeNow());
}

const OUTCOMES: readonly WindowOutcome[] = ["measured", "memory", "time", "driver"];
const FORM = /^bestagon-npu-window-\d+;window=(\d+);kind=(measured|at_least|assumed);/;

/** Only after the user asked for it. A second call joins the first. */
export function runWindowTest(): Promise<WindowResult> {
  running ??= test().finally(() => { running = null; });
  return running;
}

async function test(): Promise<WindowResult> {
  const native = bigMoeNative();
  if (!native) throw new Error("no NPU engine");
  return withPhoneToItself(async () => {
    const scope = await scopeNow();
    // Without the mark nothing is started.
    await setConfig(KEY, JSON.stringify({ outcome: "running", at: Date.now(), scope } satisfies Kept));
    const { code, record } = await native.measureWindow().catch(() => ({ code: -1, record: null }));
    const form = FORM.exec(record ?? "");
    const measured = code === 0 && form?.[2] === "measured";
    // Memory ran short, but the window is this large or larger.
    const atLeast = code === 1 && form?.[2] === "at_least";
    const outcome = atLeast ? "atLeast" : measured ? "measured" : code === 0 ? "error" : OUTCOMES[code] ?? "error";
    const result: WindowResult = { outcome, ...(measured || atLeast ? { windowBytes: Number(form![1]) } : {}), at: Date.now() };
    await setConfig(KEY, JSON.stringify({ ...result, scope } satisfies Kept));
    return result;
  });
}
