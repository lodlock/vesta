// Core types, defaults, and validation for the official Music add-on.
// Limits and wire names follow YuE2's PackContract.kt, EngineOptions.kt, and SongRequest.kt.

export const MUSIC_MODEL_SOURCE = {
  name: "Serveurperso/YuE2-GGUF (Hugging Face)",
  repo: "Serveurperso/YuE2-GGUF",
  revision: "e630f2b8f6aedf8254c3186438633c1b5eeaf80a",
  baseUrl: "https://huggingface.co",
} as const;

export type MusicModelRole = "backbone" | "vae";
export type MusicModelNeed = "one_of" | "always";

export type MusicBackboneId = "yue2-3b-q5_k_m" | "yue2-3b-q6_k" | "yue2-3b-q8_0";
export type MusicModelId = MusicBackboneId | "yue2-vae-f32";

export interface MusicModelAsset {
  readonly id: MusicModelId;
  readonly fileName: string;
  readonly role: MusicModelRole;
  readonly needed: MusicModelNeed;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly url: string;
}

export const MUSIC_MODELS: readonly MusicModelAsset[] = [
  {
    id: "yue2-3b-q5_k_m",
    fileName: "YuE2-3B-Q5_K_M.gguf",
    role: "backbone",
    needed: "one_of",
    sizeBytes: 2_622_936_832,
    sha256: "cd3efd250b734a229172800f08f33a893ad1f66b521666e176cdae4a0729b281",
    url: `${MUSIC_MODEL_SOURCE.baseUrl}/${MUSIC_MODEL_SOURCE.repo}/resolve/${MUSIC_MODEL_SOURCE.revision}/YuE2-3B-Q5_K_M.gguf`,
  },
  {
    id: "yue2-3b-q6_k",
    fileName: "YuE2-3B-Q6_K.gguf",
    role: "backbone",
    needed: "one_of",
    sizeBytes: 2_943_331_072,
    sha256: "42068d5e57713df11b9f6a5a3751072d9bbefe231d1d088f9c100e026ffa4ef9",
    url: `${MUSIC_MODEL_SOURCE.baseUrl}/${MUSIC_MODEL_SOURCE.repo}/resolve/${MUSIC_MODEL_SOURCE.revision}/YuE2-3B-Q6_K.gguf`,
  },
  {
    id: "yue2-3b-q8_0",
    fileName: "YuE2-3B-Q8_0.gguf",
    role: "backbone",
    needed: "one_of",
    sizeBytes: 3_810_232_064,
    sha256: "41121ce97786d7795a325bcf123ca196956c03bb252c9e75384cfc1f2fc19e6b",
    url: `${MUSIC_MODEL_SOURCE.baseUrl}/${MUSIC_MODEL_SOURCE.repo}/resolve/${MUSIC_MODEL_SOURCE.revision}/YuE2-3B-Q8_0.gguf`,
  },
  {
    id: "yue2-vae-f32",
    fileName: "YuE2-Vae-F32.gguf",
    role: "vae",
    needed: "always",
    sizeBytes: 530_497_344,
    sha256: "93e49dfb1970e89ad64cacb17cf13b5d05f6bb30ef7ed3adae3050bcb728638a",
    url: `${MUSIC_MODEL_SOURCE.baseUrl}/${MUSIC_MODEL_SOURCE.repo}/resolve/${MUSIC_MODEL_SOURCE.revision}/YuE2-Vae-F32.gguf`,
  },
] as const;

export const MUSIC_BACKBONE_IDS: readonly MusicBackboneId[] = [
  "yue2-3b-q5_k_m",
  "yue2-3b-q6_k",
  "yue2-3b-q8_0",
];

export const MUSIC_VAE_ID: MusicModelId = "yue2-vae-f32";

export function musicModelById(id: string): MusicModelAsset | undefined {
  return MUSIC_MODELS.find((m) => m.id === id);
}

export function matchMusicModelByHash(sizeBytes: number, sha256: string): MusicModelAsset | undefined {
  const norm = sha256.trim().toLowerCase().replace(/^sha256:/, "");
  return MUSIC_MODELS.find((m) => m.sizeBytes === sizeBytes && m.sha256.toLowerCase() === norm);
}

export const MUSIC_SCORES = ["full", "melody", "off"] as const;
export type MusicScoreMode = (typeof MUSIC_SCORES)[number];

export const MUSIC_FORMATS = ["mp3", "wav16", "wav24", "wav32", "flac16", "flac24"] as const;
export type MusicOutputFormat = (typeof MUSIC_FORMATS)[number];

export const MUSIC_DEVICES = ["npu", "auto", "cpu"] as const;
export type MusicComputeDevice = (typeof MUSIC_DEVICES)[number];

export const MUSIC_POWER_MODES = ["sustained_high_performance", "burst", "balanced"] as const;
export type MusicNpuPowerMode = (typeof MUSIC_POWER_MODES)[number];

export const MUSIC_NPU_SESSIONS = ["auto", "1", "2"] as const;
export type MusicNpuSessions = (typeof MUSIC_NPU_SESSIONS)[number];

export const MUSIC_HEAT_MODES = ["ease", "cool", "full"] as const;
export type MusicHeatMode = (typeof MUSIC_HEAT_MODES)[number];

export const MUSIC_FAULT_MODES = ["ask", "auto"] as const;
export type MusicFaultMode = (typeof MUSIC_FAULT_MODES)[number];

export const MUSIC_LIMITS = {
  seconds: { min: 1, max: 600 },
  seed: { min: 0, max: Number.MAX_SAFE_INTEGER },
  steps: { min: 1, max: 200 },
  guidance: { min: 0, max: 20 },
  cpuThreads: { min: 0, max: 32 },
  titleMaxLength: 120,
} as const;

export interface MusicSettings {
  model: MusicBackboneId;
  score: MusicScoreMode;
  seconds: number;
  /** Fixed seed (0..2^53-1), or null to pick a new random seed for every song. */
  seed: number | null;
  steps: number;
  guidance: number | null;
  format: MusicOutputFormat;
  device: MusicComputeDevice;
  power: MusicNpuPowerMode;
  npuSessions: MusicNpuSessions;
  cpuThreads: number;
  heat: MusicHeatMode;
  endWithScore: boolean;
  faults: MusicFaultMode;
  /** Keep style, lyrics, and ABC on-device only (excluded from backup/logs/reports). */
  keepSongTexts: boolean;
}

/** Picks a uniformly distributed integer seed in [0, 2^53 - 1]. Never leaves 0 as a fixed default. */
export function generateRandomMusicSeed(rng?: () => number): number {
  if (!rng) {
    const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (arr: Uint32Array) => Uint32Array } }).crypto;
    if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
      const buf = new Uint32Array(2);
      cryptoObj.getRandomValues(buf);
      const hi = buf[0] & 0x1fffff; // 21 bits
      const lo = buf[1]; // 32 bits
      return hi * 0x100000000 + lo;
    }
  }
  const source = rng ?? Math.random;
  const n = Math.floor(source() * (Number.MAX_SAFE_INTEGER + 1));
  if (!Number.isSafeInteger(n) || n < 0) return 1;
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

/** Defaults match PackContract.kt ("npu" fails when NPU is unavailable; never silently uses CPU). */
export const DEFAULT_MUSIC_SETTINGS: Readonly<MusicSettings> = {
  model: "yue2-3b-q5_k_m",
  score: "full",
  seconds: 60,
  seed: null,
  steps: 32,
  guidance: null,
  format: "mp3",
  device: "npu",
  power: "sustained_high_performance",
  npuSessions: "auto",
  cpuThreads: 8,
  heat: "ease",
  endWithScore: true,
  faults: "ask",
  keepSongTexts: true,
};

export interface MusicDraft {
  style: string;
  lyrics: string;
  abc: string;
}

export const EMPTY_MUSIC_DRAFT: Readonly<MusicDraft> = {
  style: "",
  lyrics: "",
  abc: "",
};

export interface MusicAddonConfig {
  enabled: boolean;
  settings: MusicSettings;
}

export const DEFAULT_MUSIC_ADDON_CONFIG: Readonly<MusicAddonConfig> = {
  enabled: false,
  settings: DEFAULT_MUSIC_SETTINGS,
};

export interface MusicJobRequest extends Omit<MusicSettings, "seed" | "keepSongTexts"> {
  jobId: string;
  /** Concrete integer seed in [0, 2^53 - 1], chosen randomly when settings.seed is null. */
  seed: number;
  style: string;
  lyrics: string;
  abc: string | null;
}

export type MusicFieldErrorKey =
  | "model"
  | "style"
  | "lyrics"
  | "abc"
  | "score"
  | "seconds"
  | "seed"
  | "steps"
  | "guidance"
  | "format"
  | "device"
  | "power"
  | "npuSessions"
  | "cpuThreads"
  | "heat"
  | "faults";

export type MusicFieldErrorCode =
  | "required"
  | "invalid_choice"
  | "invalid_number"
  | "invalid_integer"
  | "out_of_range"
  | "abc_not_allowed_when_score_off";

export interface MusicValidationError {
  field: MusicFieldErrorKey;
  code: MusicFieldErrorCode;
}

function isOneOf<T extends string>(value: unknown, list: readonly T[]): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function parseFiniteNumber(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function validateMusicInput(
  settings: Omit<MusicSettings, "keepSongTexts">,
  draft: MusicDraft,
): MusicValidationError[] {
  const errors: MusicValidationError[] = [];

  if (!isOneOf(settings.model, MUSIC_BACKBONE_IDS)) {
    errors.push({ field: "model", code: "invalid_choice" });
  }
  if (!draft.style || draft.style.trim().length === 0) {
    errors.push({ field: "style", code: "required" });
  }
  if (!draft.lyrics || draft.lyrics.trim().length === 0) {
    errors.push({ field: "lyrics", code: "required" });
  }
  if (!isOneOf(settings.score, MUSIC_SCORES)) {
    errors.push({ field: "score", code: "invalid_choice" });
  } else if (settings.score === "off" && draft.abc.trim().length > 0) {
    errors.push({ field: "abc", code: "abc_not_allowed_when_score_off" });
  }

  if (typeof settings.seconds !== "number" || !Number.isFinite(settings.seconds)) {
    errors.push({ field: "seconds", code: "invalid_number" });
  } else if (settings.seconds < MUSIC_LIMITS.seconds.min || settings.seconds > MUSIC_LIMITS.seconds.max) {
    errors.push({ field: "seconds", code: "out_of_range" });
  }

  if (settings.seed !== null) {
    if (typeof settings.seed !== "number" || !Number.isInteger(settings.seed)) {
      errors.push({ field: "seed", code: "invalid_integer" });
    } else if (settings.seed < MUSIC_LIMITS.seed.min || settings.seed > MUSIC_LIMITS.seed.max) {
      errors.push({ field: "seed", code: "out_of_range" });
    }
  }

  if (typeof settings.steps !== "number" || !Number.isInteger(settings.steps)) {
    errors.push({ field: "steps", code: "invalid_integer" });
  } else if (settings.steps < MUSIC_LIMITS.steps.min || settings.steps > MUSIC_LIMITS.steps.max) {
    errors.push({ field: "steps", code: "out_of_range" });
  }

  if (settings.guidance !== null) {
    if (typeof settings.guidance !== "number" || !Number.isFinite(settings.guidance)) {
      errors.push({ field: "guidance", code: "invalid_number" });
    } else if (settings.guidance < MUSIC_LIMITS.guidance.min || settings.guidance > MUSIC_LIMITS.guidance.max) {
      errors.push({ field: "guidance", code: "out_of_range" });
    }
  }

  if (!isOneOf(settings.format, MUSIC_FORMATS)) {
    errors.push({ field: "format", code: "invalid_choice" });
  }
  if (!isOneOf(settings.device, MUSIC_DEVICES)) {
    errors.push({ field: "device", code: "invalid_choice" });
  }
  if (!isOneOf(settings.power, MUSIC_POWER_MODES)) {
    errors.push({ field: "power", code: "invalid_choice" });
  }
  if (!isOneOf(settings.npuSessions, MUSIC_NPU_SESSIONS)) {
    errors.push({ field: "npuSessions", code: "invalid_choice" });
  }
  if (typeof settings.cpuThreads !== "number" || !Number.isInteger(settings.cpuThreads)) {
    errors.push({ field: "cpuThreads", code: "invalid_integer" });
  } else if (settings.cpuThreads < MUSIC_LIMITS.cpuThreads.min || settings.cpuThreads > MUSIC_LIMITS.cpuThreads.max) {
    errors.push({ field: "cpuThreads", code: "out_of_range" });
  }
  if (!isOneOf(settings.heat, MUSIC_HEAT_MODES)) {
    errors.push({ field: "heat", code: "invalid_choice" });
  }
  if (!isOneOf(settings.faults, MUSIC_FAULT_MODES)) {
    errors.push({ field: "faults", code: "invalid_choice" });
  }

  return errors;
}

/**
 * Parses a saved settings object defensively. Unknown or out-of-range fields fall back
 * to their defaults so an unreadable config never breaks the app or silently drops to CPU.
 */
export function parseMusicSettings(raw: unknown): MusicSettings {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const sec = parseFiniteNumber(src.seconds);
  const seed = src.seed === null || src.seed === undefined || src.seed === ""
    ? null
    : parseFiniteNumber(src.seed);
  const steps = parseFiniteNumber(src.steps);
  const guidance = src.guidance === null || src.guidance === undefined || src.guidance === ""
    ? null
    : parseFiniteNumber(src.guidance);
  const cpuThreads = parseFiniteNumber(src.cpuThreads);

  return {
    model: isOneOf(src.model, MUSIC_BACKBONE_IDS) ? src.model : DEFAULT_MUSIC_SETTINGS.model,
    score: isOneOf(src.score, MUSIC_SCORES) ? src.score : DEFAULT_MUSIC_SETTINGS.score,
    seconds:
      sec !== null && sec >= MUSIC_LIMITS.seconds.min && sec <= MUSIC_LIMITS.seconds.max
        ? sec
        : DEFAULT_MUSIC_SETTINGS.seconds,
    seed:
      seed !== null && Number.isInteger(seed) && seed >= MUSIC_LIMITS.seed.min && seed <= MUSIC_LIMITS.seed.max
        ? seed
        : null,
    steps:
      steps !== null && Number.isInteger(steps) && steps >= MUSIC_LIMITS.steps.min && steps <= MUSIC_LIMITS.steps.max
        ? steps
        : DEFAULT_MUSIC_SETTINGS.steps,
    guidance:
      guidance !== null && guidance >= MUSIC_LIMITS.guidance.min && guidance <= MUSIC_LIMITS.guidance.max
        ? guidance
        : null,
    format: isOneOf(src.format, MUSIC_FORMATS) ? src.format : DEFAULT_MUSIC_SETTINGS.format,
    device: isOneOf(src.device, MUSIC_DEVICES) ? src.device : DEFAULT_MUSIC_SETTINGS.device,
    power: isOneOf(src.power, MUSIC_POWER_MODES) ? src.power : DEFAULT_MUSIC_SETTINGS.power,
    npuSessions: isOneOf(src.npuSessions, MUSIC_NPU_SESSIONS) ? src.npuSessions : DEFAULT_MUSIC_SETTINGS.npuSessions,
    cpuThreads:
      cpuThreads !== null &&
      Number.isInteger(cpuThreads) &&
      cpuThreads >= MUSIC_LIMITS.cpuThreads.min &&
      cpuThreads <= MUSIC_LIMITS.cpuThreads.max
        ? cpuThreads
        : DEFAULT_MUSIC_SETTINGS.cpuThreads,
    heat: isOneOf(src.heat, MUSIC_HEAT_MODES) ? src.heat : DEFAULT_MUSIC_SETTINGS.heat,
    endWithScore: typeof src.endWithScore === "boolean" ? src.endWithScore : DEFAULT_MUSIC_SETTINGS.endWithScore,
    faults: isOneOf(src.faults, MUSIC_FAULT_MODES) ? src.faults : DEFAULT_MUSIC_SETTINGS.faults,
    keepSongTexts: typeof src.keepSongTexts === "boolean" ? src.keepSongTexts : DEFAULT_MUSIC_SETTINGS.keepSongTexts,
  };
}

export function parseMusicAddonConfig(text: string | null): MusicAddonConfig {
  try {
    const parsed: unknown = JSON.parse(text || "{}");
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_MUSIC_ADDON_CONFIG, settings: { ...DEFAULT_MUSIC_SETTINGS } };
    const obj = parsed as Record<string, unknown>;
    return {
      enabled: typeof obj.enabled === "boolean" ? obj.enabled : false,
      settings: parseMusicSettings(obj.settings),
    };
  } catch {
    return { ...DEFAULT_MUSIC_ADDON_CONFIG, settings: { ...DEFAULT_MUSIC_SETTINGS } };
  }
}

export function buildMusicJobRequest(
  jobId: string,
  settings: MusicSettings,
  draft: MusicDraft,
  seedOverride?: number,
): MusicJobRequest {
  const abcTrimmed = draft.abc.trim();
  const { seed, keepSongTexts: _keepSongTexts, ...rest } = settings;
  const resolvedSeed =
    typeof seedOverride === "number" && Number.isSafeInteger(seedOverride) && seedOverride >= 0
      ? seedOverride
      : seed !== null
        ? seed
        : generateRandomMusicSeed();
  return {
    jobId,
    ...rest,
    seed: resolvedSeed,
    style: draft.style,
    lyrics: draft.lyrics,
    abc: settings.score === "off" || abcTrimmed.length === 0 ? null : draft.abc,
  };
}

export type MusicEngineStage =
  | "start"
  | "load_lm"
  | "plan"
  | "semantic"
  | "load_nar"
  | "nar"
  | "load_vae"
  | "vae"
  | "done"
  | "failed";

export interface MusicProgress {
  stage: MusicEngineStage;
  done: number | null;
  total: number | null;
  fraction: number | null;
}

export interface MusicFault {
  kind: "outro" | "rest" | "section" | "unsung" | "interlude" | "other";
  seconds: number;
}

export interface MusicSongTexts {
  style: string;
  lyrics: string;
  abc: string;
}

export interface MusicSongRecord {
  id: string;
  title: string;
  filePath: string;
  format: MusicOutputFormat;
  durationSeconds: number;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
  deviceUsed: "npu" | "cpu" | null;
  modelId: MusicBackboneId;
  seed: number;
  steps: number;
  score: MusicScoreMode;
  guidance: number | null;
  faultCount: number;
  /** Structural metadata only; raw style, lyrics, and ABC are never logged or reported. */
  styleBytes: number;
  lyricsBytes: number;
  abcBytes: number;
}
