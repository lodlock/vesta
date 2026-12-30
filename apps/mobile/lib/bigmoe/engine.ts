// The BigMoE engine's life: process, model, cancel. Everything that is this engine's own and not
// OpenAI's format. Chat itself goes through lib/openai-chat.
//
// The rule about the NPU: the engine reads the prompt on the CPU when the NPU cannot be opened,
// and says so in its log only. LODNARB must not pass that on in silence, so a start that asked for
// the NPU is checked against that log and refused when the NPU is not in use.

import {
  ChatClientError,
  requestJson,
  readEvents,
  streamChat,
  streamText,
  type ChatCompletion,
  type ChatEndpoint,
  type ChatRequest,
  type HttpFetch,
  type StreamOptions,
  type TextRequest,
} from "../openai-chat/client";
import type { BigMoeExit, BigMoeNative, BigMoeStatus } from "../native/bigmoe";
import { redactSecrets } from "../diagnostics/secret-redaction";
import { placesLayers, type BigMoeCompute } from "./compute";
import { fastFailure, fittedCacheMib, type EngineTuning, type FastFailure } from "./tuning";
import { gigabytes } from "./memory";
import { readNpuLimits, refusalText, type NpuLimits, type NpuRefusal } from "./npu-refusal";
import { t } from "../strings";

export type BigMoeErrorCode =
  | "not-in-build"
  | "start-failed"
  | "port-in-use"
  | "model-refused"
  | "load-failed"
  | "npu-unavailable"
  /** The engine did not get the memory it wanted for the NPU. */
  | "npu-memory"
  | "cancelled"
  | "engine-ended"
  | "context-full"
  | "request-failed";

export class BigMoeError extends Error {
  constructor(
    readonly code: BigMoeErrorCode,
    message: string,
    /** Set when the careful options may work where the fast ones failed. */
    readonly fastFailure: FastFailure | null = null,
    readonly refusal: NpuRefusal | null = null,
  ) {
    super(redactSecrets(message));
    this.name = "BigMoeError";
  }
}

/** What the engine's log says about the NPU after a load that asked for it. */
export type NpuEvidence =
  /** It computed a test prompt there and on the CPU, and both agreed. */
  | { state: "confirmed"; line: string }
  | { state: "refused"; line: string }
  /** Neither. Every prompt's own figures decide then. */
  | { state: "unconfirmed"; line: string | null };

const NPU_REFUSED = /prefill stays on the CPU|is not kept as the prefill device|did not open|is not available here/i;

export function npuEvidence(lines: readonly string[]): NpuEvidence {
  const refused = lines.find((l) => NPU_REFUSED.test(l));
  if (refused) return { state: "refused", line: refused };
  const confirmed = lines.find((l) => /prefill-device \S+ confirmation:/i.test(l));
  if (confirmed) return { state: "confirmed", line: confirmed };
  return { state: "unconfirmed", line: lines.find((l) => /not confirmed/i.test(l)) ?? null };
}

/** Where the weights really are, in MiB, as the engine's log lists its buffers. */
export interface Placement {
  npuMib: number;
  cpuMib: number;
}

/**
 * Read from the buffers and never from "offloaded N/N layers", which the engine also prints when
 * every layer stayed on the CPU. Null when the log lists no buffer.
 */
export function placementIn(lines: readonly string[]): Placement | null {
  const out: Placement = { npuMib: 0, cpuMib: 0 };
  let found = false;
  for (const line of lines) {
    const m = /(\S+) model buffer size\s*=\s*([\d.]+) MiB/.exec(line);
    if (!m) continue;
    found = true;
    out[/^HTP/i.test(m[1]) ? "npuMib" : "cpuMib"] += Number(m[2]);
  }
  return found ? out : null;
}

/** Why the engine is gone, in words. */
export function describeExit(exit: BigMoeExit | null, log: readonly string[] = []): string {
  // The engine ends itself then: the NPU may still be writing to memory it was given.
  const silent = log.map((l) => /no answer from the NPU for (\d+) s/i.exec(l)).find((m) => m);
  if (silent) return t("bigmoe.exit.npuSilent", { seconds: silent[1] });
  if (!exit) return t("bigmoe.exit.unknown");
  if (exit.shortage) return t("bigmoe.exit.shortage", { free: Math.round(exit.shortage.availableMb), floor: Math.round(exit.shortage.floorMb) });
  if (exit.signal === 9) return t("bigmoe.exit.killed");
  if (exit.signal === 4) return t("bigmoe.exit.cpu");
  if (exit.signal !== null) return t("bigmoe.exit.signal", { signal: exit.signal });
  return t("bigmoe.exit.code", { code: exit.code });
}

export interface LoadedEngine {
  port: number;
  startMs: number;
  loadMs: number;
  contextSize: number;
  architecture: string | null;
  npu: NpuEvidence | null;
  placement: Placement | null;
  /** The cache after the engine made it fit, or null when it left it as asked. */
  fittedCacheMib: number | null;
}

export interface EnginePhase {
  phase: "idle" | "starting" | "loading" | "ready" | "reading" | "writing" | "stopping";
  /** Seconds this load has taken so far. The engine names no percentage. */
  loadSeconds?: number;
  /** The engine waits until Android has closed other apps. */
  makingRoom?: boolean;
  /** Plain explanation of the current step (comparison, retry, fallback). */
  detail?: string;
  /** While reading: how much of the prompt is done. */
  promptTokens?: { done: number; total: number };
}

/** The engine's own figures for one answer. */
export interface EngineRunFigures {
  promptTokens?: number;
  /** Tokens of the prompt that were read now and not taken from memory. */
  readTokens?: number;
  cachedTokens?: number;
  /** How many of them the NPU read. */
  npuTokens?: number;
  readMs?: number;
  readPerSecond?: number;
  firstTokenMs?: number;
  writtenTokens?: number;
  writtenPerSecond?: number;
  /** Server-reported `usage.total_tokens` of the completed answer. */
  totalTokens?: number;
}

export interface SuspendCapabilities {
  busy: boolean;
  loaded: boolean;
  canFileCheckpoint: boolean;
  cachedTokens: number;
  stateDirty: boolean;
}

export interface SuspendRequestParams {
  name: string;
  modelSha256: string;
  dspLibSha256: string;
  llamaCommit: string;
  expectTokens: number;
  maxCtxCheckpoints?: number;
}

export interface SuspendResponse {
  ok: boolean;
  busy: boolean;
  otherChat: boolean;
  cancelled: boolean;
  nTokens: number;
  error: string | null;
}

export interface ResumeRequestParams {
  name: string;
  modelSha256: string;
  dspLibSha256: string;
  llamaCommit: string;
  maxCtxCheckpoints?: number;
  /** Default false: server deletes the restored file once read. */
  keep?: boolean;
}

export interface ResumeResponse {
  ok: boolean;
  busy: boolean;
  cancelled: boolean;
  nTokens: number;
  fileRemoved: boolean;
  canFallbackPrefill: boolean;
  sessionCleared: boolean;
  error: string | null;
}

/** Null: the engine does not measure it here. */
export interface TokenFigures {
  wallMs: number;
  cpuMs: number;
  readMib: number;
  memoryMib: number | null;
  cacheMib: number | null;
  cacheHitPct: number | null;
  cpuTempC: number | null;
}

type AnswerOptions = Pick<StreamOptions, "onDelta" | "signal">;
export interface EngineAnswer {
  completion: ChatCompletion;
  figures: EngineRunFigures;
}

type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

const POLL_MS = 400;

/** The engine says this once and is then silent until it has the memory or gives up. */
const makingRoom = (log: readonly string[]) => log.slice(-2).some((line) => /waiting for Android to make room/.test(line));

const refused = (refusal: NpuRefusal, words = refusalText(refusal)) => new BigMoeError("npu-memory", words, null, refusal);

export interface EnginePorts {
  native: BigMoeNative;
  fetch: HttpFetch;
  now?: () => number;
  onPhase?: (phase: EnginePhase) => void;
}

const START_ERRORS: Record<string, BigMoeErrorCode> = {
  BIGMOE_PORT_IN_USE: "port-in-use",
  BIGMOE_MODEL_REFUSED: "model-refused",
};

export class BigMoeEngine {
  private access: { root: string; headers: Record<string, string> } | null = null;
  private readonly now: () => number;

  constructor(private readonly ports: EnginePorts) {
    this.now = ports.now ?? Date.now;
  }

  private phase(phase: EnginePhase): void {
    this.ports.onPhase?.(phase);
  }

  private async api(method: "GET" | "POST", path: string, body?: unknown): Promise<Json> {
    if (!this.access) throw new BigMoeError("engine-ended", t("bigmoe.error.notRunning"));
    const { body: answer } = await requestJson(this.ports.fetch, `${this.access.root}${path}`, {
      method,
      headers: this.access.headers,
      body,
    });
    return object(answer);
  }

  /** The process is gone, or this is the error that came with a living one. */
  private async explain(err: unknown, code: BigMoeErrorCode): Promise<BigMoeError> {
    if (err instanceof BigMoeError) return err;
    const status = await this.settledStatus(err);
    if (status && !status.running) return new BigMoeError("engine-ended", describeExit(status.exit, [...status.npuLog, ...status.log]));
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof ChatClientError && err.code === "context_full") {
      return new BigMoeError("context-full", t("bigmoe.error.contextFull"));
    }
    return new BigMoeError(code, t("bigmoe.error.request", { reason: message }));
  }

  /** A broken connection arrives a moment before the process counts as ended. */
  private async settledStatus(err: unknown): Promise<BigMoeStatus | null> {
    const broke = err instanceof ChatClientError && (err.kind === "network" || err.kind === "truncated");
    for (let i = 0; ; i++) {
      const status = await this.ports.native.status().catch(() => null);
      if (!status || !status.running || !broke || i >= 4) return status;
      await this.ports.native.delay(100);
    }
  }

  /**
   * Starts a new engine and loads one model. On any failure the process is stopped again, so a
   * failed load leaves nothing behind.
   */
  async load(options: {
    modelPaths: string[];
    contextSize: number;
    compute: BigMoeCompute;
    tuning: EngineTuning;
    npuWaitSeconds: number;
    /** What the NPU will hold, by the model file. Null: not known, or nothing worth asking about. */
    npuBytes: number | null;
    /** The user's own limit for the model, 0 for none. */
    limitMib: number;
    /** Take only what is free, so that Android closes no other app for it. */
    keepApps: boolean;
    /** Saved chat filename to preserve in `--state-dir` on startup. Null/omitted deletes all saved chats. */
    stateKeep?: string | null;
    /** Optional start time of a multi-attempt load so `loadSeconds` never resets between starts. */
    beganAt?: number;
    /** Optional plain explanation of why this start is happening (comparison, retry, fallback). */
    detail?: string;
  }): Promise<LoadedEngine> {
    const { native } = this.ports;
    const { npuBytes, keepApps, beganAt, detail, ...start } = options;
    const usesNpu = options.compute !== "cpu_only";
    const clockStart = beganAt ?? this.now();
    this.phase(beganAt !== undefined
      ? { phase: "loading", loadSeconds: Math.max(0, Math.round((this.now() - clockStart) / 1000)), ...(detail ? { detail } : {}) }
      : { phase: "starting", ...(detail ? { detail } : {}) });
    let started: { port: number; key: string; startMs: number };
    try {
      started = await native.start(start);
    } catch (err) {
      this.phase({ phase: "idle" });
      if ((err as { code?: unknown })?.code === "BIGMOE_LOW_MEMORY") {
        const status = await native.status().catch(() => null);
        throw new BigMoeError("engine-ended", describeExit(status?.exit ?? null), "memory");
      }
      const code = START_ERRORS[String((err as { code?: unknown })?.code)] ?? "start-failed";
      const reason = err instanceof Error ? err.message : String(err);
      throw new BigMoeError(code, t("bigmoe.error.start", { reason }));
    }
    this.access = {
      root: `http://127.0.0.1:${started.port}`,
      headers: { Authorization: `Bearer ${started.key}` },
    };
    const began = this.now();
    try {
      const before = npuBytes === null ? null : await this.npuLimits(npuBytes);
      if (before?.fits === "no") {
        // The engine names its reason only for a request, and this one was not made.
        const own = options.limitMib > 0 && before.most >= options.limitMib * 1024 * 1024;
        throw refused({ reason: own ? "set_limit" : "phone_too_small", limits: before });
      }
      if (before?.fits === "after_closing_apps" && keepApps) {
        throw refused({ reason: "not_freed_in_time", limits: before }, t("bigmoe.refused.keepApps", { now: gigabytes(before.now) }));
      }
      const model = await this.openModel(options.modelPaths[0], clockStart, detail);
      const lines = (await native.status()).npuLog;
      const placement = placementIn(lines);
      const npu = options.compute === "npu_reads" ? npuEvidence(lines) : null;
      if (npu?.state === "refused") throw new BigMoeError("npu-unavailable", t("bigmoe.error.npu", { reason: npu.line }));
      if (placesLayers(options.compute) && !placement?.npuMib) {
        throw new BigMoeError("npu-unavailable", t("bigmoe.error.npu", { reason: t("bigmoe.error.notPlaced") }));
      }
      await native.markLoaded();
      this.phase({ phase: "ready" });
      return {
        port: started.port,
        startMs: started.startMs,
        loadMs: this.now() - began,
        // What the engine built, which may be less than what was asked for.
        contextSize: num(model.n_ctx) ?? options.contextSize,
        architecture: text(model.arch),
        npu,
        placement,
        fittedCacheMib: fittedCacheMib(lines),
      };
    } catch (err) {
      let error = await this.explain(err, "load-failed");
      const limits = usesNpu && !error.refusal && error.code !== "engine-ended" ? await this.npuLimits() : null;
      if (limits?.refused) error = refused({ reason: limits.refused, limits });
      const status = await native.status().catch(() => null);
      const reason = error.refusal ? null : fastFailure({
        signal: status?.exit?.requested === false ? status.exit.signal : null,
        message: error.message, log: status?.log ?? [],
      });
      if (error.code === "load-failed" && usesNpu) {
        // A failed test prompt on the NPU ends the load. Say that it was the NPU.
        const npu = npuEvidence((await native.status().catch(() => null))?.npuLog ?? []);
        const named = NPU_REFUSED.test(error.message) ? error.message : null;
        if (npu.state === "refused" || named) {
          error = new BigMoeError("npu-unavailable", t("bigmoe.error.npu", { reason: named ?? npu.line ?? "" }));
        }
      }
      await this.stop().catch(() => undefined);
      throw reason ? new BigMoeError(error.code, error.message, reason) : error;
    }
  }

  private async openModel(path: string, began: number, detail?: string): Promise<Json> {
    const { native } = this.ports;
    let asked = false;
    for (;;) {
      const status = await native.status();
      if (!status.running) throw new BigMoeError("engine-ended", describeExit(status.exit, [...status.npuLog, ...status.log]));
      this.phase({
        phase: "loading",
        loadSeconds: Math.max(0, Math.round((this.now() - began) / 1000)),
        ...(makingRoom(status.log) ? { makingRoom: true } : {}),
        ...(detail ? { detail } : {}),
      });
      try {
        if (!asked) {
          await this.api("POST", "/api/session/load", { model: path });
          asked = true;
        }
        const info = await this.api("GET", "/api/info");
        if (info.state === "ready") return object(info.model);
        const last = object(info.last_load);
        // "ended_engine" is about an earlier engine that died while loading, not about this load.
        const over = info.state === "empty" && last.outcome && last.outcome !== "ended_engine";
        if (info.state === "error" || over) {
          throw new BigMoeError("load-failed", text(info.error) ?? text(last.message) ?? t("bigmoe.error.loadUnknown"));
        }
      } catch (err) {
        // 503 while the engine is still preparing itself: ask again. Anything else is final.
        if (!(err instanceof ChatClientError && err.status === 503)) throw err;
      }
      await native.delay(POLL_MS);
    }
  }

  /** Null when the engine does not say. With `ask`, also whether that many bytes more would fit. */
  async npuLimits(ask?: number): Promise<NpuLimits | null> {
    const path = `/api/npu-memory${ask === undefined ? "" : `?bytes=${Math.ceil(ask)}`}`;
    for (let i = 0; ; i++) {
      try {
        return readNpuLimits(await this.api("GET", path));
      } catch (err) {
        // 503 while the engine is still preparing itself.
        if (!(err instanceof ChatClientError && err.status === 503) || i >= 50) return null;
        await this.ports.native.delay(100);
      }
    }
  }

  private endpoint(): ChatEndpoint {
    if (!this.access) throw new BigMoeError("engine-ended", t("bigmoe.error.notRunning"));
    return { baseUrl: `${this.access.root}/v1`, headers: this.access.headers };
  }

  /** The prompt in tokens, counted by the model's own template and tokenizer. Null if not told. */
  async countTokens(request: Pick<ChatRequest, "model" | "messages">): Promise<number | null> {
    try {
      return num((await this.api("POST", "/v1/chat/completions/input_tokens", request)).input_tokens) ?? null;
    } catch {
      return null;
    }
  }

  /** The next word of a text as written, without a chat around it, for the comparison with the CPU. */
  async nextWord(prompt: string, options?: { keepPhase?: boolean }): Promise<string> {
    if (!options?.keepPhase) this.phase({ phase: "loading" });
    try {
      const answer = await this.api("POST", "/v1/completions", { prompt, max_tokens: 1, temperature: 0, top_k: 1, repeat_penalty: 1 });
      return text(object((answer.choices as unknown[] | undefined)?.[0]).text) ?? "";
    } catch (err) {
      throw await this.explain(err, "request-failed");
    } finally {
      if (!options?.keepPhase) this.phase({ phase: "ready" });
    }
  }

  /** The text the model would read for this chat, by its own template. Null if not told. */
  async renderPrompt(request: Pick<ChatRequest, "model" | "messages">): Promise<string | null> {
    try {
      return text((await this.api("POST", "/apply-template", request)).prompt);
    } catch {
      return null;
    }
  }

  /** One answer, streamed, with the engine's own figures. */
  chat(request: ChatRequest, options: AnswerOptions): Promise<EngineAnswer> {
    return this.answer((o) => streamChat(this.ports.fetch, this.endpoint(), { ...request, return_progress: true }, o), options);
  }

  /** Goes on with a text exactly where it ends. What the engine has read of it is not read again. */
  continueText(request: TextRequest, options: AnswerOptions): Promise<EngineAnswer> {
    return this.answer((o) => streamText(this.ports.fetch, this.endpoint(), request, o), options);
  }

  private async answer(
    stream: (options: StreamOptions) => Promise<ChatCompletion>, options: AnswerOptions,
  ): Promise<EngineAnswer> {
    const figures: EngineRunFigures = {};
    const { native } = this.ports;
    // The processor would otherwise sleep with the screen off, in the middle of a sentence.
    await native.setBusy(true).catch(() => undefined);
    this.phase({ phase: "reading" });
    let writing = false;
    try {
      const completion = await stream({
        signal: options.signal,
        replaces: (chunk) => object(chunk.bmoe).reset === true,
        onChunk: (chunk) => {
          const progress = object(chunk.prompt_progress);
          const total = num(progress.total);
          if (total !== undefined && !writing) {
            this.phase({ phase: "reading", promptTokens: { done: num(progress.processed) ?? 0, total } });
          }
          readFigures(chunk, figures);
        },
        onDelta: (delta) => {
          if (!writing) {
            writing = true;
            this.phase({ phase: "writing" });
          }
          options.onDelta?.(delta);
        },
      });
      figures.promptTokens = completion.usage.promptTokens ?? figures.promptTokens;
      figures.cachedTokens = completion.usage.cachedPromptTokens ?? figures.cachedTokens;
      figures.writtenTokens = completion.usage.completionTokens ?? figures.writtenTokens;
      figures.totalTokens = completion.usage.totalTokens
        ?? (figures.promptTokens !== undefined && figures.writtenTokens !== undefined
          ? figures.promptTokens + figures.writtenTokens
          : figures.totalTokens);
      return { completion, figures };
    } catch (err) {
      if (err instanceof ChatClientError && err.kind === "aborted") throw err;
      throw await this.explain(err, "request-failed");
    } finally {
      await native.setBusy(false).catch(() => undefined);
      const status = await native.status().catch(() => null);
      this.phase({ phase: status?.running ? "ready" : "idle" });
    }
  }

  /** The engine's own figures for every token, as long as it runs or until `signal`. */
  async watch(onToken: (token: TokenFigures) => void, signal: AbortSignal): Promise<void> {
    if (!this.access) return;
    await readEvents(this.ports.fetch, `${this.access.root}/api/events`, this.access.headers, (e) => {
      // Other events have no `wall_ms`. The engine says -1 for what it does not measure.
      if (num(e.wall_ms) === undefined) return;
      const measured = (v: unknown) => { const n = num(v); return n === undefined || n < 0 ? null : n; };
      onToken({
        wallMs: num(e.wall_ms)!, cpuMs: num(e.cpu_ms) ?? 0, readMib: num(e.read_mib) ?? 0,
        memoryMib: measured(e.rss_mib), cacheMib: measured(e.cache_budget_mib),
        cacheHitPct: measured(e.cache_hit_pct), cpuTempC: measured(e.cpu_temp_c),
      });
    }, signal);
  }

  /** Reads whether the running server can suspend to a file. Handles `{ busy: true }` during a turn. */
  async suspendCapabilities(): Promise<SuspendCapabilities> {
    if (!this.access) throw new BigMoeError("engine-ended", t("bigmoe.error.notRunning"));
    const data = await this.api("GET", "/api/session/capabilities");
    if (data.busy === true) {
      return { busy: true, loaded: false, canFileCheckpoint: false, cachedTokens: 0, stateDirty: false };
    }
    const caps = Array.isArray(data.capabilities) ? data.capabilities : [];
    return {
      busy: false,
      loaded: data.loaded === true,
      canFileCheckpoint: caps.includes("bckp_v1_file"),
      cachedTokens: num(data.cached_tokens) ?? 0,
      stateDirty: data.state_dirty === true,
    };
  }

  /** Posts to a suspend/resume route and parses structured JSON even on HTTP 409/499/500. */
  private async postJsonStatus(path: string, body: Record<string, unknown>): Promise<{ status: number; data: Json }> {
    if (!this.access) throw new BigMoeError("engine-ended", t("bigmoe.error.notRunning"));
    const res = await this.ports.fetch(`${this.access.root}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.access.headers },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    let parsed: unknown = {};
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      parsed = { error: raw.slice(0, 200) };
    }
    return { status: res.status, data: object(parsed) };
  }

  async suspendState(params: SuspendRequestParams): Promise<SuspendResponse> {
    const { status, data } = await this.postJsonStatus("/api/session/suspend", {
      name: params.name,
      model_sha256: params.modelSha256,
      dsp_lib_sha256: params.dspLibSha256,
      llama_commit: params.llamaCommit,
      expect_tokens: params.expectTokens,
      max_ctx_checkpoints: params.maxCtxCheckpoints ?? 2,
      fsync: true,
      unload: true,
    });
    const ok = status >= 200 && status < 300 && data.ok === true;
    const errObj = object(data.error);
    return {
      ok,
      busy: data.busy === true,
      otherChat: data.other_chat === true,
      cancelled: data.cancelled === true,
      nTokens: num(data.n_tokens) ?? 0,
      error: ok ? null : (text(data.error) ?? text(errObj.message) ?? `HTTP ${status}`),
    };
  }

  async resumeState(params: ResumeRequestParams): Promise<ResumeResponse> {
    const { status, data } = await this.postJsonStatus("/api/session/resume", {
      name: params.name,
      model_sha256: params.modelSha256,
      dsp_lib_sha256: params.dspLibSha256,
      llama_commit: params.llamaCommit,
      max_ctx_checkpoints: params.maxCtxCheckpoints ?? 2,
      keep: params.keep ?? false,
    });
    const ok = status >= 200 && status < 300 && data.ok === true;
    const errObj = object(data.error);
    return {
      ok,
      busy: data.busy === true,
      cancelled: data.cancelled === true,
      nTokens: num(data.n_tokens) ?? 0,
      fileRemoved: data.file_removed === true,
      canFallbackPrefill: data.can_fallback_prefill === true,
      sessionCleared: data.session_cleared === true,
      error: ok ? null : (text(data.error) ?? text(errObj.message) ?? `HTTP ${status}`),
    };
  }

  /** Ends the answer being written, or the prompt being read. The stream then ends by itself. */
  async cancel(): Promise<void> {
    await this.api("POST", "/api/cancel");
  }

  async stop(): Promise<Awaited<ReturnType<BigMoeNative["stop"]>>> {
    this.phase({ phase: "stopping" });
    const stopped = await this.ports.native.stop();
    if (stopped.gone) this.access = null;
    this.phase({ phase: "idle" });
    return stopped;
  }
}

function readFigures(chunk: Json, into: EngineRunFigures): void {
  const timings = object(chunk.timings);
  const summary = object(object(chunk.bmoe).summary);
  into.readTokens = num(summary.n_prompt) ?? num(timings.prompt_n) ?? into.readTokens;
  into.cachedTokens = num(timings.cache_n) ?? into.cachedTokens;
  into.npuTokens = num(summary.prefill_dev_tokens) ?? into.npuTokens;
  into.readMs = num(timings.prompt_ms) ?? into.readMs;
  into.readPerSecond = num(timings.prompt_per_second) ?? into.readPerSecond;
  const first = num(summary.ttft_s);
  into.firstTokenMs = first !== undefined ? Math.round(first * 1000) : into.firstTokenMs;
  into.writtenTokens = num(timings.predicted_n) ?? into.writtenTokens;
  into.writtenPerSecond = num(timings.predicted_per_second) ?? into.writtenPerSecond;
}
