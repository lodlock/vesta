/**
 * One chat turn on a ChatGPT-plan model: LODNARB's history → `POST /v1/responses` (stream) →
 * streamed text → exactly one terminal outcome. Every dependency is a parameter; the device
 * wiring is `service.ts`.
 *
 * ## The lane, and only the lane
 *
 * The conversation's saved profile id and model slug are used exactly. A missing profile, a
 * signed-out or unauthorized one, a recorded usage limit, or a slug the account no longer lists
 * each ends the turn with that lane's own failure. Nothing here can reach a local model, another
 * profile, another slug, credits or an API key.
 *
 * ## Retries are bounded and never after output
 *
 *   auth     a 401 before any stream: ONE forced refresh (only if the stored token is still
 *            the rejected one — `CredentialManager`'s own rule) and ONE resend. A second 401,
 *            or a terminal refresh error, is `needs_reconnect`.
 *   transient network / 5xx / 429 rate limit / usage or user unavailable, before any stream:
 *            ONE resend after a short pause. Never a usage limit, never an eligibility,
 *            unsupported or forbidden answer — "do not retry the same invalid body".
 *
 * Once a stream has opened nothing is resent: a failure after text has begun keeps the text,
 * marks it incomplete, and offers the user a Retry.
 *
 * ## Stop
 *
 * The claim's AbortSignal aborts the fetch / the body read. After it fires no further delta is
 * delivered, the terminal is `stopped`, and the turn is never reported completed.
 */

import type { Language, Message } from "../orchestrator/types";
import type { RemoteGenerationMetadata, RemoteTerminal } from "../llm/generation-metadata";
import type { ChatGptPlanThreadTarget } from "../models/thread-routing";
import type { AccessTokenResult } from "./credentials";
import { classifyApiError, type ApiErrorClass } from "./errors";
import { pickerModels } from "./models";
import type { PlanFailureKind, PlanTurnFailure } from "./plan-failure";
import * as profilesRepo from "./profiles";
import { identityConnected } from "./profiles";
import { recordRemoteTurn, type RemoteTurnClaim } from "./remote-turn";
import { buildPlanResponsesRequest, RESPONSES_ENDPOINT } from "./responses-request";
import { createResponsesReducer, createSseDecoder, type ResponsesStreamState } from "./responses-stream";
import { recordChatGptPlanTrace } from "./trace";

export interface StreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(): Promise<void>;
}

/** What LODNARB needs of a streaming fetch response (`expo/fetch` provides it). */
export interface StreamingResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: { getReader(): StreamReaderLike } | null;
  text(): Promise<string>;
}

export type StreamingFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<StreamingResponseLike>;

type PlanRepo = Pick<typeof profilesRepo, "getProfile" | "listCachedModels" | "recordApiError" | "clearUsageLimited">;

export interface PlanTurnDeps {
  readonly fetch: StreamingFetch;
  readonly credentials: {
    getAccessToken(profileId: string, opts?: { rejectedAccessToken?: string }): Promise<AccessTokenResult>;
  };
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly repo?: PlanRepo;
  /** Pause before the single transient resend. */
  readonly transientRetryDelayMs?: number;
}

export interface PlanTurnArgs {
  readonly target: ChatGptPlanThreadTarget;
  readonly claim: RemoteTurnClaim;
  readonly userText: string;
  /** The conversation BEFORE this turn's user message. */
  readonly history: readonly Message[];
  readonly language: Language;
  /** Visible text, in arrival order. Never called after Stop. */
  readonly onDelta: (text: string) => void;
}

export interface PlanTurnResult {
  /** Every visible character that streamed (may be partial). */
  readonly text: string;
  /** True only for `response.completed`. */
  readonly completed: boolean;
  /** Null exactly when `completed`. */
  readonly failure: PlanTurnFailure | null;
  /** Present when a stream opened (the request reached the model); null otherwise. */
  readonly remote: RemoteGenerationMetadata | null;
}

const DEFAULT_TRANSIENT_DELAY_MS = 1500;
const MAX_ERROR_BODY_CHARS = 8_000;

const KIND_FOR_CLASS: Record<ApiErrorClass, PlanFailureKind> = {
  usage_limit: "usage_limit",
  usage_unavailable: "usage_unavailable",
  not_eligible: "not_eligible",
  unsupported: "unsupported",
  auth: "needs_reconnect",
  forbidden: "forbidden",
  rate_limited: "rate_limited",
  server: "server",
  network: "network",
  unexpected: "unexpected",
};

const RETRY_ONCE: ReadonlySet<ApiErrorClass> = new Set(["network", "server", "rate_limited", "usage_unavailable"]);

function tokenFailureKind(r: Extract<AccessTokenResult, { ok: false }>): PlanFailureKind {
  switch (r.reason) {
    case "no_profile":
      return "profile_missing";
    case "signed_out":
    case "signing_out":
      return "plan_not_authorized";
    case "needs_reauth":
    case "secret_unreadable":
    case "rejected":
      return "needs_reconnect";
    case "transient":
      return "network";
    case "malformed_response":
    case "storage_failed":
      return "unexpected";
  }
}

async function readErrorBody(res: StreamingResponseLike): Promise<unknown> {
  try {
    const t = (await res.text()).slice(0, MAX_ERROR_BODY_CHARS);
    return t ? JSON.parse(t) : null;
  } catch {
    return null;
  }
}

const sanitizedId = (v: string | null): string | null =>
  v && /^[A-Za-z0-9_.:-]{1,128}$/.test(v) ? v : null;

export async function runChatGptPlanTurn(deps: PlanTurnDeps, args: PlanTurnArgs): Promise<PlanTurnResult> {
  const repo = deps.repo ?? profilesRepo;
  const { target, claim } = args;
  const signal = claim.signal;
  const turnStartedAt = deps.now();
  let attempts = 0;

  const fail = (
    kind: PlanFailureKind,
    extra: { code?: string | null; httpStatus?: number | null; requestId?: string | null } = {},
  ): PlanTurnResult => {
    const failure: PlanTurnFailure = {
      version: 1,
      kind,
      profileId: target.profileId,
      modelSlug: target.modelSlug,
      userMessageId: claim.userMessageId,
      code: extra.code ?? null,
      httpStatus: extra.httpStatus ?? null,
      requestId: extra.requestId ?? null,
      partial: false,
    };
    log({ outcome: kind, failure, remote: null });
    return { text: "", completed: false, failure, remote: null };
  };

  const log = (r: { outcome: string; failure: PlanTurnFailure | null; remote: RemoteGenerationMetadata | null }) => {
    const rm = r.remote;
    const usage = rm
      ? [
          rm.inputTokens !== undefined ? `in ${rm.inputTokens}` : null,
          rm.cachedInputTokens !== undefined ? `cached ${rm.cachedInputTokens}` : null,
          rm.outputTokens !== undefined ? `out ${rm.outputTokens}` : null,
          rm.reasoningTokens !== undefined ? `reasoning ${rm.reasoningTokens}` : null,
          rm.totalTokens !== undefined ? `total ${rm.totalTokens}` : null,
        ].filter(Boolean).join(", ") || null
      : null;
    const end = deps.now();
    recordRemoteTurn({
      turnId: claim.turnId,
      conversationId: claim.conversationId,
      userMessageId: claim.userMessageId,
      profileId: target.profileId,
      requestedModel: target.modelSlug,
      responseModel: rm?.responseModel ?? null,
      requestId: rm?.requestId ?? r.failure?.requestId ?? null,
      responseId: rm?.responseId ?? null,
      outcome: r.outcome,
      httpStatus: r.failure?.httpStatus ?? (rm ? 200 : null),
      errorCode: rm?.errorCode ?? r.failure?.code ?? null,
      attempts,
      ttftMs: rm?.firstDeltaAt !== undefined ? rm.firstDeltaAt - rm.requestStartedAt : null,
      totalMs: rm ? rm.terminalAt - rm.requestStartedAt : end - turnStartedAt,
      usage,
      stopped: r.outcome === "stopped",
      at: end,
    });
    recordChatGptPlanTrace({ event: "remote_turn", profileId: target.profileId, outcome: `${r.outcome}${attempts ? ` attempts:${attempts}` : ""}` });
  };

  // --- Preflight: the exact saved lane, or its own refusal. -------------------------------
  const profile = await repo.getProfile(target.profileId);
  if (!profile) return fail("profile_missing");
  if (profile.credentialState === "needs_reauth") return fail("needs_reconnect");
  if (!identityConnected(profile) || profile.credentialState !== "present" || profile.planState !== "granted") {
    return fail("plan_not_authorized");
  }
  // A usage limit observed earlier pauses this lane until the user explicitly tries again.
  if (profile.usageLimited) return fail("usage_limit", { code: profile.lastErrorCode });
  const listed = pickerModels(await repo.listCachedModels(target.profileId));
  if (!listed.some((m) => m.slug === target.modelSlug)) return fail("model_unavailable");

  let token = await deps.credentials.getAccessToken(target.profileId);
  if (!token.ok) return fail(tokenFailureKind(token));
  if (signal.aborted) return fail("stopped");

  const body = JSON.stringify(
    buildPlanResponsesRequest({ model: target.modelSlug, language: args.language, history: args.history, userText: args.userText }),
  );

  let authRetried = false;
  let transientRetried = false;
  for (;;) {
    attempts += 1;
    const requestStartedAt = deps.now();
    let res: StreamingResponseLike;
    try {
      res = await deps.fetch(RESPONSES_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.accessToken}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body,
        signal,
      });
    } catch {
      if (signal.aborted) return fail("stopped");
      if (!transientRetried) {
        transientRetried = true;
        await deps.sleep(deps.transientRetryDelayMs ?? DEFAULT_TRANSIENT_DELAY_MS);
        if (signal.aborted) return fail("stopped");
        continue;
      }
      return fail("network");
    }
    const requestId = sanitizedId(res.headers.get("x-request-id"));

    if (res.status !== 200) {
      const e = classifyApiError(res.status, await readErrorBody(res));
      await repo.recordApiError(target.profileId, e.code, e.class === "usage_limit", deps.now()).catch(() => undefined);
      if (signal.aborted) return fail("stopped");
      if (e.class === "auth" && !authRetried) {
        authRetried = true;
        token = await deps.credentials.getAccessToken(target.profileId, { rejectedAccessToken: token.accessToken });
        if (!token.ok) return fail(tokenFailureKind(token), { code: e.code, httpStatus: e.status, requestId });
        continue;
      }
      if (RETRY_ONCE.has(e.class) && !transientRetried) {
        transientRetried = true;
        await deps.sleep(deps.transientRetryDelayMs ?? DEFAULT_TRANSIENT_DELAY_MS);
        if (signal.aborted) return fail("stopped");
        continue;
      }
      return fail(KIND_FOR_CLASS[e.class], { code: e.code, httpStatus: e.status, requestId });
    }

    return streamResponse(deps, args, res, { requestId, requestStartedAt, attempts }, repo, log);
  }
}

async function streamResponse(
  deps: PlanTurnDeps,
  args: PlanTurnArgs,
  res: StreamingResponseLike,
  ctx: { requestId: string | null; requestStartedAt: number; attempts: number },
  repo: PlanRepo,
  log: (r: { outcome: string; failure: PlanTurnFailure | null; remote: RemoteGenerationMetadata | null }) => void,
): Promise<PlanTurnResult> {
  const { target, claim } = args;
  const signal = claim.signal;
  const decoder = createSseDecoder();
  const reducer = createResponsesReducer();
  const utf8 = new TextDecoder();
  let firstDeltaAt: number | undefined;
  let stopped = false;

  const feed = (events: ReturnType<typeof decoder.push>) => {
    for (const e of events) {
      if (signal.aborted) {
        stopped = true;
        return;
      }
      const delta = reducer.apply(e);
      if (delta) {
        firstDeltaAt ??= deps.now();
        args.onDelta(delta);
      }
      if (reducer.state().terminal) return;
    }
  };

  // No body at all ends as `transport_interrupted`, like any stream without a terminal event.
  const reader = res.body?.getReader() ?? null;
  if (reader) {
    for (;;) {
      if (signal.aborted) {
        stopped = true;
        break;
      }
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await reader.read();
      } catch {
        // A read that fails after Stop is the abort; any other is an interrupted transport.
        if (signal.aborted) stopped = true;
        break;
      }
      if (chunk.done) {
        feed(decoder.push(utf8.decode()));
        if (!reducer.state().terminal && !stopped) feed(decoder.end());
        break;
      }
      if (chunk.value) feed(decoder.push(utf8.decode(chunk.value, { stream: true })));
      if (stopped || reducer.state().terminal) break;
    }
    // Read through the terminal event, then let the connection go.
    if (stopped || reducer.state().terminal) reader.cancel?.().catch(() => undefined);
  }

  const state: ResponsesStreamState = reducer.state();
  const terminalAt = deps.now();
  // A terminal event that arrived before Stop was observed is the real outcome.
  const terminal: RemoteTerminal = state.terminal
    ? state.terminal.kind === "completed"
      ? "response.completed"
      : state.terminal.kind === "failed"
        ? "response.failed"
        : state.terminal.kind === "incomplete"
          ? "response.incomplete"
          : "stream.error"
    : stopped
      ? "stopped"
      : "transport_interrupted";

  const remote: RemoteGenerationMetadata = {
    provider: "chatgpt_plan",
    transport: "openai_responses",
    execution: "remote",
    profileId: target.profileId,
    requestedModel: target.modelSlug,
    requestStartedAt: ctx.requestStartedAt,
    terminal,
    terminalAt,
    attempts: ctx.attempts,
  };
  if (target.modelDisplayName) remote.requestedModelName = target.modelDisplayName;
  if (state.responseModel) remote.responseModel = state.responseModel;
  if (state.responseId) remote.responseId = state.responseId;
  if (ctx.requestId) remote.requestId = ctx.requestId;
  if (firstDeltaAt !== undefined) remote.firstDeltaAt = firstDeltaAt;
  if (state.terminal?.kind === "incomplete" && state.terminal.reason) remote.incompleteReason = state.terminal.reason;
  if ((state.terminal?.kind === "failed" || state.terminal?.kind === "error") && state.terminal.code) {
    remote.errorCode = state.terminal.code;
  }
  if (state.usage) Object.assign(remote, state.usage);

  if (terminal === "response.completed") {
    await repo.clearUsageLimited(target.profileId, deps.now()).catch(() => undefined);
    log({ outcome: terminal, failure: null, remote });
    return { text: state.text, completed: true, failure: null, remote };
  }

  let kind: PlanFailureKind;
  switch (terminal) {
    case "stopped":
      kind = "stopped";
      break;
    case "transport_interrupted":
      kind = "interrupted";
      break;
    case "response.incomplete":
      kind = "incomplete";
      break;
    default: {
      // A plan code inside the stream (a usage limit after text began, typically) is classified
      // exactly like the same code on an HTTP error.
      const code = remote.errorCode ?? null;
      const cls = code ? classifyApiError(200, { error: { code } }).class : "unexpected";
      kind = code && cls !== "unexpected" ? KIND_FOR_CLASS[cls] : "failed";
      if (code) await repo.recordApiError(target.profileId, code, cls === "usage_limit", deps.now()).catch(() => undefined);
    }
  }
  const failure: PlanTurnFailure = {
    version: 1,
    kind,
    profileId: target.profileId,
    modelSlug: target.modelSlug,
    userMessageId: claim.userMessageId,
    code: remote.errorCode ?? null,
    httpStatus: 200,
    requestId: ctx.requestId,
    partial: state.text.length > 0,
  };
  log({ outcome: terminal === "stopped" ? "stopped" : `${terminal}:${kind}`, failure, remote });
  return { text: state.text, completed: false, failure, remote };
}
