// The transport's half of host-control v1: the session capability, the atomic
// preparation call, and the version fields it reads off status. The native module
// is a mock; nothing here is a physical router run.

/* eslint-disable @typescript-eslint/no-require-imports -- the transport is required after its native mock is set */

import type { RouterPrepareSessionRequest } from "../../router/host-control";

let mockModule: Record<string, jest.Mock> | undefined;
jest.mock("react-native", () => ({
  Platform: { OS: "android" },
  NativeModules: {
    get LodnarbRouterModule() {
      return mockModule;
    },
  },
}));

type Transport = typeof import("../router-spike");

function load(module: Record<string, jest.Mock> | undefined): Transport {
  mockModule = module;
  let transport!: Transport;
  jest.isolateModules(() => {
    transport = require("../router-spike") as Transport;
  });
  return transport;
}

const REQUEST: RouterPrepareSessionRequest = {
  hostControlVersion: 1,
  requestId: "prepare-1-1",
  engine: "functiongemma",
  artifact: { path: "/data/user/0/com.postcog.lodnarb/files/router/functiongemma/models/1/x.litertlm", sha256: "a".repeat(64), sizeBytes: 10 },
  contract: { systemPromptSha256: "b".repeat(64), toolSurfaceSha256: "c".repeat(64) },
  manifestContract: { systemPromptSha256: "b".repeat(64), toolSurfaceSha256: "c".repeat(64) },
  systemPrompt: "p",
  toolsJson: "[]",
};

const ok = (extra: Record<string, unknown> = {}) => JSON.stringify({ code: "OK", ...extra });

describe("the session capability", () => {
  it("is handed out once per JS runtime", () => {
    const t = load({});
    const capability = t.claimRouterSessionCapability();
    expect(capability).toBeDefined();
    expect(() => t.claimRouterSessionCapability()).toThrow(/already claimed/);
  });

  it("does not count the session's own restart as a foreign mutation; everything else counts", async () => {
    const module = { killRouter: jest.fn(async () => ok()), bind: jest.fn(async () => ok()), loadModel: jest.fn(async () => ok()) };
    const t = load(module);
    const session = t.claimRouterSessionCapability();

    await t.killRouter(session);
    await t.bindRouter(session);
    expect(t.routerForeignMutationCount()).toBe(0);

    await t.bindRouter();
    await t.loadRouterModel("functiongemma", "/x");
    expect(t.routerForeignMutationCount()).toBe(2);
  });

  it("is recognised by identity, so a look-alike counts as foreign", async () => {
    const t = load({ bind: jest.fn(async () => ok()) });
    t.claimRouterSessionCapability();
    await t.bindRouter(Object.freeze({}) as never);
    await t.bindRouter("session" as never);
    expect(t.routerForeignMutationCount()).toBe(2);
  });
});

describe("prepareRouterSession", () => {
  it("refuses to run without the session capability", () => {
    const t = load({ prepareSession: jest.fn() });
    t.claimRouterSessionCapability();
    expect(() => t.prepareRouterSession(REQUEST, {} as never)).toThrow(/session capability/);
  });

  it("sends the request as one JSON document and returns the host's envelope", async () => {
    const prepareSession = jest.fn(async () => ok({ requestId: "prepare-1-1", hostControl: { version: 1 } }));
    const t = load({ prepareSession });
    const session = t.claimRouterSessionCapability();

    const reply = await t.prepareRouterSession(REQUEST, session);

    expect(prepareSession).toHaveBeenCalledTimes(1);
    expect(JSON.parse((prepareSession.mock.calls[0] as unknown as [string])[0])).toEqual(REQUEST);
    expect(reply).toMatchObject({ code: "OK", requestId: "prepare-1-1" });
    expect(t.routerForeignMutationCount()).toBe(0);
  });

  it("answers ERR_HOST_CONTROL_UNSUPPORTED on a native build without the method, and calls no load or init", async () => {
    const loadModel = jest.fn();
    const initRouter = jest.fn();
    const t = load({ loadModel, initRouter });
    const session = t.claimRouterSessionCapability();

    expect(t.routerHostControlPresent()).toBe(false);
    expect(await t.prepareRouterSession(REQUEST, session)).toMatchObject({ code: "ERR_HOST_CONTROL_UNSUPPORTED" });
    expect(loadModel).not.toHaveBeenCalled();
    expect(initRouter).not.toHaveBeenCalled();
  });

  it("keeps a native rejection's code", async () => {
    const t = load({
      prepareSession: jest.fn(async () => {
        throw Object.assign(new Error("router is not bound"), { code: "ERR_SERVICE_UNAVAILABLE" });
      }),
    });
    const session = t.claimRouterSessionCapability();
    expect(await t.prepareRouterSession(REQUEST, session)).toMatchObject({ code: "ERR_SERVICE_UNAVAILABLE" });
  });
});

describe("routerStatus host-control fields", () => {
  it("reads the client's version and passes the service identity through untouched", async () => {
    const hostControl = { version: 1, instanceId: "i" };
    const t = load({
      status: jest.fn(async () =>
        JSON.stringify({ hostControlVersion: 1, router: { pid: 4100, hostControl }, hostedEngines: ["functiongemma"] }),
      ),
    });
    const status = await t.routerStatus();
    expect(status?.hostControlVersion).toBe(1);
    expect(status?.router?.hostControl).toEqual(hostControl);
  });

  it("reports a missing version as null, never as 1", async () => {
    const t = load({ status: jest.fn(async () => JSON.stringify({ router: null })) });
    expect((await t.routerStatus())?.hostControlVersion).toBeNull();
  });
});
