// One ChatGPT-plan chat turn, end to end over fakes: the exact lane (profile + slug), the
// narrow request, the stream to exactly one terminal, bounded refresh/retry that never happens
// after output, Stop, typed errors, and the metadata that records what was observed.

import type { AccessTokenResult } from "../credentials";
import type { CachedModel, ChatGptProfile } from "../profiles";
import { runChatGptPlanTurn, type PlanTurnDeps, type StreamingResponseLike } from "../plan-turn";
import { __resetRemoteTurnsForTests, beginRemoteTurn, endRemoteTurn, recentRemoteTurns, stopRemoteTurn } from "../remote-turn";
import { planTurnResponse } from "../plan-response";
import { formatChatGptPlanSection } from "../diagnostics";

// The repository is faked below; SQLite is never opened.
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn() }));

const TARGET = { profileId: "p1", modelSlug: "gpt-6.1-terra", modelDisplayName: "GPT-6.1 Terra" };

function profile(over: Partial<ChatGptProfile> = {}): ChatGptProfile {
  return {
    id: "p1", clientId: "oaiapp_1", issuer: "https://auth.openai.com", subject: "s", email: "me@example.com", displayName: null,
    grantedScopes: ["chatgpt.tokens.use.direct"], planState: "granted", credentialRef: "ref", credentialState: "present",
    accessExpiresAt: null, earliestRefreshAt: null, earliestRefreshAtRaw: null, lastRefreshAt: null, lastRefreshOutcome: null,
    lastOAuthOutcome: null, lastOAuthAt: null, lastRevocationOutcome: null, lastAuthorizedHostId: null, selectedModelSlug: null,
    usageLimited: false, lastUsageLimitAt: null, lastErrorCode: null, modelsStatus: "ok", modelsFetchedAt: 1, createdAt: 1, updatedAt: 1,
    ...over,
  };
}

const MODELS: CachedModel[] = [
  { slug: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", visibility: "list" } as CachedModel,
  { slug: "gpt-hidden", displayName: "Hidden", visibility: "hide" } as CachedModel,
];

const sse = (...events: [string, Record<string, unknown>][]) =>
  events.map(([type, o]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`).join("");
const delta = (t: string): [string, Record<string, unknown>] => ["response.output_text.delta", { delta: t }];
const completed = (usage?: Record<string, unknown>, model = "gpt-6.1-terra"): [string, Record<string, unknown>] =>
  ["response.completed", { response: { id: "resp_9", model, usage } }];

/** A streaming body that yields the given text chunks; `hold` keeps the stream open after them. */
function body(chunks: string[], opts: { hold?: boolean; breakAfter?: boolean; signal?: AbortSignal } = {}) {
  const enc = new TextEncoder();
  let i = 0;
  return {
    getReader: () => ({
      read: (): Promise<{ done: boolean; value?: Uint8Array }> => {
        if (opts.signal?.aborted) return Promise.reject(new Error("AbortError"));
        if (i < chunks.length) return Promise.resolve({ done: false, value: enc.encode(chunks[i++]) });
        if (opts.breakAfter) return Promise.reject(new Error("socket closed"));
        if (opts.hold) {
          return new Promise((_, reject) => opts.signal?.addEventListener("abort", () => reject(new Error("AbortError"))));
        }
        return Promise.resolve({ done: true });
      },
      cancel: jest.fn(async () => undefined),
    }),
  };
}

const ok = (b: ReturnType<typeof body> | null, headers: Record<string, string> = { "x-request-id": "req_abc" }): StreamingResponseLike => ({
  status: 200,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  body: b,
  text: async () => "",
});
const httpError = (status: number, json: unknown, headers: Record<string, string> = { "x-request-id": "req_err" }): StreamingResponseLike => ({
  status,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  body: null,
  text: async () => JSON.stringify(json),
});

interface Harness {
  deps: PlanTurnDeps;
  calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[];
  tokenCalls: { profileId: string; rejected?: string }[];
  repo: { recordApiError: jest.Mock; clearUsageLimited: jest.Mock; getProfile: jest.Mock; listCachedModels: jest.Mock };
  sleeps: number[];
}

function harness(
  responses: ((signal: AbortSignal) => StreamingResponseLike | Promise<StreamingResponseLike>)[],
  opts: { profile?: ChatGptProfile | null; models?: CachedModel[]; tokens?: AccessTokenResult[] } = {},
): Harness {
  let clock = 10_000;
  const calls: Harness["calls"] = [];
  const tokenCalls: Harness["tokenCalls"] = [];
  const sleeps: number[] = [];
  const tokens = [...(opts.tokens ?? [{ ok: true, accessToken: "AT1", refreshed: false } as AccessTokenResult])];
  const repo = {
    getProfile: jest.fn(async (id: string) => (opts.profile === undefined ? profile() : opts.profile)?.id === id ? (opts.profile === undefined ? profile() : opts.profile) : null),
    listCachedModels: jest.fn(async () => opts.models ?? MODELS),
    recordApiError: jest.fn(async () => undefined),
    clearUsageLimited: jest.fn(async () => undefined),
  };
  return {
    calls,
    tokenCalls,
    repo,
    sleeps,
    deps: {
      fetch: async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        const next = responses.shift();
        if (!next) throw new Error("no more responses");
        clock += 100;
        return next(init.signal);
      },
      credentials: {
        getAccessToken: async (profileId, o) => {
          tokenCalls.push({ profileId, rejected: o?.rejectedAccessToken });
          return tokens.length > 1 ? tokens.shift()! : tokens[0];
        },
      },
      now: () => (clock += 10),
      sleep: async (ms) => void sleeps.push(ms),
      repo: repo as unknown as PlanTurnDeps["repo"],
    },
  };
}

function claim(conversationId = "conv-A") {
  const c = beginRemoteTurn({ conversationId, userMessageId: "u1", profileId: TARGET.profileId });
  if (!c) throw new Error("claim refused");
  return c;
}

async function turn(h: Harness, over: { history?: never[]; c?: ReturnType<typeof claim>; onDelta?: (t: string) => void } = {}) {
  const c = over.c ?? claim();
  const deltas: string[] = [];
  const r = await runChatGptPlanTurn(h.deps, {
    target: TARGET,
    claim: c,
    userText: "hello",
    history: over.history ?? [],
    language: "en",
    onDelta: over.onDelta ?? ((t) => deltas.push(t)),
  });
  endRemoteTurn(c);
  return { r, deltas };
}

beforeEach(() => __resetRemoteTurnsForTests());

describe("the exact lane", () => {
  it("POSTs /v1/responses with the profile's bearer token, the saved slug, store:false, stream:true", async () => {
    const h = harness([() => ok(body([sse(delta("Hi"), completed())]))]);
    const { r, deltas } = await turn(h);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe("https://api.openai.com/v1/responses");
    expect(h.calls[0].headers.Authorization).toBe("Bearer AT1");
    expect(h.calls[0].body).toMatchObject({ model: "gpt-6.1-terra", store: false, stream: true });
    expect(h.calls[0].body).not.toHaveProperty("previous_response_id");
    expect(h.tokenCalls[0].profileId).toBe("p1");
    expect(deltas).toEqual(["Hi"]);
    expect(r).toMatchObject({ text: "Hi", completed: true, failure: null });
  });

  it("a missing profile, a signed-out one, needs_reauth, no plan scope: refused before any request", async () => {
    const cases: [ChatGptProfile | null, string][] = [
      [null, "profile_missing"],
      [profile({ credentialState: "none" }), "plan_not_authorized"],
      [profile({ credentialState: "needs_reauth" }), "needs_reconnect"],
      [profile({ planState: "not_granted" }), "plan_not_authorized"],
      [profile({ issuer: null }), "plan_not_authorized"],
    ];
    for (const [p, kind] of cases) {
      const h = harness([], { profile: p });
      const { r } = await turn(h);
      expect(r.failure?.kind).toBe(kind);
      expect(r.remote).toBeNull();
      expect(h.calls).toHaveLength(0);
    }
  });

  it("a slug the account no longer lists (or lists hidden) is unavailable — never substituted", async () => {
    const h = harness([], { models: [{ slug: "gpt-other", displayName: "Other", visibility: "list" } as CachedModel] });
    const { r } = await turn(h);
    expect(r.failure).toMatchObject({ kind: "model_unavailable", modelSlug: "gpt-6.1-terra" });
    expect(h.calls).toHaveLength(0);
    const hidden = harness([], { models: [{ slug: "gpt-6.1-terra", displayName: "T", visibility: "hide" } as CachedModel] });
    expect((await turn(hidden)).r.failure?.kind).toBe("model_unavailable");
  });

  it("a recorded usage limit pauses the lane: no request until the user tries again", async () => {
    const h = harness([], { profile: profile({ usageLimited: true, lastErrorCode: "subscription_sharing_usage_limit_exceeded" }) });
    const { r } = await turn(h);
    expect(r.failure).toMatchObject({ kind: "usage_limit", code: "subscription_sharing_usage_limit_exceeded" });
    expect(h.calls).toHaveLength(0);
  });
});

describe("refresh and retries", () => {
  it("one 401 before output: one forced refresh for the rejected token, one resend, then success", async () => {
    const h = harness(
      [() => httpError(401, { error: { code: "subscription_sharing_invalid_user" } }), () => ok(body([sse(delta("ok"), completed())]))],
      { tokens: [{ ok: true, accessToken: "AT1", refreshed: false }, { ok: true, accessToken: "AT2", refreshed: true }] },
    );
    const { r } = await turn(h);
    expect(h.tokenCalls).toEqual([{ profileId: "p1", rejected: undefined }, { profileId: "p1", rejected: "AT1" }]);
    expect(h.calls.map((c) => c.headers.Authorization)).toEqual(["Bearer AT1", "Bearer AT2"]);
    expect(r.completed).toBe(true);
    expect(r.remote?.attempts).toBe(2);
  });

  it("a second 401 is needs_reconnect — no loop", async () => {
    const h = harness(
      [() => httpError(401, {}), () => httpError(401, {})],
      { tokens: [{ ok: true, accessToken: "AT1", refreshed: false }, { ok: true, accessToken: "AT2", refreshed: true }] },
    );
    const { r } = await turn(h);
    expect(h.calls).toHaveLength(2);
    expect(r.failure).toMatchObject({ kind: "needs_reconnect", httpStatus: 401, requestId: "req_err" });
  });

  it("a terminal refresh error after a 401 is needs_reconnect", async () => {
    const h = harness([() => httpError(401, {})], {
      tokens: [{ ok: true, accessToken: "AT1", refreshed: false }, { ok: false, reason: "needs_reauth" }],
    });
    expect((await turn(h)).r.failure?.kind).toBe("needs_reconnect");
    expect(h.calls).toHaveLength(1);
  });

  it("a credential that cannot be obtained at all is reported, with no request", async () => {
    const h = harness([], { tokens: [{ ok: false, reason: "secret_unreadable" }] });
    expect((await turn(h)).r.failure?.kind).toBe("needs_reconnect");
    expect(h.calls).toHaveLength(0);
  });

  it("transient failures before any stream get ONE bounded resend", async () => {
    const h = harness([() => httpError(503, { error: { code: "subscription_sharing_usage_unavailable" } }), () => ok(body([sse(completed())]))]);
    const { r } = await turn(h);
    expect(h.sleeps).toHaveLength(1);
    expect(r.completed).toBe(true);
    const twice = harness([() => httpError(502, null), () => httpError(500, null)]);
    expect((await turn(twice)).r.failure?.kind).toBe("server");
    expect(twice.calls).toHaveLength(2);
    const net = harness([() => Promise.reject(new Error("offline")), () => Promise.reject(new Error("offline"))]);
    expect((await turn(net)).r.failure?.kind).toBe("network");
  });

  it("never resends after output has begun: a broken stream keeps its text, marked interrupted", async () => {
    const h = harness([() => ok(body([sse(delta("Half an ans"))], { breakAfter: true }))]);
    const { r, deltas } = await turn(h);
    expect(h.calls).toHaveLength(1);
    expect(deltas).toEqual(["Half an ans"]);
    expect(r).toMatchObject({ completed: false, text: "Half an ans" });
    expect(r.failure).toMatchObject({ kind: "interrupted", partial: true });
    expect(r.remote?.terminal).toBe("transport_interrupted");
  });
});

describe("typed errors", () => {
  const code = (c: string, status: number) => async () => {
    const h = harness([() => httpError(status, { error: { code: c, param: "x" } })]);
    return { ...(await turn(h)).r, calls: h.calls.length, repo: h.repo };
  };

  it.each([
    ["subscription_sharing_usage_limit_exceeded", 429, "usage_limit", 1],
    ["subscription_sharing_user_not_eligible", 403, "not_eligible", 1],
    ["subscription_sharing_unsupported_capability", 400, "unsupported", 1],
    ["subscription_sharing_route_not_supported", 403, "unsupported", 1],
    ["chatpass_v2_scope_not_authorized", 403, "not_eligible", 1],
    ["chatpass_v2_invalid_authorization_context", 403, "not_eligible", 1],
  ])("%s → %s, not retried", async (c, status, kind, calls) => {
    const r = await code(c, status)();
    expect(r.failure).toMatchObject({ kind, code: c, httpStatus: status });
    expect(r.calls).toBe(calls);
    expect(r.remote).toBeNull();
  });

  it("a usage limit is recorded as observed (no reset time) and the lane stops", async () => {
    const r = await code("subscription_sharing_usage_limit_exceeded", 429)();
    expect(r.repo.recordApiError).toHaveBeenCalledWith("p1", "subscription_sharing_usage_limit_exceeded", true, expect.any(Number));
  });

  it("a 403 admission refusal with only `detail` is forbidden; a 5xx is server", async () => {
    const h = harness([() => httpError(403, { detail: "region" })]);
    expect((await turn(h)).r.failure?.kind).toBe("forbidden");
  });

  it("a usage limit arriving as response.failed AFTER text keeps the text and is a usage_limit", async () => {
    const h = harness([() => ok(body([sse(delta("Some"), ["response.failed", { response: { id: "r", error: { code: "subscription_sharing_usage_limit_exceeded" } } }])]))]);
    const { r } = await turn(h);
    expect(r.text).toBe("Some");
    expect(r.failure).toMatchObject({ kind: "usage_limit", partial: true });
    expect(r.remote).toMatchObject({ terminal: "response.failed", errorCode: "subscription_sharing_usage_limit_exceeded" });
    expect(h.repo.recordApiError).toHaveBeenCalledWith("p1", "subscription_sharing_usage_limit_exceeded", true, expect.any(Number));
  });

  it("response.incomplete is incomplete, never completed", async () => {
    const h = harness([() => ok(body([sse(delta("abc"), ["response.incomplete", { response: { incomplete_details: { reason: "max_output_tokens" } } }])]))]);
    const { r } = await turn(h);
    expect(r.completed).toBe(false);
    expect(r.failure?.kind).toBe("incomplete");
    expect(r.remote).toMatchObject({ terminal: "response.incomplete", incompleteReason: "max_output_tokens" });
  });

  it("a stream that ends with no terminal event is transport_interrupted; with no text it is a failure bubble", async () => {
    const h = harness([() => ok(body([sse(["response.created", { response: { id: "r1" } }])]))]);
    const { r } = await turn(h);
    expect(r.failure).toMatchObject({ kind: "interrupted", partial: false });
    expect(planTurnResponse(r, TARGET, "en")).toMatchObject({ type: "text", content: "", planFailure: { kind: "interrupted" } });
  });

  it("an HTTP 200 alone is not success: no body is interrupted", async () => {
    const h = harness([() => ok(null)]);
    expect((await turn(h)).r.remote?.terminal).toBe("transport_interrupted");
  });
});

describe("Stop", () => {
  it("aborts once; no delta after Stop; never completed; partial text kept and marked stopped", async () => {
    let stopNow: () => void = () => undefined;
    const c = claim();
    const h = harness([(signal) => ok(body([sse(delta("Part"))], { hold: true, signal }))]);
    const deltas: string[] = [];
    const run = turn(h, {
      c,
      onDelta: (t) => {
        deltas.push(t);
        stopNow();
      },
    });
    stopNow = () => {
      expect(stopRemoteTurn({ conversationId: "conv-B" })).toBeNull(); // another conversation's Stop
      const first = stopRemoteTurn({ conversationId: "conv-A" });
      const second = stopRemoteTurn({ conversationId: "conv-A" });
      expect(first).toEqual(second);
      expect(c.signal.aborted).toBe(true);
    };
    const { r } = await run;
    expect(deltas).toEqual(["Part"]);
    expect(r.completed).toBe(false);
    expect(r.failure).toMatchObject({ kind: "stopped", partial: true });
    expect(r.remote?.terminal).toBe("stopped");
    expect(h.calls).toHaveLength(1);
    expect(recentRemoteTurns().at(-1)).toMatchObject({ outcome: "stopped", stopped: true });
  });

  it("Stop before the request is sent: nothing is sent", async () => {
    const c = claim();
    stopRemoteTurn({ conversationId: "conv-A" });
    const h = harness([]);
    const { r } = await turn(h, { c });
    expect(r.failure?.kind).toBe("stopped");
    expect(h.calls).toHaveLength(0);
  });

  it("only one remote turn can own the lane at a time", () => {
    const a = claim();
    expect(beginRemoteTurn({ conversationId: "conv-B", userMessageId: "u2", profileId: "p1" })).toBeNull();
    endRemoteTurn(a);
    expect(beginRemoteTurn({ conversationId: "conv-B", userMessageId: "u2", profileId: "p1" })).not.toBeNull();
  });
});

describe("metadata", () => {
  it("requested + server model, response id, request id, usage subfields, LODNARB-observed timings", async () => {
    const h = harness([() => ok(body([sse(delta("A"), delta("B"), completed({ input_tokens: 1842, input_tokens_details: { cached_tokens: 1200 },
      output_tokens: 312, output_tokens_details: { reasoning_tokens: 96 }, total_tokens: 2154 }, "gpt-6.1-terra-2026-10"))]))]);
    const { r } = await turn(h);
    expect(r.remote).toMatchObject({
      provider: "chatgpt_plan", transport: "openai_responses", execution: "remote", profileId: "p1",
      requestedModel: "gpt-6.1-terra", requestedModelName: "GPT-6.1 Terra", responseModel: "gpt-6.1-terra-2026-10",
      responseId: "resp_9", requestId: "req_abc", terminal: "response.completed",
      inputTokens: 1842, cachedInputTokens: 1200, outputTokens: 312, reasoningTokens: 96, totalTokens: 2154, attempts: 1,
    });
    expect(r.remote!.firstDeltaAt!).toBeGreaterThan(r.remote!.requestStartedAt);
    expect(r.remote!.terminalAt).toBeGreaterThanOrEqual(r.remote!.firstDeltaAt!);
    expect(h.repo.clearUsageLimited).toHaveBeenCalledWith("p1", expect.any(Number));
  });

  it("usage absent stays absent; no text means no first-delta time", async () => {
    const h = harness([() => ok(body([sse(completed())]), {})]);
    const { r } = await turn(h);
    for (const k of ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens", "totalTokens", "firstDeltaAt", "requestId"]) {
      expect(r.remote).not.toHaveProperty(k);
    }
  });

  it("the orchestrator response carries the metadata; a pre-stream failure carries none", async () => {
    const h = harness([() => ok(body([sse(delta("x"), completed())]))]);
    const resp = planTurnResponse((await turn(h)).r, TARGET, "en");
    expect(resp).toMatchObject({ type: "text", content: "x", generation: { backend: "chatgpt_plan", modelName: "GPT-6.1 Terra" } });
    const e = harness([() => httpError(400, { error: { code: "subscription_sharing_unsupported_capability" } })]);
    const err = planTurnResponse((await turn(e)).r, TARGET, "en");
    expect(err).toMatchObject({ type: "error", planFailure: { kind: "unsupported" } });
    expect(err).not.toHaveProperty("generation");
  });

  it("diagnostics list recent remote turns with ids and classifications, never a token", async () => {
    const h = harness([() => ok(body([sse(delta("x"), completed({ output_tokens: 3 }))]))]);
    await turn(h);
    const text = formatChatGptPlanSection({ nativeAvailable: true, activeProfileId: null, profiles: [], at: 1 });
    expect(text).toMatch(/recent remote turns/);
    expect(text).toMatch(/requested gpt-6\.1-terra; server model gpt-6\.1-terra/);
    expect(text).toMatch(/request req_abc; response resp_9/);
    expect(text).toMatch(/usage out 3/);
    expect(text).not.toMatch(/AT1|Bearer/);
  });
});
