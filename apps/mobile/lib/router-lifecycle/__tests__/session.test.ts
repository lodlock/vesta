// The router session coordinator, against scripted ports.
//
// Every native boundary is a fake: the `:router` process is a small state machine
// that a restart gives a new pid, a load fills and an init marks initialized; the
// slot store is the in-memory one the lifecycle tests use. NOTHING here is a
// physical router run, and nothing here proves that a real FunctionGemma artifact
// loads on a phone — only that the coordinator refuses everything it must refuse
// and admits only what it prepared and can still observe.

import { ROUTER_ERRORS } from "../../router-spike/errors";
import { VESTA_APP_VERSION } from "../../build/app-version";
import { validateRouterManifest } from "../../router-model/manifest";
import type { InstalledRouterModel, RouterHost } from "../../router-model/types";
import type { PreferredRouterBackend } from "../../router/preference";
import { hostedRouterEngines, routerHostForThisBuild } from "../host";
import type { EngineStepResult, RouterEngineLoader } from "../ports";
import {
  createRouterSessionCoordinator,
  type RouterHostSnapshot,
  type RouterSessionCoordinator,
  type RouterSessionState,
} from "../session";
import { FakeSlotStore, host as fixtureHost, manifestDoc } from "./fixtures";

const GEMMA_PATH = "/files/router/functiongemma/models/0.1.0-exp.1/vesta-router-0.1.0-exp.1.litertlm";
const NEEDLE_PATH = "/files/router/needle/models/1.0.0/vesta-router-1.0.0.cact";

/** The `:router` process: restart respawns it, load and init change it. */
class FakeRouterProcess {
  pid: number | null = null;
  nextPid = 4100;
  engine: string | null = null;
  modelLoaded = false;
  modelPath: string | null = null;
  initialized = false;
  hostedEngines: string[] | null = ["needle", "functiongemma"];
  answers = true;

  respawn(): void {
    this.pid = this.nextPid++;
    this.engine = null;
    this.modelLoaded = false;
    this.modelPath = null;
    this.initialized = false;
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

const loading = (r: { loader: SessionLoader }) => () => r.loader.calls.some((c) => c.startsWith("load"));

/** The engine loader, driving the fake process, recording every call. */
class SessionLoader implements RouterEngineLoader {
  calls: string[] = [];
  restartThrows = false;
  loadResults: EngineStepResult[] = [];
  initResults: EngineStepResult[] = [];
  loadHold: Promise<void> | null = null;

  constructor(private readonly proc: FakeRouterProcess) {}

  async restart(engine: string): Promise<void> {
    this.calls.push(`restart ${engine}`);
    if (this.restartThrows) throw new Error("the router host would not rebind");
    this.proc.respawn();
  }

  async load(engine: string, path: string): Promise<EngineStepResult> {
    this.calls.push(`load ${engine} ${path}`);
    if (this.loadHold) await this.loadHold;
    const result = this.loadResults.shift() ?? { ok: true };
    if (result.ok) {
      this.proc.engine = engine;
      this.proc.modelLoaded = true;
      this.proc.modelPath = path;
    }
    return result;
  }

  async init(engine: string): Promise<EngineStepResult> {
    this.calls.push(`init ${engine}`);
    const result = this.initResults.shift() ?? { ok: true };
    if (result.ok) this.proc.initialized = true;
    return result;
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
  loader: SessionLoader;
  slots: FakeSlotStore;
  foreign: { count: number };
  statusCalls: () => number;
  setHost: (fn: (engine: string, hosted: readonly string[]) => RouterHost) => void;
  setSelected: (s: PreferredRouterBackend) => void;
}

function rig(options: { present?: boolean } = {}): Rig {
  const proc = new FakeRouterProcess();
  const loader = new SessionLoader(proc);
  const slots = new FakeSlotStore();
  const foreign = { count: 0 };
  let statusCalls = 0;
  let hostFn = (_engine: string, hosted: readonly string[]) =>
    fixtureHost({ engines: hostedRouterEngines(hosted, { needle: "3.0.0" }) });
  let selected: PreferredRouterBackend = { kind: "selected", id: "functiongemma" };
  const coordinator = createRouterSessionCoordinator({
    present: () => options.present ?? true,
    slots,
    loader,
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
    loader,
    slots,
    foreign,
    statusCalls: () => statusCalls,
    setHost: (fn) => {
      hostFn = fn;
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
  expect(state.phase).toBe("ready");
  return state as Extract<RouterSessionState, { phase: "ready" }>;
}

const codeOf = (s: RouterSessionState) => ("code" in s ? s.code : null);

// ── the one way to be ready ──────────────────────────────────────────────────

describe("a prepared FunctionGemma session", () => {
  it("restarts, loads the active slot's file, initializes, and records what it observed", async () => {
    const r = rig();
    const state = await readyGemma(r);

    expect(r.loader.calls).toEqual([
      "restart functiongemma",
      `load functiongemma ${GEMMA_PATH}`,
      "init functiongemma",
    ]);
    expect(state.session).toMatchObject({
      backend: "functiongemma",
      engine: "functiongemma",
      modelVersion: "0.1.0-exp.1",
      filePath: GEMMA_PATH,
      routerPid: 4100,
    });
    expect(state.session.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(state.session.systemPromptSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("admits a turn for its own backend and accepts the answer from its own process", async () => {
    const r = rig();
    await readyGemma(r);

    const admission = await r.coordinator.admit("functiongemma");
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(r.coordinator.settle(admission.ticket, { code: ROUTER_ERRORS.OK, routerPid: 4100 })).toEqual({
      ok: true,
    });
    expect(r.coordinator.state().phase).toBe("ready");
  });

  it("is prepared on this build's real host description when the manifest carries its contract", async () => {
    // The real host assembler and the real registry prompt — not the fixture
    // identity. A manifest whose inference contract is this build's own digests is
    // the only kind that can become ready here.
    const r = rig();
    const realHost = (engine: string, hosted: readonly string[]) =>
      routerHostForThisBuild({
        vestaVersion: VESTA_APP_VERSION,
        engines: hostedRouterEngines(hosted),
        inference: { engine },
      });
    r.setHost(realHost);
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
    r.loader.calls = [];

    const state = await r.coordinator.prepareSelected();
    expect(state.phase).toBe("ready");
    expect(r.loader.calls).toEqual([]);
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
    expect(r.loader.calls).toEqual([]);
  });

  it("cannot become ready on this build's real host description", async () => {
    // Needle carries no canonical prompt and no pinned runtime version in this
    // build, so its readiness fails on the contract screen before any host call.
    const r = rig();
    r.setHost((engine, hosted) =>
      routerHostForThisBuild({
        vestaVersion: VESTA_APP_VERSION,
        engines: hostedRouterEngines(hosted),
        inference: { engine },
      }),
    );
    await activate(r, installed("needle"));

    const state = await r.coordinator.prepare("needle3");

    expect(state.phase).toBe("not-ready");
    expect(["inference-contract", "incompatible"]).toContain(codeOf(state));
    expect(r.loader.calls).toEqual([]);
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
    expect(r.loader.calls).toEqual([]);
  });
});

// ── nothing installed, nothing trustworthy ───────────────────────────────────

describe("refusals before any host call", () => {
  it("reports no active artifact slot", async () => {
    const r = rig();
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "not-ready", code: "no-model-installed" });
    expect(r.loader.calls).toEqual([]);
  });

  it("refuses an unverified artifact", async () => {
    const r = rig();
    await activate(r, installed("functiongemma", {}, { artifactState: "unverified" }));
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "not-ready", code: "artifact-not-verified" });
    expect(r.loader.calls).toEqual([]);
  });

  it("refuses an incompatible artifact", async () => {
    const r = rig();
    await activate(r, installed("functiongemma", { requiredRouterProtocolVersion: 99 }));
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "not-ready", code: "incompatible" });
    expect(r.loader.calls).toEqual([]);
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
    expect(r.loader.calls).toEqual([]);
  });

  it("is unavailable, not merely not ready, in a build without a router module", async () => {
    const r = rig({ present: false });
    await activate(r, installed("functiongemma"));
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "unavailable", code: "runtime-unavailable" });
    expect(r.loader.calls).toEqual([]);
  });

  it("is unavailable when the host does not host the engine", async () => {
    const r = rig();
    r.proc.hostedEngines = ["needle"];
    await activate(r, installed("functiongemma"));
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "unavailable", code: "runtime-unavailable" });
  });
});

// ── steps that fail ──────────────────────────────────────────────────────────

describe("a preparation that fails part way", () => {
  it.each([
    ["bind-failed", (r: Rig): void => {
      r.loader.restartThrows = true;
    }],
    ["load-failed", (r: Rig): void => {
      r.loader.loadResults.push({ ok: false, error: "the LiteRT-LM engine could not open it" });
    }],
    ["init-failed", (r: Rig): void => {
      r.loader.initResults.push({ ok: false, error: "the schema document did not parse" });
    }],
  ] as const)("is failed with %s and serves nothing", async (code, breakIt) => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    breakIt(r);

    const state = await r.coordinator.prepare("functiongemma");

    expect(state).toMatchObject({ phase: "failed", code });
    expect((await r.coordinator.admit("functiongemma")).ok).toBe(false);
  });

  it("is failed when the host reports a state the session did not produce", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.loader.initResults.push({ ok: true });
    const init = r.loader.init.bind(r.loader);
    r.loader.init = async (engine) => {
      const result = await init(engine);
      r.proc.initialized = false;
      return result;
    };

    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "failed", code: "host-state-mismatch" });
  });
});

// ── runtime identity ─────────────────────────────────────────────────────────

describe("missing or invalid runtime identity", () => {
  it.each([null, 0, -3, 12.5])("does not become ready when the host reports pid %p", async (pid) => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const init = r.loader.init.bind(r.loader);
    r.loader.init = async (engine) => {
      const result = await init(engine);
      r.proc.pid = pid;
      return result;
    };

    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "failed", code: "runtime-identity-missing" });
  });

  it("is failed when the host stops answering status after init", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const init = r.loader.init.bind(r.loader);
    r.loader.init = async (engine) => {
      const result = await init(engine);
      r.proc.answers = false;
      return result;
    };
    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "failed", code: "status-unavailable" });
  });

  it("discards a successful answer that reports no pid", async () => {
    const r = rig();
    await readyGemma(r);
    const admission = await r.coordinator.admit("functiongemma");
    if (!admission.ok) throw new Error("expected admission");

    const settled = r.coordinator.settle(admission.ticket, { code: ROUTER_ERRORS.OK, routerPid: null });

    expect(settled).toMatchObject({ ok: false, code: "runtime-identity-missing" });
    expect(r.coordinator.state().phase).toBe("not-ready");
  });
});

// ── process death ────────────────────────────────────────────────────────────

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

    const settled = r.coordinator.settle(admission.ticket, { code: ROUTER_ERRORS.OK, routerPid: 5200 });

    expect(settled).toMatchObject({ ok: false, code: "process-changed" });
    expect(r.coordinator.state()).toMatchObject({ phase: "not-ready", code: "process-changed" });
  });

  it.each([ROUTER_ERRORS.SERVICE_DIED, ROUTER_ERRORS.NOT_LOADED, ROUTER_ERRORS.NOT_INITIALIZED])(
    "lets a %s answer through as the error it is, and drops the session",
    async (code) => {
      const r = rig();
      await readyGemma(r);
      const admission = await r.coordinator.admit("functiongemma");
      if (!admission.ok) throw new Error("expected admission");

      expect(r.coordinator.settle(admission.ticket, { code, routerPid: null })).toEqual({ ok: true });
      expect(r.coordinator.state().phase).toBe("not-ready");
    },
  );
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
    const load = r.loader.load.bind(r.loader);
    r.loader.load = async (engine, path) => {
      const result = await load(engine, path);
      await r.slots.write("functiongemma", { active: null, previous: null, candidate: null });
      return result;
    };

    const state = await r.coordinator.prepare("functiongemma");
    expect(state).toMatchObject({ phase: "not-ready", code: "model-changed" });
  });
});

// ── other callers ────────────────────────────────────────────────────────────

describe("developer-screen session replacement", () => {
  it("refuses the next turn after any foreign load or init", async () => {
    const r = rig();
    await readyGemma(r);
    // The developer screen's Init: same pid, same path, initialized — with the
    // spike surface. Only the count can tell.
    r.foreign.count += 1;

    expect(await r.coordinator.admit("functiongemma")).toMatchObject({ ok: false, code: "foreign-mutation" });
    expect(r.coordinator.state().phase).toBe("not-ready");
  });

  it("does not become ready when another caller changed the host during preparation", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const init = r.loader.init.bind(r.loader);
    r.loader.init = async (engine) => {
      r.foreign.count += 1;
      return init(engine);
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

    expect(r.coordinator.settle(admission.ticket, { code: ROUTER_ERRORS.OK, routerPid: 4100 })).toMatchObject({
      ok: false,
      code: "foreign-mutation",
    });
  });
});

describe("a new JS runtime", () => {
  it("does not adopt a host that already reports a loaded, initialized model", async () => {
    // What the developer screen leaves behind, or an earlier app process. Nothing
    // here can tell which prompt it was initialized with.
    const r = rig();
    await activate(r, installed("functiongemma"));
    r.proc.pid = 3999;
    r.proc.engine = "functiongemma";
    r.proc.modelLoaded = true;
    r.proc.modelPath = GEMMA_PATH;
    r.proc.initialized = true;

    const admission = await r.coordinator.admit("functiongemma");

    expect(admission).toMatchObject({ ok: false, code: "not-prepared" });
    // Answered from memory: no IPC, no database read.
    expect(r.statusCalls()).toBe(0);
  });
});

// ── concurrency ──────────────────────────────────────────────────────────────

describe("concurrent preparation", () => {
  it("joins a second request for the same backend instead of loading twice", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));

    const [a, b] = await Promise.all([
      r.coordinator.prepare("functiongemma"),
      r.coordinator.prepare("functiongemma"),
    ]);

    expect(a).toBe(b);
    expect(r.loader.calls.filter((c) => c.startsWith("load"))).toHaveLength(1);
  });

  it("refuses turns while preparing, at once, without touching the host", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const gate = hold();
    r.loader.loadHold = gate.wait;

    const pending = r.coordinator.prepare("functiongemma");
    await until(loading(r));
    const statusBefore = r.statusCalls();
    const admission = await r.coordinator.admit("functiongemma");

    expect(admission).toMatchObject({ ok: false, code: "preparing" });
    expect(r.statusCalls()).toBe(statusBefore);
    gate.open();
    expect((await pending).phase).toBe("ready");
  });

  it("never marks a superseded preparation ready, and stops its native calls", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const gate = hold();
    r.loader.loadHold = gate.wait;

    const first = r.coordinator.prepare("functiongemma");
    await until(loading(r));
    r.coordinator.invalidate("invalidated", "the app went to the background");
    gate.open();

    expect(await first).toMatchObject({ phase: "not-ready", code: "superseded" });
    expect(r.loader.calls).not.toContain("init functiongemma");
    expect(r.coordinator.state()).toMatchObject({ phase: "not-ready", code: "invalidated" });
  });

  it("serializes a newer preparation behind the old one and keeps only the newer result", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));
    const gate = hold();
    r.loader.loadHold = gate.wait;

    const first = r.coordinator.prepare("functiongemma");
    await until(loading(r));
    r.coordinator.invalidate();
    const second = r.coordinator.prepare("functiongemma");
    r.loader.loadHold = null;
    gate.open();

    expect(await first).toMatchObject({ code: "superseded" });
    const state = await second;
    expect(state.phase).toBe("ready");
    // The first never reached init; the second restarted the process itself.
    expect(r.loader.calls).toEqual([
      "restart functiongemma",
      `load functiongemma ${GEMMA_PATH}`,
      "restart functiongemma",
      `load functiongemma ${GEMMA_PATH}`,
      "init functiongemma",
    ]);
    expect((state as Extract<RouterSessionState, { phase: "ready" }>).session.routerPid).toBe(4101);
  });

  it("skips the native calls entirely for a preparation superseded before it started", async () => {
    const r = rig();
    await activate(r, installed("functiongemma"));

    const first = r.coordinator.prepare("functiongemma");
    r.coordinator.invalidate();

    expect(await first).toMatchObject({ code: "superseded" });
    expect(r.loader.calls).toEqual([]);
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
