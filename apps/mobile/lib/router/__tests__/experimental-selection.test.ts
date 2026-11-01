// Selecting the experimental backend, and what must not happen when it will not
// run.
//
// Promoting FunctionGemma to an experimental deployment makes one failure mode
// newly reachable: a user selects it, the host cannot run it, and the turn is
// answered by Needle under FunctionGemma's name. Nothing would look wrong. The
// chat answer would be fine, the diagnostics row would say `functiongemma`, and
// an eval or a bug report built on either would be measuring the other engine.
//
// `lib/router/types.ts` states the rule — "selecting an unavailable backend is a
// legitimate state that reports itself, not a silent redirection" — and
// `decide.test.ts` covers the shape of an `unavailable` decision. What is pinned
// here is the part that is about SELECTION:
//
//   1. the stored choice is honoured, so an experimental selection is not quietly
//      migrated back to the default;
//   2. an unavailable selection is reported AS that selection, and the other
//      backend's host is never asked;
//   3. the other backend keeps working, on the same host, in the same session;
//   4. Needle is still the default and is still the non-experimental lane.
//
// The transport is mocked, so "the other backend's host was never asked" is an
// assertion about call counts rather than a hope.

import { completeRouter, isRouterAvailable, routerStatus } from "../../native/router-spike";
import { getConfig, setConfig } from "../../storage/database";
import { DEFAULT_ROUTER_BACKEND, routerBackendDescriptor } from "../registry";
import { getPreferredRouterBackend, setPreferredRouterBackend } from "../preference";
import { routeRequest } from "../route";
import { admitEverySession } from "./session-fixtures";
import type { RouterTemporalContext } from "../types";

jest.mock("../../native/router-spike", () => ({
  isRouterAvailable: jest.fn(() => true),
  routerStatus: jest.fn(),
  completeRouter: jest.fn(),
}));

jest.mock("../../storage/database", () => {
  const rows = new Map<string, string>();
  return {
    getConfig: jest.fn(async (key: string) => rows.get(key) ?? null),
    setConfig: jest.fn(async (key: string, value: string) => void rows.set(key, value)),
    __rows: rows,
  };
});

const mockAvailable = isRouterAvailable as jest.MockedFunction<typeof isRouterAvailable>;
const mockStatus = routerStatus as jest.MockedFunction<typeof routerStatus>;
const mockComplete = completeRouter as jest.MockedFunction<typeof completeRouter>;
const rows = (jest.requireMock("../../storage/database") as { __rows: Map<string, string> }).__rows;

const TEMPORAL: RouterTemporalContext = {
  referenceTime: "2026-09-15T10:00:00+02:00",
  timeZone: "Europe/Rome",
};

/**
 * A real action, so nothing below passes merely because it was classified chat —
 * and a NON-temporal one, so the temporal screen is not part of what is being
 * asserted. These tests are about which backend answered, not about the rules.
 */
const TEXT = "Take me to the station.";
const CALL = { tool: "navigate_to", parameters: { destination: "the station" } };

/** What each host puts on the wire for an accepted call. */
const needleReply = {
  code: "OK",
  engine: "needle",
  // Needle returns `raw` — the documented compatibility exception, not the
  // pattern. See `lib/router/backends/needle3.ts`.
  raw: JSON.stringify({
    type: "function_calls",
    function_calls: [{ name: CALL.tool, arguments: CALL.parameters }],
  }),
};
const gemmaReply = {
  code: "OK",
  engine: "functiongemma",
  // FunctionGemma normalizes in the HOST and returns `decision`.
  decision: { calls: [CALL] },
};

/** Which engines the `:router` process reports hosting. */
function hostHosts(...engines: string[]) {
  mockAvailable.mockReturnValue(true);
  mockStatus.mockResolvedValue({
    hostedEngines: engines,
    engine: null,
    protocolVersion: 3,
  } as never);
}

beforeEach(() => {
  // Downstream of the session gate; see session-fixtures.ts.
  admitEverySession();
  jest.clearAllMocks();
  rows.clear();
  mockComplete.mockResolvedValue(needleReply as never);
});

describe("the stored choice is honoured", () => {
  it("defaults to Needle when nothing has been chosen", async () => {
    // `unset`, not `selected`: the two are kept apart precisely so that a stored
    // id this build cannot honour is not answered by the default.
    await expect(getPreferredRouterBackend()).resolves.toEqual({
      kind: "unset",
      id: "needle3",
    });
    expect(DEFAULT_ROUTER_BACKEND).toBe("needle3");
  });

  it("keeps an explicit FunctionGemma selection across reads", async () => {
    await setPreferredRouterBackend("functiongemma");

    // Read live on every request rather than cached, so this is also the value
    // the next turn routes with.
    for (let i = 0; i < 2; i += 1) {
      await expect(getPreferredRouterBackend()).resolves.toEqual({
        kind: "selected",
        id: "functiongemma",
      });
    }
  });

  it("reports a stored id this build does not carry as unknown, not as Needle", async () => {
    // The silent-migration path. A build that dropped a backend leaves its id in
    // the database, and answering `needle3` there would end the experiment without
    // telling anyone and attribute the next turn to a backend nobody picked.
    rows.set("preferred_router", "needle4");

    const preference = await getPreferredRouterBackend();

    expect(preference).toEqual({ kind: "unknown", stored: "needle4" });
    expect(JSON.stringify(preference)).not.toContain("needle3");
  });

  it("treats an empty stored row as unset rather than as a stale choice", async () => {
    // A row holding nothing is not a choice. Reporting it as `unknown` would make
    // the lane refuse to route for a user who never chose anything.
    for (const stored of ["", "   "]) {
      rows.set("preferred_router", stored);
      await expect(getPreferredRouterBackend()).resolves.toEqual({
        kind: "unset",
        id: "needle3",
      });
    }
  });

  it("never rewrites the stored row to repair it", async () => {
    rows.set("preferred_router", "needle4");
    (setConfig as jest.Mock).mockClear();

    await getPreferredRouterBackend();
    await routeRequest({ text: TEXT, temporal: TEMPORAL });

    // A build that dropped a backend may be a downgrade. Overwriting the choice
    // would lose a preference the next build could honour again.
    expect(setConfig).not.toHaveBeenCalled();
    expect(rows.get("preferred_router")).toBe("needle4");
  });

  it("escalates rather than routing a stored backend this build does not carry", async () => {
    hostHosts("needle", "functiongemma");
    rows.set("preferred_router", "needle4");

    const decision = await routeRequest({ text: TEXT, temporal: TEMPORAL });

    expect(decision.outcome).toBe("unavailable");
    expect(decision.reason).toContain("needle4");
    // The host is never asked, even though it hosts both engines and would have
    // answered. That is the whole point: nothing runs under the wrong name.
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it("marks the default id on an unknown-choice decision as a placeholder, and only there", async () => {
    // `decide` needs some backend id, so the decision carries the default — and says so, by
    // type, so a record of it does not name Needle as the user's selection.
    hostHosts("needle", "functiongemma");
    rows.set("preferred_router", "needle4");
    await expect(routeRequest({ text: TEXT, temporal: TEMPORAL })).resolves.toMatchObject({
      backend: DEFAULT_ROUTER_BACKEND,
      backendPlaceholder: true,
    });

    for (const id of ["needle3", "functiongemma"] as const) {
      await setPreferredRouterBackend(id);
      const decision = await routeRequest({ text: TEXT, temporal: TEMPORAL });
      expect(decision.backend).toBe(id);
      expect(decision).not.toHaveProperty("backendPlaceholder");
    }
  });

  it("does not migrate an experimental selection when its host cannot run it", async () => {
    hostHosts("needle");
    await setPreferredRouterBackend("functiongemma");

    // Count the writes the ROUTING did, not the one the test did to set up.
    const writesBefore = (setConfig as jest.Mock).mock.calls.length;

    const decision = await routeRequest({ text: TEXT, temporal: TEMPORAL });

    expect(decision.outcome).toBe("unavailable");
    // The one that matters: the preference is still what the user set. A lane
    // that "helpfully" wrote the default back would silently end the experiment,
    // and the user would have no way to tell it had been ended for them.
    await expect(getPreferredRouterBackend()).resolves.toEqual({
      kind: "selected",
      id: "functiongemma",
    });
    expect((setConfig as jest.Mock).mock.calls.length).toBe(writesBefore);
  });

  it("reads the preference on every request rather than at startup", async () => {
    hostHosts("needle", "functiongemma");
    await routeRequest({ text: TEXT, temporal: TEMPORAL });
    await routeRequest({ text: TEXT, temporal: TEMPORAL });

    // Two routed requests, two reads of the key. A cached preference would make
    // the Settings control and the thing it controls disagree for the session.
    const reads = (getConfig as jest.Mock).mock.calls.filter(
      ([key]) => key === "preferred_router",
    );
    expect(reads.length).toBe(2);
  });
});

describe("an unavailable experimental selection reports itself", () => {
  beforeEach(() => {
    hostHosts("needle");
  });

  it("is attributed to FunctionGemma, not to the backend that could have run", async () => {
    await setPreferredRouterBackend("functiongemma");

    const decision = await routeRequest({ text: TEXT, temporal: TEMPORAL });

    expect(decision.outcome).toBe("unavailable");
    expect(decision.backend).toBe("functiongemma");
    expect(decision.diagnostics.backend).toBe("functiongemma");
    expect(decision.diagnostics.backendLabel).toBe("FunctionGemma");
    expect(decision.call).toBeNull();
  });

  it("never asks the host to complete anything", async () => {
    await setPreferredRouterBackend("functiongemma");

    await routeRequest({ text: TEXT, temporal: TEMPORAL });

    // Not "it asked and the answer was discarded" — it never asked. A completion
    // through the other engine is the shape of the bug this whole rule exists to
    // prevent.
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it("says which engine is missing, so the fix is findable", async () => {
    await setPreferredRouterBackend("functiongemma");

    const decision = await routeRequest({ text: TEXT, temporal: TEMPORAL });

    expect(decision.reason).toContain("functiongemma");
  });

  it("leaves Needle working on the same host, in the same session", async () => {
    await setPreferredRouterBackend("functiongemma");
    const refused = await routeRequest({ text: TEXT, temporal: TEMPORAL });

    await setPreferredRouterBackend("needle3");
    const acted = await routeRequest({ text: TEXT, temporal: TEMPORAL });

    expect(refused.outcome).toBe("unavailable");
    expect(acted.outcome).toBe("act");
    expect(acted.backend).toBe("needle3");
    expect(acted.call).toEqual(CALL);
  });
});

describe("the reverse independence", () => {
  it("routes FunctionGemma on a host that runs only FunctionGemma", async () => {
    // A missing Needle must not take the experimental lane down with it. The two
    // availabilities are per engine, not one flag.
    hostHosts("functiongemma");
    mockComplete.mockResolvedValue(gemmaReply as never);
    await setPreferredRouterBackend("functiongemma");

    const decision = await routeRequest({ text: TEXT, temporal: TEMPORAL });

    expect(decision.outcome).toBe("act");
    expect(decision.backend).toBe("functiongemma");
    expect(decision.diagnostics.engine).toBe("functiongemma");
  });

  it("reports Needle unavailable on that host rather than borrowing the other engine", async () => {
    hostHosts("functiongemma");
    await setPreferredRouterBackend("needle3");

    const decision = await routeRequest({ text: TEXT, temporal: TEMPORAL });

    expect(decision.outcome).toBe("unavailable");
    expect(decision.backend).toBe("needle3");
    expect(mockComplete).not.toHaveBeenCalled();
  });
});

describe("experimental is a field, not a sentence", () => {
  it("marks FunctionGemma experimental and the default lane not", () => {
    expect(routerBackendDescriptor("functiongemma")?.experimental).toBe(true);
    expect(routerBackendDescriptor("needle3")?.experimental).toBe(false);
  });

  it("keeps the default off the experimental lane", () => {
    // If this ever flips, FunctionGemma has become the default — which is a
    // decision, not a refactor.
    expect(routerBackendDescriptor(DEFAULT_ROUTER_BACKEND)?.experimental).toBe(false);
  });

  it("still describes neither backend as the better one", () => {
    // `experimental` is a deployment fact. It must not become the place a quality
    // claim is smuggled in, which the registry's own prose forbids.
    for (const id of ["needle3", "functiongemma"] as const) {
      const description = routerBackendDescriptor(id)!.description.toLowerCase();
      for (const word of ["better", "recommended", "preferred", "faster", "best"]) {
        expect(description).not.toContain(word);
      }
    }
  });
});
