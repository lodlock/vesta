const mockBoundary = jest.fn(async () => {});
const mockCancel = jest.fn();
let mockSwitch: string | null = null;
let mockLoaded: string | null = "small";
let mockOwner: object | null = null;
jest.mock("../session-boundary", () => ({ runSessionBoundary: () => mockBoundary() }));
jest.mock("../memory-manager", () => ({ cancelExtraction: () => mockCancel() }));
jest.mock("../../storage/database", () => ({
  getConfig: async () => mockSwitch, setConfig: async (_: string, v: string) => { mockSwitch = v; },
}));
jest.mock("../../llm/engine-owner", () => ({ currentEngineOwner: () => mockOwner }));
jest.mock("../../llm/llm-engine", () => ({ loadedSession: () => (mockLoaded ? { modelId: mockLoaded } : null) }));
const mockRows = [
  { id: "small", sizeBytes: 1e9, role: "general", state: "ready" },
  { id: "large", sizeBytes: 20e9, role: "general", state: "ready" },
];
jest.mock("../../models/model-registry", () => ({ listInstalled: async () => mockRows }));

import { leaveToSmallModel, pauseBackgroundWork, QUIET_MS, scheduleBackgroundWork, setBackgroundMemories, stopBackgroundWork } from "../background-work";

const quiet = (ms = QUIET_MS) => jest.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockSwitch = null; mockLoaded = "small"; mockOwner = null;
});
afterEach(() => { stopBackgroundWork(); jest.useRealTimers(); });

it("waits until the chat is quiet", async () => {
  scheduleBackgroundWork();
  await quiet(QUIET_MS - 1);
  expect(mockBoundary).not.toHaveBeenCalled();
  await quiet(1);
  expect(mockBoundary).toHaveBeenCalledTimes(1);
});

it("typing puts it off, a message ends it", async () => {
  scheduleBackgroundWork();
  await quiet(QUIET_MS - 1);
  pauseBackgroundWork();
  await quiet(QUIET_MS - 1);
  expect(mockBoundary).not.toHaveBeenCalled();
  stopBackgroundWork();
  await quiet(QUIET_MS * 2);
  expect(mockBoundary).not.toHaveBeenCalled();
});

it("stops at once when the user types while it runs, and is tried again later", async () => {
  let finish = () => {};
  mockBoundary.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
  scheduleBackgroundWork();
  await quiet();
  mockCancel.mockClear();
  pauseBackgroundWork();
  expect(mockCancel).toHaveBeenCalled();
  finish();
  await quiet();
  expect(mockBoundary).toHaveBeenCalledTimes(2);
});

it("does nothing while an answer is written, when switched off, or on a large model beside a small one", async () => {
  mockOwner = {};
  scheduleBackgroundWork(); await quiet();
  mockOwner = null;
  await setBackgroundMemories(false);
  scheduleBackgroundWork(); await quiet();
  await setBackgroundMemories(true);
  mockLoaded = "large";
  scheduleBackgroundWork(); await quiet();
  expect(mockBoundary).not.toHaveBeenCalled();
  expect(leaveToSmallModel("large", mockRows.slice(1))).toBe(false); // the only one there is
});
