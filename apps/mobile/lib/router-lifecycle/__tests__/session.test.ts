// The router session coordinator, against scripted ports.
//
// Every native boundary is a fake: the `:router` process is a small state machine
// that mirrors host-control v1 (`RouterHostCore` in Kotlin) — a restart gives it a
// new pid and a new service instance, a preparation verifies the request, loads,
// initializes and publishes an identity under a new generation, and any other
// mutation moves that generation. The slot store is the in-memory one the
// lifecycle tests use. NOTHING here is a physical router run, and nothing here
// proves that a real FunctionGemma artifact loads on a phone — only that the
// coordinator refuses everything it must refuse and admits only what it prepared
// and can still observe.

import { sha256Utf8 } from "../../crypto/sha256";
import { ROUTER_ERRORS } from "../../router-spike/errors";
import { LODNARB_APP_VERSION } from "../../build/app-version";
import { validateRouterManifest } from "../../router-model/manifest";
import type { InstalledRouterModel, RouterHost } from "../../router-model/types";
import {
  ROUTER_HOST_CONTROL_VERSION,
  type RouterHostControlIdentity,
  type RouterHostControlRead,
  type RouterPrepareSessionRequest,
} from "../../router/host-control";
import { canonicalRouterSystemPrompt } from "../../router/inference-identity";
import type { PreferredRouterBackend } from "../../router/preference";
import { routerEngineSystemPrompt } from "../../router/registry";
import type { RouterCallEvidence } from "../../router/session-gate";
import { hostedRouterEngines, routerHostForThisBuild } from "../host";
import {
  createRouterSessionCoordinator,
  type RouterHostControlPort,
  type RouterHostSnapshot,
  type RouterPrepareReply,
  type RouterSessionCoordinator,
  type RouterSessionState,
} from "../session";
import { canonicalRouterToolSurface } from "../tool-surface";
import {
  FakeSlotStore,
  FIXTURE_SYSTEM_PROMPT,
  FIXTURE_TOOL_SURFACE,
  host as fixtureHost,
  manifestDoc,
} from "./fixtures";

const GEMMA_PATH = "/files/router/functiongemma/models/0.1.0-exp.1/vesta-router-0.1.0-exp.1.litertlm";
const NEEDLE_PATH = "/files/router/needle/models/1.0.0/vesta-router-1.0.0.cact";

type Stage = "load" | "init";

/** The `:router` process, speaking host-control v1. */
class FakeRouterProcess {
  pid: number | null = null;
  nextPid = 4100;
  instanceSeq = 0;
  instanceId = "none";
  generation = 0;
  engine: string | null = null;
  modelLoaded = false;
  modelPath: string | null = null;
  artifact: { sha256: string; sizeBytes: number } | null = null;
  initialized = false;
  promptSha: string | null = null;
  toolsSha: string | null = null;
  sessionPrepared = false;
  hostedEngines: string[] | null = ["needle", "functiongemma"];
  answers = true;
  /** The client module's host-control version (a build fact). */
  clientHostControlVersion: number | null = ROUTER_HOST_CONTROL_VERSION;
  /** What the respawned service reports: an identity, or nothing (a pre-2A native build). */
  serviceSpeaksHostControl = true;
  /** What the file at a path actually is, when it is not the slot's. */
  files: Record<string, { sha256: string; sizeBytes: number }> = {};

  respawn(): void {
    this.pid = this.nextPid++;
    this.newInstance();
  }

  /** A new service instance in the same process: same pid, fresh state. */
  newInstance(): void {
    this.instanceSeq += 1;
    this.instanceId = `instance-${this.instanceSeq}`;
    this.generation = 0;
    this.engine = null;
    this.modelLoaded = false;
    this.modelPath = null;
    this.artifact = null;
    this.clearInit();
  }

  clearInit(): void {
    this.initialized = false;
    this.promptSha = null;
    this.toolsSha = null;
    this.sessionPrepared = false;
  }

  /** Any host mutation, from anyone: the generation moves first. */
  mutate(): void {
    this.generation += 1;
  }

  identity(): RouterHostControlIdentity {
    return {
      version: ROUTER_HOST_CONTROL_VERSION,
      evidence: "service-observed",
      instanceId: this.instanceId,
      pid: this.pid ?? 1,
      initGeneration: this.generation,
      engine: this.engine,
      modelPath: this.modelPath,
      modelLoaded: this.modelLoaded,
      artifact: this.artifact,
      initialized: this.initialized,
      systemPromptSha256: this.promptSha,
      toolSurfaceSha256: this.toolsSha,
      sessionPrepared: this.sessionPrepared,
      retired: false,
    };
  }

  hostControl(): RouterHostControlRead {
    return this.serviceSpeaksHostControl ? { kind: "ok", identity: this.identity() } : { kind: "absent" };
  }

  snapshot(): RouterHostSnapshot | null {
    if (!this.answers) return null;
    return {
      hostedEngines: this.hostedEngines,
      routerPid: this.pid,
      engine: this.engine,
      modelLoaded: this.modelLoaded,
      modelPath: this.modelPath,
      initialized: this.initialized,
      hostControlVersion: this.clientHostControlVersion,
      hostControl: this.hostControl(),
    };
  }
}

/** A gate a test opens by hand, to hold a native step mid-flight. */
function hold(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Lets queued microtasks run until `done()` holds — a preparation reaching a held step. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i += 1) await Promise.resolve();
  if (!done()) throw new Error("the preparation never reached the expected step");
}

const preparing = (r: { control: SessionControl }) => () => r.control.calls.some((c) => c.startsWith("prepare"));

/** Host control, driving the fake process, recording every call. Mirrors `RouterHostCore.prepare`. */
class SessionControl implements RouterHostControlPort {
  calls: string[] = [];
  requests: RouterPrepareSessionRequest[] = [];
  available = true;
  restartThrows = false;
  failAt: { stage: Stage; code: string; error: string } | null = null;
  /** The host's answer, replaced wholesale. */
  reply: ((request: RouterPrepareSessionRequest, honest: RouterPrepareReply) => RouterPrepareReply) | null = null;
  /** Runs after a successful preparation, before the reply returns. */
  after: (() => void) | null = null;
  prepareHold: Promise<void> | null = null;

  constructor(private readonly proc: FakeRouterProcess) {}

  present(): boolean {
    return this.available;
  }

  async restart(engine: string): Promise<void> {
    this.calls.push(`restart ${engine}`);
    if (this.restartThrows) throw new Error("the router host would not rebind");
    this.proc.respawn();
  }

  async prepare(request: RouterPrepareSessionRequest): Promise<RouterPrepareReply> {
    this.calls.push(`prepare ${request.engine} ${request.artifact.path}`);
    this.requests.push(request);
    if (this.prepareHold) await this.prepareHold;
    const honest = this.honest(request);
    const out = this.reply ? this.reply(request, honest) : honest;
    return out;
  }

  private honest(request: RouterPrepareSessionRequest): RouterPrepareReply {
    const p = this.proc;
    const refuse = (code: string, error: string): RouterPrepareReply => ({
      code,
      error,
      requestId: request.requestId,
      hostControl: p.hostControl(),
    });
    p.mutate();
    p.engine = null;
    p.modelLoaded = false;
    p.modelPath = null;
    p.artifact = null;
    p.clearInit();
    if (request.hostControlVersion !== ROUTER_HOST_CONTROL_VERSION) {
      return refuse(ROUTER_ERRORS.HOST_CONTROL_UNSUPPORTED, "unsupported");
    }
    const promptSha = sha256Utf8(request.systemPrompt);
    const toolsSha = sha256Utf8(request.toolsJson);
    if (
      promptSha !== request.contract.systemPromptSha256 ||
      promptSha !== request.manifestContract.systemPromptSha256 ||
      toolsSha !== request.contract.toolSurfaceSha256 ||
      toolsSha !== request.manifestContract.toolSurfaceSha256
    ) {
      return refuse(ROUTER_ERRORS.CONTRACT_MISMATCH, "contract");
    }
    if (!request.artifact.path.startsWith(`/files/router/${request.engine}/models/`)) {
      return refuse(ROUTER_ERRORS.ARTIFACT_PATH, "outside router storage");
    }
    const onDisk = p.files[request.artifact.path] ?? {
      sha256: request.artifact.sha256,
      sizeBytes: request.artifact.sizeBytes,
    };
    if (onDisk.sha256 !== request.artifact.sha256 || onDisk.sizeBytes !== request.artifact.sizeBytes) {
      return refuse(ROUTER_ERRORS.ARTIFACT_MISMATCH, "digest");
    }
    if (this.failAt?.stage === "load") return refuse(this.failAt.code, this.failAt.error);
    p.engine = request.engine;
    p.modelLoaded = true;
    p.modelPath = request.artifact.path;
    p.artifact = onDisk;
    if (this.failAt?.stage === "init") return refuse(this.failAt.code, this.failAt.error);
    p.initialized = true;
    p.promptSha = promptSha;
    p.toolsSha = toolsSha;
    p.sessionPrepared = true;
    this.after?.();
    return { code: ROUTER_ERRORS.OK, requestId: request.requestId, hostControl: p.hostControl() };
  }
}

/** An installed model built through the real validator, as the lifecycle would persist it. */
function installed(
  engine: "needle" | "functiongemma",
  options: Parameters<typeof manifestDoc>[0] & { contract?: RouterHost["inferenceIdentity"] } = {},
  overrides: Partial<InstalledRouterModel> = {},
): InstalledRouterModel {
  const { contract, ...manifestOptions } = options;
  const doc = manifestDoc({ engine, ...manifestOptions });
  if (contract) doc.inferenceContract = { ...contract };
  const parsed = validateRouterManifest(doc);
  if (!parsed.ok) throw new Error(`fixture manifest is invalid: ${JSON.stringify(parsed.problems)}`);
  return {
    manifest: parsed.manifest,
    source: "downloaded",
    filePath: engine === "needle" ? NEEDLE_PATH : GEMMA_PATH,
    artifactState: "verified",
    provenLoadable: true,
    lastActivatedAt: "2026-10-31T09:00:00Z",
    lastLoadError: null,
    ...overrides,
  };
}

interface Rig {
  coordinator: RouterSessionCoordinator;
  proc: FakeRouterProcess;
  control: SessionControl;
  slots: FakeSlotStore;
  foreign: { count: number };
  statusCalls: () => number;
  setHost: (fn: (engine: string, hosted: readonly string[]) => RouterHost) => void;
  setInput: (input: { systemPrompt: string; toolsJson: string } | null) => void;
  setSelected: (s: PreferredRouterBackend) => void;
}

function rig(options: { present?: boolean } = {}): Rig {
  const proc = new FakeRouterProcess();
  const control = new SessionControl(proc);
  const slots = new FakeSlotStore();
  const foreign = { count: 0 };
  let statusCalls = 0;
  let hostFn = (_engine: string, hosted: readonly string[]) =>
    fixtureHost({ engines: hostedRouterEngines(hosted, { needle: "3.0.0" }) });
  let input: { systemPrompt: string; toolsJson: string } | null = {
    systemPrompt: FIXTURE_SYSTEM_PROMPT,
    toolsJson: FIXTURE_TOOL_SURFACE,
  };
  let selected: PreferredRouterBackend = { kind: "selected", id: "functiongemma" };
  const coordinator = createRouterSessionCoordinator({
    present: () => options.present ?? true,
    slots,
    control,
    inferenceInput: () => input,
    status: async () => {
      statusCalls += 1;
      return proc.snapshot();
    },
    foreignMutations: () => foreign.count,
    host: (engine, hosted) => hostFn(engine, hosted),
    selected: async () => selected,
    now: () => "2026-10-31T10:00:00.000Z",
  });
  return {
    coordinator,
    proc,
    control,
    slots,
    foreign,
    statusCalls: () => statusCalls,
    setHost: (fn) => {
      hostFn = fn;
    },
    setInput: (next) => {
      input = next;
    },
    setSelected: (s) => {
      selected = s;
    },
  };
}

async function activate(r: Rig, model: InstalledRouterModel): Promise<void> {
  await r.slots.write(model.manifest.runtime.engine, { active: model, previous: null, candidate: null });
}

async function readyGemma(r: Rig): Promise<Extract<RouterSessionState, { phase: "ready" }>> {
  await activate(r, installed("functiongemma", { modelVersion: "0.1.0-exp.1", status: "experimental" }));
  const state = await r.coordinator.prepare("functiongemma");
  expect(state).toMatchObject({ phase: "ready" });
  return state as Extract<RouterSessionState, { phase: "ready" }>;
}

/** What a completion from the prepared process would carry. */
function answer(r: Rig, over: Partial<RouterCallEvidence> = {}): RouterCallEvidence {
  return { code: ROUTER_ERRORS.OK, routerPid: r.proc.pid, execution: r.proc.identity(), ...over };
}

const codeOf = (s: RouterSessionState) => ("code" in s ? s.code : null);

// ── the one way to be ready ──────────────────────────────────────────────────

describe("a prepared FunctionGemma session", () => {
  it("restarts, prepares the active slot's file in one host call, and records what it observed", async () => {
    const r = rig();
    const state = await readyGemma(r);

    expect(r.control.calls).toEqual(["restart functiongemma", `prepare functiongemma ${GEMMA_PATH}`]);
    expect(state.session).toMatchObject({
      backend: "functiongemma",
      engine: "functiongemma",
      modelVersion: "0.1.0-exp.1",
      filePath: GEMMA_PATH,
      routerPid: 4100,
    });
    expect(state.session.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(state.session.systemPromptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(state.session.execution).toMatchObject({
      instanceId: "instance-1",
      initGeneration: 1,
      sessionPrepared: true,
      artifact: { sha256: state.session.artifactSha256, sizeBytes: state.session.artifactSizeBytes },
    });
  });

  it("sends the verified slot, both contracts and the exact bytes", async () => {
    const r = rig();
    const state = await readyGemma(r);
    const [request] = r.control.requests;

    expect(request).toMatchObject({
      hostControlVersion: 1,
      engine: "functiongemma",
      artifact: { path: GEMMA_PATH, sha256: state.session.artifactSha256, sizeBytes: 35335380 },
      contract: {
        systemPromptSha256: sha256Utf8(FIXTURE_SYSTEM_PROMPT),
        toolSurfaceSha256: sha256Utf8(FIXTURE_TOOL_SURFACE),
      },
      manifestContract: {
        systemPromptSha256: sha256Utf8(FIXTURE_SYSTEM_PROMPT),
        toolSurfaceSha256: sha256Utf8(FIXTURE_TOOL_SURFACE),
      },
      systemPrompt: FIXTURE_SYSTEM_PROMPT,
      toolsJson: FIXTURE_TOOL_SURFACE,
    });
    expect(request.requestId).toMatch(/^prepare-/);
  });

  it("admits a turn for its own backend and accepts the answer from its own initialization", async () => {
    const r = rig();
    await readyGemma(r);

    const admission = await r.coordinator.admit("functiongemma");
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(r.coordinator.settle(admission.ticket, answer(r))).toEqual({ ok: true });
    expect(r.coordinator.state().phase).toBe("ready");
  });

  it("is prepared on this build's real host description when the manifest carries its contract", async () => {
    // The real host assembler, the real registry prompt and the real tool surface —
    // not the fixture identity. A manifest whose inference contract is this build's
    // own digests is the only kind that can become ready here.
    const r = rig();
    const realHost = (engine: string, hosted: readonly string[]) =>
      routerHostForThisBuild({
        vestaVersion: LODNARB_APP_VERSION,
        engines: hostedRouterEngines(hosted),
        inference: { engine },
      });
    r.setHost(realHost);
    r.setInput({
      systemPrompt: canonicalRouterSystemPrompt(routerEngineSystemPrompt("functiongemma"))!,
      toolsJson: canonicalRouterToolSurface(),
    });
    const contract = realHost("functiongemma", ["functiongemma"]).inferenceIdentity;
    await activate(
      r,
      installed("functiongemma", { modelVersion: "0.1.0-exp.1", status: "experimental", contract }),
    );

    const state = await r.coordinator.prepare("functiongemma");
    expect(state.phase).toBe("ready");
  });

  it("does not reload when the selection is already prepared and still valid", async () => {
    const r = rig();
    await readyGemma(r);
    r.control.calls = [];

    const state = await r.coordinator.prepareSelected();
    expect(state.phase).toBe("ready");
    expect(r.control.calls).toEqual([]);
  });
});

// ── never another backend ────────────────────────────────────────────────────

describe("Needle selected", () => {
  it("never loads or initializes FunctionGemma, even with a FunctionGemma model active", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));

    const state = await r.coordinator.prepare("needle3");

    expect(state.phase).toBe("not-ready");
    expect(codeOf(state)).toBe("no-model-installed");
    expect(r.control.calls).toEqual([]);
  });

  it("cannot become ready on this build's real host description", async () => {
    // Needle carries no canonical prompt and no pinned runtime version in this
    // build, so its readiness fails on the contract screen before any host call.
    const r = rig();
    r.setHost((engine, hosted) =>
      routerHostForThisBuild({
        vestaVersion: LODNARB_APP_VERSION,
        engines: hostedRouterEngines(hosted),
        inference: { engine },
      }),
    );
    await activate(r, installed("needle"));

    const state = await r.coordinator.prepare("needle3");

    expect(state.phase).toBe("not-ready");
    expect(["inference-contract", "incompatible"]).toContain(codeOf(state));
    expect(r.control.calls).toEqual([]);
  });

  it("prepares Needle's own slot with Needle named, and nothing else", async () => {
    const r = rig();
    await activate(r, installed("needle"));
    const state = await r.coordinator.prepare("needle3");
    expect(state.phase).toBe("ready");
    expect(r.control.requests.map((q) => [q.engine, q.artifact.path])).toEqual([["needle", NEEDLE_PATH]]);
  });

  it("refuses a Needle turn against a FunctionGemma session, and drops the session", async () => {
    const r = rig();
    await readyGemma(r);

    const admission = await r.coordinator.admit("needle3");

    expect(admission).toMatchObject({ ok: false, code: "backend-changed" });
    expect(r.coordinator.state()).toMatchObject({ phase: "not-ready", code: "backend-changed" });
  });

  it("refuses an unknown stored selection instead of preparing the default or anything else", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.setSelected({ kind: "unknown", stored: "tiny-router" });

    const state = await r.coordinator.prepareSelected();

    expect(state).toMatchObject({ phase: "not-ready", code: "unknown-selection" });
    expect(r.control.calls).toEqual([]);
  });
});

// ── nothing installed, nothing trustworthy ───────────────────────────────────

describe("refusals before any host call", () => {
  it("reports no active artifact slot", async () => {
    const r = rig();
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "not-ready", code: "no-model-installed" });
    expect(r.control.calls).toEqual([]);
  });

  it("refuses an unverified artifact", async () => {
    const r = rig();
    await activate(r, installed("functiongemma", {}, { artifactState: "unverified" }));
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "not-ready", code: "artifact-not-verified" });
    expect(r.control.calls).toEqual([]);
  });

  it("refuses an incompatible artifact", async () => {
    const r = rig();
    await activate(r, installed("functiongemma", { requiredRouterProtocolVersion: 99 }));
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "not-ready", code: "incompatible" });
    expect(r.control.calls).toEqual([]);
  });

  it("refuses a model whose prompt or tool-surface digests are not this build's", async () => {
    const r = rig();
    await activate(
      r,
      installed("functiongemma", {
        contract: {
          ...fixtureHost().inferenceIdentity,
          toolSurfaceSha256: "ab".repeat(32),
        },
      }),
    );
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "not-ready", code: "inference-contract" });
    expect(r.control.calls).toEqual([]);
  });

  it("is unavailable, not merely not ready, in a build without a router module", async () => {
    const r = rig({ present: false });
    await activate(r, installed("functiongemma"));
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "unavailable", code: "runtime-unavailable" });
    expect(r.control.calls).toEqual([]);
  });

  it("is unavailable when the host does not host the engine", async () => {
    const r = rig();
    r.proc.hostedEngines = ["needle"];
    await activate(r, installed("functiongemma"));
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "unavailable", code: "runtime-unavailable" });
  });
});

// ── host-control v1 is required ──────────────────────────────────────────────

describe("a host without host-control v1", () => {
  it.each([
    ["no preparation method in this native build", (r: Rig): void => {
      r.control.available = false;
    }],
    ["a client module that reports no host-control version", (r: Rig): void => {
      r.proc.clientHostControlVersion = null;
    }],
    ["a client module that reports another version", (r: Rig): void => {
      r.proc.clientHostControlVersion = 2;
    }],
  ] as const)("is refused before anything is restarted: %s", async (_label, breakIt) => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    breakIt(r);

    const state = await r.coordinator.prepare("functiongemma");

    expect(state).toMatchObject({ phase: "unavailable", code: "host-control-unsupported" });
    // Not even the old bind/load/init: nothing touched the host.
    expect(r.control.calls).toEqual([]);
  });

  it("is refused when the respawned service reports no host-control identity", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.proc.serviceSpeaksHostControl = false;

    const state = await r.coordinator.prepare("functiongemma");

    expect(state).toMatchObject({ phase: "failed", code: "host-control-unsupported" });
    expect(r.control.calls).toEqual(["restart functiongemma"]);
  });

  it("maps the host's own unsupported-version refusal to the same code", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.reply = (request) => ({
      code: ROUTER_ERRORS.HOST_CONTROL_UNSUPPORTED,
      error: "v1 only",
      requestId: request.requestId,
      hostControl: r.proc.hostControl(),
    });
    expect(await r.coordinator.prepare("functiongemma")).toMatchObject({
      phase: "failed",
      code: "host-control-unsupported",
    });
  });
});

// ── the bytes and the contract ───────────────────────────────────────────────

describe("the prompt and tool bytes", () => {
  it("are refused before any host call when they do not hash to the contract", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.setInput({ systemPrompt: "A different router prompt.", toolsJson: FIXTURE_TOOL_SURFACE });

    const state = await r.coordinator.prepare("functiongemma");

    expect(state).toMatchObject({ phase: "not-ready", code: "contract-mismatch" });
    expect(r.control.calls).toEqual([]);
  });

  it("are refused when this build has none for the engine", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.setInput(null);
    expect(await r.coordinator.prepare("functiongemma")).toMatchObject({ code: "contract-unverifiable" });
    expect(r.control.calls).toEqual([]);
  });
});

// ── steps that fail ──────────────────────────────────────────────────────────

describe("a preparation that fails part way", () => {
  it.each([
    ["bind-failed", (r: Rig): void => {
      r.control.restartThrows = true;
    }],
    ["load-failed", (r: Rig): void => {
      r.control.failAt = { stage: "load", code: ROUTER_ERRORS.MODEL_LOAD, error: "the LiteRT-LM engine could not open it" };
    }],
    ["init-failed", (r: Rig): void => {
      r.control.failAt = { stage: "init", code: ROUTER_ERRORS.INIT, error: "the schema document did not parse" };
    }],
    ["artifact-mismatch", (r: Rig): void => {
      r.proc.files[GEMMA_PATH] = { sha256: "f".repeat(64), sizeBytes: 35335380 };
    }],
    ["artifact-path-refused", (r: Rig): void => {
      r.control.reply = (request) => ({
        code: ROUTER_ERRORS.ARTIFACT_PATH,
        error: "a link",
        requestId: request.requestId,
        hostControl: r.proc.hostControl(),
      });
    }],
    ["artifact-changed", (r: Rig): void => {
      r.control.failAt = { stage: "init", code: ROUTER_ERRORS.ARTIFACT_CHANGED, error: "changed while loading" };
    }],
    ["contract-mismatch", (r: Rig): void => {
      r.control.reply = (request) => ({
        code: ROUTER_ERRORS.CONTRACT_MISMATCH,
        error: "bytes",
        requestId: request.requestId,
        hostControl: r.proc.hostControl(),
      });
    }],
    ["prepare-failed", (r: Rig): void => {
      r.control.reply = (request) => ({
        code: ROUTER_ERRORS.TIMEOUT,
        error: "no result within 240000ms",
        requestId: null,
        hostControl: { kind: "absent" },
      });
    }],
  ] as const)("is failed with %s and serves nothing", async (code, breakIt) => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    breakIt(r);

    const state = await r.coordinator.prepare("functiongemma");

    expect(state).toMatchObject({ phase: "failed", code });
    expect((await r.coordinator.admit("functiongemma")).ok).toBe(false);
  });

  it("keeps the host's own reason with the code", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.proc.files[GEMMA_PATH] = { sha256: "f".repeat(64), sizeBytes: 35335380 };
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ reason: expect.stringContaining(ROUTER_ERRORS.ARTIFACT_MISMATCH) });
  });

  it("is failed when the host reports a state the session did not produce", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.after = () => {
      r.proc.initialized = false;
    };
    // The reply was built after `after`, so make the status alone disagree.
    r.control.reply = (request, honest) => {
      const identity = { ...r.proc.identity(), initialized: true };
      return { ...honest, hostControl: { kind: "ok", identity } };
    };

    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "failed", code: "host-state-mismatch" });
  });
});

// ── the reply must describe the request ──────────────────────────────────────

describe("a preparation reply", () => {
  it("naming another request is refused", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.reply = (_request, honest) => ({ ...honest, requestId: "prepare-from-someone-else" });
    expect(await r.coordinator.prepare("functiongemma")).toMatchObject({ code: "prepare-reply-mismatch" });
  });

  it("without a host-control identity is refused", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.reply = (_request, honest) => ({ ...honest, hostControl: { kind: "absent" } });
    expect(await r.coordinator.prepare("functiongemma")).toMatchObject({ code: "execution-identity-missing" });
  });

  it.each([
    ["an observed artifact digest that is not the slot's", { artifact: { sha256: "e".repeat(64), sizeBytes: 35335380 } }],
    ["an observed artifact size that is not the slot's", { artifact: { sha256: "", sizeBytes: 1 } }],
    ["an observed prompt digest that is not the contract's", { systemPromptSha256: "e".repeat(64) }],
    ["an observed tool digest that is not the contract's", { toolSurfaceSha256: "e".repeat(64) }],
    ["a session that is not marked prepared", { sessionPrepared: false }],
    ["another engine", { engine: "needle" }],
    ["another file", { modelPath: NEEDLE_PATH }],
  ] as const)("with %s is refused", async (_label, change) => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.reply = (_request, honest) => {
      if (honest.hostControl.kind !== "ok") throw new Error("expected an identity");
      const base = honest.hostControl.identity;
      const patched = { ...base, ...change } as RouterHostControlIdentity;
      if ("artifact" in change && change.artifact.sha256 === "") {
        patched.artifact = { sha256: base.artifact!.sha256, sizeBytes: change.artifact.sizeBytes };
      }
      return { ...honest, hostControl: { kind: "ok", identity: patched } };
    };
    expect(await r.coordinator.prepare("functiongemma")).toMatchObject({
      phase: "failed",
      code: "prepare-reply-mismatch",
    });
  });

  it("whose status read-back shows another generation is refused", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.reply = (_request, honest) => {
      r.proc.mutate(); // something changed the host between the reply and the status
      return honest;
    };
    expect(await r.coordinator.prepare("functiongemma")).toMatchObject({ code: "host-identity-changed" });
  });
});

// ── runtime identity ─────────────────────────────────────────────────────────

describe("missing or invalid runtime identity", () => {
  it.each([null, 0, -3, 12.5])("does not become ready when the host reports pid %p", async (pid) => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.reply = (_request, honest) => {
      r.proc.pid = pid;
      return honest;
    };

    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "failed", code: "runtime-identity-missing" });
  });

  it("is failed when the host stops answering status after preparing", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.after = () => {
      r.proc.answers = false;
    };
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "failed", code: "status-unavailable" });
  });

  it("discards a successful answer that reports no pid", async () => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");

    const settled = r.coordinator.settle(admission.ticket, answer(r, { routerPid: null }));

    expect(settled).toMatchObject({ ok: false, code: "runtime-identity-missing" });
    expect(r.coordinator.state().phase).toBe("not-ready");
  });

  it("discards a successful answer that carries no host-control identity", async () => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");

    expect(r.coordinator.settle(admission.ticket, answer(r, { execution: null }))).toMatchObject({
      ok: false,
      code: "execution-identity-missing",
    });
  });
});

// ── process death, service recreation, generations ──────────────────────────

describe("router process death and a stale pid", () => {
  it("refuses the next turn when the process was respawned", async () => {
    const r = rig();
    await readyGemma(r);
    // Android restarted the service: a new pid, nothing loaded.
    r.proc.respawn();

    const admission = await r.coordinator.admit("functiongemma");

    expect(admission.ok).toBe(false);
    expect(["process-changed", "host-state-mismatch"]).toContain(
      (admission as { code: string }).code,
    );
    expect(r.coordinator.state().phase).toBe("not-ready");
  });

  it("refuses a respawned process even if something loaded the same file into it", async () => {
    const r = rig();
    await readyGemma(r);
    r.proc.pid = 5200;

    const admission = await r.coordinator.admit("functiongemma");
    expect(admission).toMatchObject({ ok: false, code: "process-changed" });
  });

  it("discards an answer from a different process than the one admitted", async () => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");

    const settled = r.coordinator.settle(admission.ticket, answer(r, { routerPid: 5200 }));

    expect(settled).toMatchObject({ ok: false, code: "process-changed" });
    expect(r.coordinator.state()).toMatchObject({ phase: "not-ready", code: "process-changed" });
  });

  it.each([
    ROUTER_ERRORS.SERVICE_DIED,
    ROUTER_ERRORS.NOT_LOADED,
    ROUTER_ERRORS.NOT_INITIALIZED,
    ROUTER_ERRORS.INSTANCE_RETIRED,
  ])("lets a %s answer through as the error it is, and drops the session", async (code) => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");

    expect(r.coordinator.settle(admission.ticket, { code, routerPid: null, execution: null })).toEqual({ ok: true });
    expect(r.coordinator.state().phase).toBe("not-ready");
  });

  it("refuses a recreated service instance in the SAME process, restored to the same state", async () => {
    // The pid check alone cannot see this: every client unbound, the service was
    // destroyed and recreated in the same process, and something restored a load
    // of the same file. Only the instance identity differs.
    const r = rig();
    await readyGemma(r);
    const before = r.proc.identity();
    r.proc.newInstance();
    Object.assign(r.proc, {
      engine: before.engine,
      modelLoaded: true,
      modelPath: before.modelPath,
      artifact: before.artifact,
      initialized: true,
      promptSha: before.systemPromptSha256,
      toolsSha: before.toolSurfaceSha256,
      sessionPrepared: true,
      generation: before.initGeneration,
    });

    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "host-identity-changed" });
  });

  it("discards an answer produced by another service instance", async () => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");
    const other = { ...r.proc.identity(), instanceId: "instance-99" };

    expect(r.coordinator.settle(admission.ticket, answer(r, { execution: other }))).toMatchObject({
      ok: false,
      code: "host-identity-changed",
    });
  });
});

describe("a host mutation this JS runtime never saw", () => {
  // D4: the developer screen in a second JS runtime (or anything else) re-inits the
  // host. This runtime's foreign-mutation count does not move; the host's
  // generation does.
  it("refuses the next turn after a native re-init by another runtime", async () => {
    const r = rig();
    await readyGemma(r);
    r.proc.mutate();
    r.proc.clearInit();
    r.proc.initialized = true;
    r.proc.promptSha = sha256Utf8("the spike prompt");
    r.proc.toolsSha = sha256Utf8("[]");

    expect(r.foreign.count).toBe(0);
    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "host-identity-changed" });
    expect(r.coordinator.state()).toMatchObject({ phase: "not-ready", code: "host-identity-changed" });
  });

  it("refuses even a mutation that left every visible field the same", async () => {
    const r = rig();
    await readyGemma(r);
    r.proc.mutate(); // a reset, say: same load, same digests, new generation

    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "host-identity-changed" });
  });

  it("discards an answer produced under a later generation", async () => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");
    r.proc.mutate();

    expect(r.coordinator.settle(admission.ticket, answer(r))).toMatchObject({ ok: false, code: "host-identity-changed" });
  });

  it("drops the session on a failed answer whose identity moved", async () => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");
    r.proc.mutate();

    const settled = r.coordinator.settle(
      admission.ticket,
      answer(r, { code: ROUTER_ERRORS.ENGINE_FAILED }),
    );
    expect(settled).toEqual({ ok: true });
    expect(r.coordinator.state()).toMatchObject({ phase: "not-ready", code: "host-identity-changed" });
  });
});

// ── the slot and the contract ────────────────────────────────────────────────

describe("the active artifact changes under a session", () => {
  it("refuses after the active slot is replaced", async () => {
    const r = rig();
    await readyGemma(r);
    await activate(r, installed("functiongemma", { modelVersion: "0.1.0-exp.2", status: "experimental" }, {
      filePath: GEMMA_PATH.replace("exp.1", "exp.2"),
    }));

    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "model-changed" });
  });

  it("refuses after a rollback or removal empties the slot", async () => {
    const r = rig();
    await readyGemma(r);
    await r.slots.write("functiongemma", { active: null, previous: null, candidate: null });

    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "no-model-installed" });
  });

  it("refuses when the same version's digest changed", async () => {
    const r = rig();
    await readyGemma(r);
    await activate(
      r,
      installed("functiongemma", {
        modelVersion: "0.1.0-exp.1",
        status: "experimental",
        sha256: "cd".repeat(32),
      }),
    );

    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "model-changed" });
  });

  it("refuses when this build's prompt or tool-surface digests no longer match", async () => {
    const r = rig();
    await readyGemma(r);
    r.setHost((_engine, hosted) =>
      fixtureHost({
        engines: hostedRouterEngines(hosted, { needle: "3.0.0" }),
        inferenceIdentity: { ...fixtureHost().inferenceIdentity, systemPromptSha256: "ef".repeat(32) },
      }),
    );

    const admission = await r.coordinator.admit("functiongemma");
    expect(admission).toMatchObject({ ok: false, code: "inference-contract" });
  });

  it("does not become ready when the slot changed while the model loaded", async () => {
    const r = rig();
    await activate(r, installed("functiongemma", { modelVersion: "0.1.0-exp.1", status: "experimental" }));
    const gate = hold();
    r.control.prepareHold = gate.wait;

    const pending = r.coordinator.prepare("functiongemma");
    await until(preparing(r));
    await r.slots.write("functiongemma", { active: null, previous: null, candidate: null });
    gate.open();

    expect(await pending).toMatchObject({ phase: "not-ready", code: "model-changed" });
  });
});

// ── other callers ────────────────────────────────────────────────────────────

describe("developer-screen session replacement", () => {
  it("refuses the next turn after any foreign load or init", async () => {
    const r = rig();
    await readyGemma(r);
    // The developer screen's Init in THIS runtime: the count moves at once, before
    // the native generation would.
    r.foreign.count += 1;

    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "foreign-mutation" });
    expect(r.coordinator.state().phase).toBe("not-ready");
  });

  it("does not become ready when another caller changed the host during preparation", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.control.after = () => {
      r.foreign.count += 1;
    };

    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "failed", code: "foreign-mutation" });
  });

  it("discards an answer that raced a foreign host change", async () => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");
    r.foreign.count += 1;

    expect(r.coordinator.settle(admission.ticket, answer(r))).toMatchObject({
      ok: false,
      code: "foreign-mutation",
    });
  });
});

describe("a new JS runtime", () => {
  it("does not adopt a host that already reports a prepared session", async () => {
    // What an earlier app process leaves behind. This runtime did not prepare it.
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.proc.respawn();
    Object.assign(r.proc, {
      engine: "functiongemma",
      modelLoaded: true,
      modelPath: GEMMA_PATH,
      initialized: true,
      sessionPrepared: true,
    });

    const admission = await r.coordinator.admit("functiongemma");

    expect(admission).toMatchObject({ ok: false, code: "not-prepared" });
    // Answered from memory: no IPC, no database read.
    expect(r.statusCalls()).toBe(0);
  });
});

// ── concurrency ──────────────────────────────────────────────────────────────

describe("concurrent preparation", () => {
  it("joins a second request for the same backend instead of preparing twice", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));

    const [a, b] = await Promise.all([
      r.coordinator.prepare("functiongemma"),
      r.coordinator.prepare("functiongemma"),
    ]);

    expect(a).toBe(b);
    expect(r.control.calls.filter((c) => c.startsWith("prepare"))).toHaveLength(1);
  });

  it("refuses turns while preparing, at once, without touching the host", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const gate = hold();
    r.control.prepareHold = gate.wait;

    const pending = r.coordinator.prepare("functiongemma");
    await until(preparing(r));
    const statusBefore = r.statusCalls();
    const admission = await r.coordinator.admit("functiongemma");

    expect(admission).toMatchObject({ ok: false, code: "preparing" });
    expect(r.statusCalls()).toBe(statusBefore);
    gate.open();
    expect((await pending).phase).toBe("ready");
  });

  it("never marks a superseded preparation ready, and reads nothing after it", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const gate = hold();
    r.control.prepareHold = gate.wait;

    const first = r.coordinator.prepare("functiongemma");
    await until(preparing(r));
    const statusBefore = r.statusCalls();
    r.coordinator.invalidate("invalidated", "the app went to the background");
    gate.open();

    expect(await first).toMatchObject({ phase: "not-ready", code: "superseded" });
    expect(r.statusCalls()).toBe(statusBefore);
    expect(r.coordinator.state()).toMatchObject({ phase: "not-ready", code: "invalidated" });
  });

  it("serializes a newer preparation behind the old one and keeps only the newer result", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const gate = hold();
    r.control.prepareHold = gate.wait;

    const first = r.coordinator.prepare("functiongemma");
    await until(preparing(r));
    r.coordinator.invalidate();
    const second = r.coordinator.prepare("functiongemma");
    r.control.prepareHold = null;
    gate.open();

    expect(await first).toMatchObject({ code: "superseded" });
    const state = await second;
    expect(state.phase).toBe("ready");
    // The second restarted the process itself and prepared it again.
    expect(r.control.calls).toEqual([
      "restart functiongemma",
      `prepare functiongemma ${GEMMA_PATH}`,
      "restart functiongemma",
      `prepare functiongemma ${GEMMA_PATH}`,
    ]);
    const ready = state as Extract<RouterSessionState, { phase: "ready" }>;
    expect(ready.session.routerPid).toBe(4101);
    expect(ready.session.execution.instanceId).toBe("instance-2");
    // Two attempts, two different request ids.
    expect(new Set(r.control.requests.map((q) => q.requestId)).size).toBe(2);
  });

  it("refuses a completion that was queued behind a newer preparation", async () => {
    // A turn admitted under the first session; on the native worker its completion
    // runs after the next preparation, so it carries the NEW generation.
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");
    const stale = answer(r);

    const next = await r.coordinator.prepare("functiongemma");
    expect(next.phase).toBe("ready");

    expect(r.coordinator.settle(admission.ticket, { ...stale, execution: r.proc.identity() })).toMatchObject({
      ok: false,
      code: "superseded",
    });
  });

  it("skips the native calls entirely for a preparation superseded before it started", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));

    const first = r.coordinator.prepare("functiongemma");
    r.coordinator.invalidate();

    expect(await first).toMatchObject({ code: "superseded" });
    expect(r.control.calls).toEqual([]);
  });

  it("does not let a preparation for another backend leave the first one's session behind", async () => {
    const r = rig();
    await readyGemma(r);
    await activate(r, installed("needle"));

    const state = await r.coordinator.prepare("needle3");
    expect(state.phase).toBe("ready");
    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "backend-changed" });
  });

  it("refuses an admission whose checks raced an invalidation", async () => {
    const r = rig();
    await readyGemma(r);
    const read = r.slots.read.bind(r.slots);
    r.slots.read = async (engine) => {
      r.coordinator.invalidate();
      return read(engine);
    };

    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "superseded" });
  });
});
