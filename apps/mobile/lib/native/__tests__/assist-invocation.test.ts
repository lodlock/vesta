// The TypeScript side of the native invocation ownership bridge: the owner token propagates
// from consumeAssistRequest, outcomes are passed through as the closed set the store relies
// on, and anything malformed or missing fails closed ("unavailable", null) rather than
// pretending an Activity was closed or handed over.

jest.mock("react-native", () => {
  const listeners: Record<string, ((payload: unknown) => void)[]> = {};
  return {
    Platform: { OS: "android" },
    NativeModules: {
      SystemActionsModule: {
        consumeAssistRequest: jest.fn(),
        finishAssistInvocation: jest.fn(),
        transferAssistInvocation: jest.fn(),
        getAssistLaunch: jest.fn(),
      },
    },
    BackHandler: { exitApp: jest.fn() },
    __listeners: listeners,
    NativeEventEmitter: jest.fn().mockImplementation(() => ({
      addListener: (name: string, fn: (payload: unknown) => void) => {
        (listeners[name] ??= []).push(fn);
        return { remove: () => (listeners[name] = listeners[name].filter((f) => f !== fn)) };
      },
    })),
  };
});

import {
  consumeAssistRequest,
  finishAssistInvocation,
  transferAssistInvocation,
  getAssistLaunch,
  onAssistUserLeave,
} from "../assist";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const RN = require("react-native");
const mockModule = RN.NativeModules.SystemActionsModule as Record<string, jest.Mock>;
const listeners = RN.__listeners as Record<string, ((payload: unknown) => void)[]>;

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(listeners)) delete listeners[k];
});

describe("invocation token propagation", () => {
  it("carries the native token with the invocation", async () => {
    mockModule.consumeAssistRequest.mockResolvedValue({ text: "set a timer", invocationId: 4, token: "ab12" });
    await expect(consumeAssistRequest()).resolves.toEqual({ text: "set a timer", invocationId: 4, token: "ab12" });
  });

  it("an older native build without a token yields null, not an invented one", async () => {
    mockModule.consumeAssistRequest.mockResolvedValue({ text: "set a timer", invocationId: 4 });
    await expect(consumeAssistRequest()).resolves.toMatchObject({ token: null });
    mockModule.consumeAssistRequest.mockResolvedValue({ text: "x", invocationId: 5, token: "" });
    await expect(consumeAssistRequest()).resolves.toMatchObject({ token: null });
  });
});

describe("finish and transfer", () => {
  it("pass the native outcome through", async () => {
    mockModule.finishAssistInvocation.mockResolvedValue("moved_back");
    await expect(finishAssistInvocation("t")).resolves.toBe("moved_back");
    expect(mockModule.finishAssistInvocation).toHaveBeenCalledWith("t");
    mockModule.transferAssistInvocation.mockResolvedValue("stale");
    await expect(transferAssistInvocation("t")).resolves.toBe("stale");
  });

  it("a rejected call is 'unavailable', never a success", async () => {
    mockModule.finishAssistInvocation.mockRejectedValue(new Error("no activity"));
    await expect(finishAssistInvocation("t")).resolves.toBe("unavailable");
    mockModule.transferAssistInvocation.mockRejectedValue(new Error("x"));
    await expect(transferAssistInvocation("t")).resolves.toBe("unavailable");
  });
});

describe("launch state", () => {
  it("reads the state and token of the arriving Activity", async () => {
    mockModule.getAssistLaunch.mockResolvedValue({ state: "assistant", token: "t9" });
    await expect(getAssistLaunch()).resolves.toEqual({ state: "assistant", token: "t9", awaiting: null });
    mockModule.getAssistLaunch.mockResolvedValue({ state: "app", token: null, awaiting: "t10" });
    await expect(getAssistLaunch()).resolves.toEqual({ state: "app", token: null, awaiting: "t10" });
  });

  it.each(["pending", "ended", "unknown", "none"] as const)("passes the explicit '%s' state through", async (state) => {
    const token = state === "pending" ? "t11" : null;
    mockModule.getAssistLaunch.mockResolvedValue({ state, token, awaiting: null });
    await expect(getAssistLaunch()).resolves.toEqual({ state, token, awaiting: null });
  });

  it("a bound state without a token is unknown — never the legacy gate that ends the live session", async () => {
    mockModule.getAssistLaunch.mockResolvedValue({ state: "assistant", token: null });
    await expect(getAssistLaunch()).resolves.toEqual({ state: "unknown", token: null, awaiting: null });
    mockModule.getAssistLaunch.mockResolvedValue({ state: "pending", token: "", awaiting: "t12" });
    await expect(getAssistLaunch()).resolves.toEqual({ state: "unknown", token: null, awaiting: "t12" });
  });

  it("an unrecognised or failed answer is null (the legacy launch gate)", async () => {
    mockModule.getAssistLaunch.mockResolvedValue({ state: "weird" });
    await expect(getAssistLaunch()).resolves.toBeNull();
    mockModule.getAssistLaunch.mockResolvedValue(null);
    await expect(getAssistLaunch()).resolves.toBeNull();
    mockModule.getAssistLaunch.mockRejectedValue(new Error("x"));
    await expect(getAssistLaunch()).resolves.toBeNull();
  });
});

describe("user-leave signal", () => {
  it("delivers only a token, and unsubscribes", () => {
    const seen: string[] = [];
    const off = onAssistUserLeave((t) => seen.push(t));
    for (const fn of listeners.lodnarbAssistUserLeave) {
      fn("tok");
      fn(undefined);
      fn("");
    }
    expect(seen).toEqual(["tok"]);
    off();
    expect(listeners.lodnarbAssistUserLeave).toHaveLength(0);
  });
});
