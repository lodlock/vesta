// The persisted choice, and what happens to a stored value that stops meaning
// anything.
//
// THE DISTINCTION THIS FILE NOW ENFORCES
//
// It used to assert that anything which is not a known backend id becomes the
// default. That collapsed two different situations into one answer, and the
// collapse was a silent migration:
//
//   NOTHING STORED          the user never chose. The default is the only
//                           sensible answer.
//   A STORED ID THIS BUILD  the user DID choose, and this build cannot honour
//   DOES NOT HAVE           it. Answering `needle3` ends the experiment without
//                           telling anyone, and attributes the next turn to a
//                           backend nobody picked.
//
// So the resolution is three-way, and the assertions below are about keeping
// those two apart. A failing READ is deliberately filed with the first group:
// a storage fault is not evidence that the user chose anything.

import { getConfig, setConfig } from "../../storage/database";
import { DEFAULT_ROUTER_BACKEND } from "../registry";
import {
  getPreferredRouterBackend,
  normalizePreferredRouterBackend,
  resolvePreferredRouterBackend,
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

describe("resolution — a choice, an absence, and a stale choice", () => {
  it("keeps a value this build knows", () => {
    expect(resolvePreferredRouterBackend("needle3")).toEqual({
      kind: "selected",
      id: "needle3",
    });
    expect(resolvePreferredRouterBackend("functiongemma")).toEqual({
      kind: "selected",
      id: "functiongemma",
    });
  });

  it.each([null, undefined, "", "   "])("reports %p as unset, with the default", (raw) => {
    // Genuine absence only. These are the shapes a key that was never written
    // takes, and the default is the right and only answer for them.
    expect(resolvePreferredRouterBackend(raw)).toEqual({
      kind: "unset",
      id: DEFAULT_ROUTER_BACKEND,
    });
  });

  it("reports a backend that no longer exists as UNKNOWN, not as the default", () => {
    // The silent-migration case. A preference outlives the code that wrote it,
    // and `needle2` was a choice — answering `needle3` would quietly replace it.
    expect(resolvePreferredRouterBackend("needle2")).toEqual({
      kind: "unknown",
      stored: "needle2",
    });
  });

  it.each([0, 1, {}, [], "NEEDLE3", " needle3 "])(
    "reports %p as unknown rather than as a choice or an absence",
    (raw) => {
      // Note `"NEEDLE3"` and `" needle3 "`: NOT normalized into a match. A
      // stored value is compared exactly, because repairing it here would mean
      // guessing which backend a user meant from a string this build did not
      // write.
      const resolved = resolvePreferredRouterBackend(raw);
      expect(resolved.kind).toBe("unknown");
    },
  );

  it("carries the stored string so a refusal can name it", () => {
    const resolved = resolvePreferredRouterBackend("needle4");
    expect(resolved.kind === "unknown" && resolved.stored).toBe("needle4");
  });
});

describe("the convenience accessor reports unknown as null", () => {
  it("gives the id for a selection and for an absence", () => {
    expect(normalizePreferredRouterBackend("functiongemma")).toBe("functiongemma");
    expect(normalizePreferredRouterBackend(null)).toBe(DEFAULT_ROUTER_BACKEND);
  });

  it("gives null for a stale choice rather than the default", () => {
    // Null, so a caller cannot route an unhonourable choice to Needle by
    // reaching for the convenient accessor.
    expect(normalizePreferredRouterBackend("needle2")).toBeNull();
  });
});

describe("reading", () => {
  it("returns the default, as unset, when nothing has been chosen", async () => {
    await expect(getPreferredRouterBackend()).resolves.toEqual({
      kind: "unset",
      id: DEFAULT_ROUTER_BACKEND,
    });
  });

  it("returns what was chosen", async () => {
    mockGet.mockResolvedValue("functiongemma");
    await expect(getPreferredRouterBackend()).resolves.toEqual({
      kind: "selected",
      id: "functiongemma",
    });
  });

  it("reads on every call rather than caching", async () => {
    // What makes the setting live: a user who changes backend is answered by the
    // next request, not by whatever was read when the session started.
    mockGet.mockResolvedValueOnce("needle3").mockResolvedValueOnce("functiongemma");
    await expect(getPreferredRouterBackend()).resolves.toMatchObject({ id: "needle3" });
    await expect(getPreferredRouterBackend()).resolves.toMatchObject({ id: "functiongemma" });
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("files a failing database read as UNSET, not as a stale choice", async () => {
    // Routing is not the place to surface a storage fault, and a broken read is
    // not evidence that the user chose anything — so it must not fail closed into
    // "unknown" and stop the lane working for someone who never chose.
    mockGet.mockRejectedValue(new Error("database is locked"));
    await expect(getPreferredRouterBackend()).resolves.toEqual({
      kind: "unset",
      id: DEFAULT_ROUTER_BACKEND,
    });
  });

  it("never writes while reading", async () => {
    // A stale choice is reported, not repaired: a build that dropped a backend
    // may be a downgrade, and overwriting would lose a preference the next build
    // could honour again.
    mockGet.mockResolvedValue("needle2");
    await getPreferredRouterBackend();
    expect(mockSet).not.toHaveBeenCalled();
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
    await expect(getPreferredRouterBackend()).resolves.toEqual({
      kind: "selected",
      id: "functiongemma",
    });
  });
});
