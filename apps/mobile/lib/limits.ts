// Numbers that LODNARB sets and the user may change (docs/LIMITS.md). Each has a default, a range
// that is known to work, and hard ends only where another value has no meaning.

export interface Limit {
  standard: number;
  min: number;
  max: number;
  /** Up to here nothing speaks against it. Beyond, the screen says what may happen. */
  usual: number;
}

const MANY = 10_000_000;

export const LIMITS = {
  memories: { standard: 8, min: 0, max: MANY, usual: 20 },
  memoryChars: { standard: 900, min: 0, max: MANY, usual: 2500 },
  knowledgeChars: { standard: 4000, min: 0, max: MANY, usual: 12_000 },
  history: { standard: 20, min: 1, max: MANY, usual: 60 },
  documentParts: { standard: 5, min: 1, max: MANY, usual: 10 },
  /** Percent. */
  documentMatch: { standard: 28, min: 0, max: 100, usual: 60 },
  /** 0 is Automatic. */
  npuThreads: { standard: 0, min: 0, max: 64, usual: 4 },
  /**
   * Below 1500 the engine refuses the figure. 2500 is what the phone test ran with (least free memory
   * 1.16 GB); with a cache of 5000 only 0.6 GB stayed free while the model loaded.
   */
  npuCacheMib: { standard: 2500, min: 1500, max: MANY, usual: 2500 },
  /** The most a model may use, 0 is Automatic: what the phone can spare. */
  modelMemoryMib: { standard: 0, min: 0, max: MANY, usual: MANY },
  answerSaveSeconds: { standard: 3, min: 1, max: 3600, usual: 30 },
  memoryCheckSeconds: { standard: 6, min: 1, max: 3600, usual: 30 },
  /** Megabytes above the point where Android itself calls memory low. 0 switches the level off. */
  memoryFirstMb: { standard: 700, min: 0, max: MANY, usual: 1000 },
  memorySecondMb: { standard: 300, min: 0, max: MANY, usual: 700 },
  /** 0: never. */
  backgroundUnloadMinutes: { standard: 10, min: 0, max: MANY, usual: 60 },
  backgroundWaitSeconds: { standard: 10, min: 1, max: 3600, usual: 60 },
  liveFigures: { standard: 20_000, min: 1, max: MANY, usual: 100_000 },
  bugReports: { standard: 50, min: 1, max: MANY, usual: 200 },
} as const satisfies Record<string, Limit>;

export type LimitName = keyof typeof LIMITS;
export const LIMIT_NAMES = Object.keys(LIMITS) as LimitName[];

const KEY = "limits";
let own: Partial<Record<LimitName, number>> = {};
let reading: Promise<void> | null = null;

const database = () => require("./storage/database") as typeof import("./storage/database");

/** A typed whole number, or null when it cannot be used. */
export function parseLimit(name: LimitName, text: string): number | null {
  const digits = text.replace(/[.,\s]/g, "");
  const value = /^\d{1,8}$/.test(digits) ? Number(digits) : NaN;
  return value >= LIMITS[name].min && value <= LIMITS[name].max ? value : null;
}

/** The value in force. Before {@link loadLimits} it is LODNARB's own. */
export const limit = (name: LimitName): number => own[name] ?? LIMITS[name].standard;
export const ownLimit = (name: LimitName): number | undefined => own[name];

async function readLimits(): Promise<void> {
  const raw: unknown = JSON.parse((await database().getConfig(KEY)) || "{}");
  own = {};
  for (const name of LIMIT_NAMES) {
    const value = parseLimit(name, String((raw as Record<string, unknown> | null)?.[name] ?? ""));
    if (value !== null) own[name] = value;
  }
}

/** Reads once. What cannot be read leaves LODNARB's own values, and the next call tries again. */
export function loadLimits(): Promise<void> {
  reading ??= readLimits().catch((err) => {
    reading = null;
    console.warn("[Limits] could not be read:", err);
  });
  return reading;
}

/** Re-reads limits for the Limits screen and rejects when storage cannot be read. */
export function reloadLimits(): Promise<void> {
  const next = readLimits().catch((err) => {
    reading = null;
    throw err;
  });
  reading = next.catch(() => {});
  return next;
}

export async function saveLimit(name: LimitName, value: number | undefined): Promise<void> {
  await loadLimits();
  const { [name]: _before, ...rest } = own;
  const next = value === undefined ? rest : { ...rest, [name]: value };
  await database().setConfig(KEY, JSON.stringify(next));
  own = next;
}
