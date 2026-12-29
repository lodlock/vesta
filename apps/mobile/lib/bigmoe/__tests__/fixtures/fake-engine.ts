// A stand-in for the BigMoE engine: a real HTTP server on a real port with the engine's answers,
// and a stand-in for the native module that "starts" it. Requests go over real sockets, so a
// broken connection is a broken connection.

import * as http from "http";
import type { AddressInfo, Socket } from "net";
import type { BigMoeExit, BigMoeNative, BigMoeProbe, BigMoeStartOptions } from "../../../native/bigmoe";
import type { HttpFetch } from "../../../openai-chat/client";

export const KEY = "test-key";

/** `fetch` with streaming, over Node's own http. */
export const nodeFetch: HttpFetch = (url, init) =>
  new Promise((resolve, reject) => {
    const req = http.request(url, { method: init.method, headers: init.headers, agent: false }, (res) => {
      const chunks = res[Symbol.asyncIterator]();
      resolve({
        status: res.statusCode ?? 0,
        headers: { get: (name) => String(res.headers[name.toLowerCase()] ?? "") || null },
        body: {
          getReader: () => ({
            read: async () => {
              const next = await chunks.next();
              return { done: !!next.done, value: next.value as Uint8Array | undefined };
            },
            cancel: async () => { res.destroy(); },
          }),
        },
        text: async () => {
          let all = "";
          for (;;) {
            const next = await chunks.next();
            if (next.done) return all;
            all += String(next.value);
          }
        },
      });
    });
    req.on("error", reject);
    init.signal?.addEventListener("abort", () => req.destroy(new Error("aborted")));
    req.end(init.body);
  });

export interface Turn {
  body: Record<string, unknown> & { messages: { role: string; content: string }[] };
  send: (chunk: object) => void;
  text: (content: string, reasoning?: string) => void;
  finish: (options?: { reason?: string; summary?: object; timings?: object; usage?: object }) => void;
  /** Resolves when the client asks to cancel. */
  cancelled: Promise<void>;
  die: (signal: number) => void;
}

export class FakeEngine implements BigMoeNative {
  probeResult: BigMoeProbe = { engineFile: true, npuFile: true, cpuSupported: true, soc: "SM8850" };
  startError: { code: string; message: string } | null = null;
  npuLog: string[] = ["prefill-device HTP0 confirmation: 64 tokens, same result as the CPU"];
  /** Answers of /api/info before "ready". */
  infoBeforeReady: object[] = [{ state: "loading" }];
  loadError: string | null = null;
  /** The answer to `/api/npu-memory`, or null for an engine without it. */
  npuMemory: ((bytes: number | null) => object) | null = null;
  log = ["a line of the engine"];
  dieWhileLoading: number | null = null;
  /** The guard's figures, when it is the guard that ends the engine. */
  shortage: BigMoeExit["shortage"] = null;
  contextSize: number | null = null;
  architecture = "gemma4";
  countTokens: (messages: { content: string }[]) => number = (m) => m.reduce((n, x) => n + x.content.split(" ").length, 0);
  turn: (turn: Turn) => void | Promise<void> = (turn) => { turn.text("Hello"); turn.finish(); };

  /** What the model would read, or null for an engine that does not tell. */
  template: string | null = null;
  /** The text written on from a prompt. */
  rest = "The answer.";
  prompts: Record<string, unknown>[] = [];

  nextWord: (prompt: string, compute: string) => string = (prompt) => prompt.slice(-3);

  starts: BigMoeStartOptions[] = [];
  requests: string[] = [];
  bodies: Turn["body"][] = [];
  busy: boolean[] = [];
  unauthorized = 0;
  maxAlive = 0;

  private alive = 0;
  private server: http.Server | null = null;
  private sockets = new Set<Socket>();
  private exit: BigMoeExit | null = null;
  private infos: object[] = [];
  private loaded: string | null = null;
  private cancel: () => void = () => undefined;

  get running(): boolean {
    return this.server !== null;
  }

  async probe() { return this.probeResult; }
  async measureWindow() { return { code: 1, record: null }; }
  markedLoaded = 0;
  async markLoaded() { this.markedLoaded++; }
  async setBusy(busy: boolean) { this.busy.push(busy); }
  delay(ms: number) { return new Promise<void>((r) => setTimeout(r, Math.min(ms, 5))); }
  async status() {
    return { running: this.running, exit: this.exit, log: this.log, npuLog: this.npuLog };
  }

  async start(options: BigMoeStartOptions) {
    this.starts.push(options);
    if (this.startError) throw Object.assign(new Error(this.startError.message), { code: this.startError.code });
    if (this.server) throw Object.assign(new Error("already running"), { code: "BIGMOE_ALREADY_RUNNING" });
    this.exit = null;
    this.loaded = null;
    this.infos = [...this.infoBeforeReady];
    const server = http.createServer((req, res) => void this.answer(req, res));
    server.on("connection", (s) => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    this.server = server;
    this.maxAlive = Math.max(this.maxAlive, ++this.alive);
    return { port: (server.address() as AddressInfo).port, key: KEY, startMs: 12 };
  }

  async stop() {
    const wasRunning = this.running;
    this.end({ code: 0, signal: null, requested: true, atMs: 1 });
    return { wasRunning, gone: true, forced: false, tookMs: 3 };
  }

  /** The process ends by itself, in the middle of whatever it was doing. */
  die(signal: number, shortage: BigMoeExit["shortage"] = this.shortage) {
    this.end({ code: 128 + signal, signal, requested: false, atMs: 1, shortage });
  }

  private end(exit: BigMoeExit) {
    if (!this.server) return;
    this.server.close();
    this.server = null;
    this.alive--;
    this.exit = exit;
    this.sockets.forEach((s) => s.destroy());
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse) {
    let raw = "";
    for await (const c of req) raw += String(c);
    const body = raw ? JSON.parse(raw) : {};
    this.requests.push(`${req.method} ${req.url}`);
    const json = (status: number, value: object) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      this.unauthorized++;
      return json(401, { error: "wrong key", code: "unauthorized" });
    }
    if (req.url?.startsWith("/api/npu-memory") && this.npuMemory) {
      const asked = /bytes=(\d+)/.exec(req.url);
      return json(200, this.npuMemory(asked && Number(asked[1])));
    }
    switch (req.url) {
      case "/api/session/load":
        this.loaded = body.model;
        return json(202, {});
      case "/api/info": {
        if (this.dieWhileLoading !== null) return this.die(this.dieWhileLoading);
        const next = this.infos.shift();
        if (next) return json(200, next);
        if (this.loadError) return json(200, { state: "error", error: this.loadError });
        return json(200, {
          state: "ready",
          model: { path: this.loaded, arch: this.architecture, n_ctx: this.contextSize ?? this.starts.at(-1)!.contextSize },
        });
      }
      case "/v1/chat/completions/input_tokens":
        return json(200, { input_tokens: this.countTokens(body.messages) });
      case "/apply-template":
        return this.template === null ? json(404, { error: "not found" }) : json(200, { prompt: this.template });
      case "/v1/completions":
        if (body.stream) return this.goOn(body, res);
        return json(200, { choices: [{ text: this.nextWord(body.prompt, this.starts.at(-1)!.compute) }] });
      case "/api/cancel":
        this.cancel();
        return json(200, {});
      case "/v1/chat/completions":
        return this.chat(body, res);
      default:
        return json(404, { error: "not found", code: "not_found" });
    }
  }

  private goOn(body: Record<string, unknown>, res: http.ServerResponse) {
    this.prompts.push(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (chunk: object) => void res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    send({ choices: [{ index: 0, text: this.rest, finish_reason: null }] });
    send({ choices: [{ index: 0, text: "", finish_reason: "stop" }], usage: { prompt_tokens: 150, completion_tokens: 3 }, timings: { predicted_n: 3, predicted_per_second: 4 } });
    res.end("data: [DONE]\n\n");
  }

  private async chat(body: Turn["body"], res: http.ServerResponse) {
    this.bodies.push(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": ping\n\n");
    const send = (chunk: object) => void res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    const cancelled = new Promise<void>((r) => { this.cancel = r; });
    await this.turn({
      body,
      send,
      cancelled,
      die: (signal) => this.die(signal),
      text: (content, reasoning) => send({
        choices: [{ index: 0, delta: { content, ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: null }],
      }),
      finish: ({ reason = "stop", summary = {}, timings = {}, usage } = {}) => {
        send({
          choices: [{ index: 0, delta: {}, finish_reason: reason }],
          bmoe: { summary: { n_prompt: 100, prefill_dev_tokens: 100, ttft_s: 1.5, ...summary } },
          timings: { cache_n: 20, prompt_n: 100, prompt_ms: 1000, prompt_per_second: 100, predicted_n: 5, predicted_per_second: 7.5, ...timings },
        });
        send({ choices: [], usage: usage ?? { prompt_tokens: 120, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 20 } } });
        res.end("data: [DONE]\n\n");
      },
    });
  }
}
