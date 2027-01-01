// Privacy helpers for the Music add-on.
// Rule: style, lyrics, and ABC belong to the user and must never be logged, reported, or leaked in error text.

import { redactSecrets } from "../diagnostics/secret-redaction";
import type { MusicDraft, MusicJobRequest } from "./types";

export interface MusicContentSummary {
  styleBytes: number;
  lyricsBytes: number;
  abcBytes: number;
  hasAbc: boolean;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      i += 1;
      bytes += 4;
    } else bytes += 3;
  }
  return bytes;
}

/** Counts bytes without keeping or exposing any user text. */
export function summarizeMusicContent(draft: Pick<MusicDraft, "style" | "lyrics"> & { abc?: string | null }): MusicContentSummary {
  const abc = draft.abc ?? "";
  return {
    styleBytes: utf8ByteLength(draft.style),
    lyricsBytes: utf8ByteLength(draft.lyrics),
    abcBytes: utf8ByteLength(abc),
    hasAbc: abc.trim().length > 0,
  };
}

/** Metadata safe to include in logs or diagnostic reports. Contains no style, lyrics, or ABC. */
export function safeMusicJobSummary(request: MusicJobRequest): Record<string, string | number | boolean | null> {
  const content = summarizeMusicContent(request);
  return {
    jobId: request.jobId,
    model: request.model,
    score: request.score,
    adherenceMode: request.adherenceMode,
    seconds: request.seconds,
    seed: request.seed,
    lmSeed: request.lmSeed,
    steps: request.steps,
    guidance: request.guidance,
    format: request.format,
    device: request.device,
    power: request.power,
    npuSessions: request.npuSessions,
    cpuThreads: request.cpuThreads,
    heat: request.heat,
    lengthMode: request.lengthMode,
    endWithScore: request.endWithScore,
    faults: request.faults,
    styleBytes: content.styleBytes,
    lyricsBytes: content.lyricsBytes,
    abcBytes: content.abcBytes,
    hasAbc: content.hasAbc,
  };
}

const UNKNOWN_TOKEN_RE = /^(\[BPE\] WARNING: unknown token )'(.*)'\s*$/;

/**
 * Strips secrets and any user song text (style, lyrics, ABC, or tokenizer quoted tokens)
 * from an engine or runtime message before displaying, persisting, or logging it.
 */
export function sanitizeMusicMessage(
  raw: string,
  draft?: Partial<Pick<MusicDraft, "style" | "lyrics"> & { abc?: string | null }>,
): string {
  let text = redactSecrets(raw);
  const bpeMatch = UNKNOWN_TOKEN_RE.exec(text);
  if (bpeMatch) {
    text = `${bpeMatch[1]}<redacted ${utf8ByteLength(bpeMatch[2])} bytes>`;
  }
  if (draft) {
    const secrets = [draft.style, draft.lyrics, draft.abc]
      .filter((s): s is string => typeof s === "string" && s.trim().length >= 3)
      .sort((a, b) => b.length - a.length);
    for (const piece of secrets) {
      const trimmed = piece.trim();
      if (text.includes(trimmed)) {
        text = text.split(trimmed).join("[redacted]");
      }
      if (piece !== trimmed && text.includes(piece)) {
        text = text.split(piece).join("[redacted]");
      }
    }
  }
  return text;
}

export type MusicLogLevel = "info" | "warn" | "error";

export interface MusicLogEntry {
  level: MusicLogLevel;
  event: string;
  fields: Record<string, string | number | boolean | null>;
}

const FORBIDDEN_LOG_KEYS = new Set(["style", "lyrics", "abc", "prompt", "text", "content"]);

/**
 * Filters a log payload so `style`, `lyrics`, `abc` and raw text keys can never be emitted.
 * String values are passed through {@link sanitizeMusicMessage}.
 */
export function sanitizeMusicLogFields(
  fields: Record<string, unknown>,
  draft?: Partial<Pick<MusicDraft, "style" | "lyrics"> & { abc?: string | null }>,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (FORBIDDEN_LOG_KEYS.has(k.toLowerCase())) continue;
    if (typeof v === "string") {
      out[k] = sanitizeMusicMessage(v, draft);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    }
  }
  return out;
}

export type MusicLogger = (entry: MusicLogEntry) => void;

export const noopMusicLogger: MusicLogger = () => {};

const EVENT_LOG_ALLOWED_KEYS = new Set([
  "jobId",
  "model",
  "score",
  "seconds",
  "seed",
  "steps",
  "guidance",
  "format",
  "device",
  "requested",
  "actual",
  "power",
  "npuSessions",
  "cpuThreads",
  "heat",
  "lengthMode",
  "estimate",
  "limit",
  "endedBy",
  "endWithScore",
  "faults",
  "styleBytes",
  "lyricsBytes",
  "abcBytes",
  "hasAbc",
  "code",
  "stage",
  "deviceUsed",
  "sizeBytes",
  "durationSeconds",
  "faultCount",
  "hadLoadedModel",
  "count",
]);

/**
 * Strict allow-list for writing music events into the persisted diagnostic event log.
 * Drops free-text fields (`detail`, `title`, `style`, `lyrics`, `abc`, `filePath`, `path`, etc.)
 * so marked secrets or file names inside an engine error message can never reach a bug report.
 */
export function eventLogSafeMusicFields(
  fields: Record<string, string | number | boolean | null>,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!EVENT_LOG_ALLOWED_KEYS.has(k)) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    }
  }
  return out;
}
