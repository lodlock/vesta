// The persisted choice, and what happens to a stored value that stops meaning
// anything.

import { getConfig, setConfig } from "../../storage/database";
import { DEFAULT_ROUTER_BACKEND } from "../registry";
import {
  getPreferredRouterBackend,
  normalizePreferredRouterBackend,
  setPreferredRouterBackend,
} from "../preference";

jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async () => null),
  setConfig: jest.fn(async () => {}),
}));

const mockGet = getConfig as jest.MockedFunction<typeof getConfig>;
const mockSet = setConfig as jest.MockedFunction<typeof setConfig>;

beforeEach(() => {
  jest.clearAllMocks();
  mockGet.mockResolvedValue(null);
});

describe("normalization", () => {
  it("keeps a value this build knows", () => {
    expect(normalizePreferredRouterBackend("needle3")).toBe("needle3");
    expect(normalizePreferredRouterBackend("functiongemma")).toBe("functiongemma");
  });

  it("falls back for a backend that no longer exists", () => {
    // A preference outlives the code that wrote it. The honest answer for an id
    // this build cannot serve is the default — not a crash, and not an attempt to
    // route to something that is not in the registry.
    expect(normalizePreferredRouterBackend("needle2")).toBe(DEFAULT_ROUTER_BACKEND);
  });

  it("falls back for every shape that is not an id at all", () => {
    for (const raw of [null, undefined, "", 0, 1, {}, [], "NEEDLE3", " needle3 "]) {
      expect(normalizePreferredRouterBackend(raw)).toBe(DEFAULT_ROUTER_BACKEND);
    }
  });
});

describe("reading", () => {
  it("returns the default when nothing has been chosen", async () => {
    await expect(getPreferredRouterBackend()).resolves.toBe(DEFAULT_ROUTER_BACKEND);
  });

  it("returns what was chosen", async () => {
    mockGet.mockResolvedValue("functiongemma");
    await expect(getPreferredRouterBackend()).resolves.toBe("functiongemma");
  });

  it("reads on every call rather than caching", async () => {
    // What makes the setting live: a user who changes backend is answered by the
    // next request, not by whatever was read when the session started.
    mockGet.mockResolvedValueOnce("needle3").mockResolvedValueOnce("functiongemma");
    await expect(getPreferredRouterBackend()).resolves.toBe("needle3");
    await expect(getPreferredRouterBackend()).resolves.toBe("functiongemma");
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("survives a failing database read", async () => {
    // Routing is not the place to surface a storage fault, and a broken read must
    // not stop a request being routed by the backend that has always been there.
    mockGet.mockRejectedValue(new Error("database is locked"));
    await expect(getPreferredRouterBackend()).resolves.toBe(DEFAULT_ROUTER_BACKEND);
  });
});

describe("writing", () => {
  it("stores the id under a key named for the concept", async () => {
    // Not named after a backend: choosing FunctionGemma must not write a row
    // called after Needle.
    await setPreferredRouterBackend("functiongemma");
    expect(mockSet).toHaveBeenCalledWith("preferred_router", "functiongemma");
  });

  it("round-trips", async () => {
    await setPreferredRouterBackend("functiongemma");
    mockGet.mockResolvedValue(mockSet.mock.calls[0][1]);
    await expect(getPreferredRouterBackend()).resolves.toBe("functiongemma");
  });
});
