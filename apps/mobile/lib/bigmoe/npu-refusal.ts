// What the engine says about the NPU's memory (`GET /api/npu-memory`), and its refusals in words.
//
// The engine checks every request for NPU memory itself, whatever LODNARB asked for, and may first
// wait up to a minute while Android closes background apps (Bestagon's README, "Memory limit").

import { t } from "../strings";
import { gigabytes } from "./memory";

/** The engine's names, and LODNARB's sentences. */
const REASONS = {
  phone_too_small: "bigmoe.refused.phoneTooSmall",
  not_freed_in_time: "bigmoe.refused.notFreed",
  critical_level: "bigmoe.refused.critical",
  set_limit: "bigmoe.refused.ownLimit",
  driver_refused: "bigmoe.refused.driver",
  memory_unknown: "bigmoe.refused.unknown",
  buffer_too_large: "bigmoe.refused.buffer",
} as const;
export type RefusalReason = keyof typeof REASONS;

/** Bytes, in total for the NPU, `used` included. */
export interface NpuLimits {
  used: number;
  /** Fits without waiting for Android. */
  now: number;
  /** The most this phone, or the user's own limit, ever allows. */
  most: number;
  /** What one NPU session can have mapped at a time. More works, and may be much slower. */
  window: number;
  /** Only when a number of bytes was asked about. */
  fits: "now" | "after_closing_apps" | "no" | null;
  refused: RefusalReason | null;
}

export interface NpuRefusal {
  reason: RefusalReason;
  limits: NpuLimits;
}

const bytes = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Null for an engine without the question, or without an NPU. */
export function readNpuLimits(answer: Record<string, unknown>): NpuLimits | null {
  const { used, now, most, window, fits } = answer;
  if (answer.available !== true || !bytes(used) || !bytes(now) || !bytes(most) || !bytes(window)) return null;
  const last = (answer.last_refusal as { reason?: unknown } | undefined)?.reason;
  return {
    used, now, most, window,
    fits: fits === "now" || fits === "after_closing_apps" || fits === "no" ? fits : null,
    refused: typeof last === "string" && last in REASONS ? (last as RefusalReason) : null,
  };
}

/** Memory was short at that moment. With other apps closed, the same load may work. */
export const passing = (reason: RefusalReason): boolean => reason === "not_freed_in_time" || reason === "critical_level";

export function refusalText({ reason, limits }: NpuRefusal): string {
  return t(REASONS[reason], { most: gigabytes(limits.most), now: gigabytes(limits.now) });
}
