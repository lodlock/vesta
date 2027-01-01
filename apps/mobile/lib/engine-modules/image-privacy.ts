// H8: Privacy helpers for image modules.
// Prompts and image bytes/paths are private and must never enter logs or diagnostics.
// Diagnostics carry only module id, version, timings, memory, and sanitized errors.

import { redactSecrets } from "../diagnostics/secret-redaction";

export interface ImageSecretContext {
  prompt?: string;
  negativePrompt?: string;
}

const FORBIDDEN_IMAGE_KEYS = new Set([
  "prompt",
  "negativeprompt",
  "negative_prompt",
  "text",
  "content",
  "image",
  "imagebytes",
  "image_bytes",
  "imagebase64",
  "image_base64",
  "blob",
  "pixels",
  "rgb",
  "png",
  "path",
  "outputpath",
  "output_path",
]);

/** Strips secrets and any user prompt text from an error/status message. */
export function sanitizeImageMessage(raw: string, ctx?: ImageSecretContext): string {
  let out = redactSecrets(raw);
  if (ctx) {
    const secrets = [ctx.prompt, ctx.negativePrompt]
      .filter((s): s is string => typeof s === "string" && s.trim().length >= 3)
      .sort((a, b) => b.length - a.length);
    for (const s of secrets) {
      const trimmed = s.trim();
      if (out.includes(trimmed)) out = out.split(trimmed).join("[redacted]");
      if (s !== trimmed && out.includes(s)) out = out.split(s).join("[redacted]");
    }
  }
  return out;
}

/** Filters log fields so prompts, image bytes, base64 payloads, and raw paths are never emitted. */
export function sanitizeImageLogFields(
  fields: Record<string, unknown>,
  ctx?: ImageSecretContext,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (FORBIDDEN_IMAGE_KEYS.has(k.toLowerCase())) continue;
    if (typeof v === "string") {
      out[k] = sanitizeImageMessage(v, ctx);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    }
  }
  return out;
}

export interface ImageDiagnosticInput {
  moduleId: string;
  moduleVersion: string;
  outcome: "ok" | "cancelled" | "failed";
  durationMs: number;
  peakRamBytes: number;
  availableRamBytes?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  prompt?: string;
  negativePrompt?: string;
}

export interface ImageDiagnosticRecord {
  readonly moduleId: string;
  readonly moduleVersion: string;
  readonly outcome: "ok" | "cancelled" | "failed";
  readonly durationMs: number;
  readonly peakRamBytes: number;
  readonly availableRamBytes: number | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export function buildImageDiagnosticRecord(input: ImageDiagnosticInput): ImageDiagnosticRecord {
  const ctx: ImageSecretContext = {
    prompt: input.prompt,
    negativePrompt: input.negativePrompt,
  };
  return {
    moduleId: input.moduleId,
    moduleVersion: input.moduleVersion,
    outcome: input.outcome,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    peakRamBytes: Math.max(0, Math.round(input.peakRamBytes)),
    availableRamBytes:
      typeof input.availableRamBytes === "number" ? Math.max(0, Math.round(input.availableRamBytes)) : null,
    errorCode: input.errorCode ?? null,
    errorMessage: input.errorMessage ? sanitizeImageMessage(input.errorMessage, ctx) : null,
  };
}
