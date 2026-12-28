/* eslint-disable import/first -- mocks first */
const mockNow = { owner: null as { surface: string; turnId: string; conversationId: string } | null, session: { loadedAt: 1 } as { loadedAt: number } | null, embed: false, run: null as { at: number } | null, loading: false };
const mockNotices: string[] = [];
const mockRests: string[] = [];
const mockStop = jest.fn(async () => undefined);
const mockSave = jest.fn(async () => undefined);
const mockMemory = jest.fn();
jest.mock("../../chat/running-answer", () => ({ saveRunningAnswerNow: () => mockSave() }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => null), setConfig: jest.fn(async () => undefined) }));
jest.mock("../../native/bug-reports", () => ({ memoryState: (ms: number) => mockMemory(ms) }));
jest.mock("../../llm/embed-engine", () => ({
  isEmbeddingLoaded: () => mockNow.embed, unloadEmbeddingModel: jest.fn(async () => { mockNow.embed = false; }),
}));
jest.mock("../../llm/engine-owner", () => ({ currentEngineOwner: () => mockNow.owner }));
jest.mock("../../llm/llm-engine", () => ({
  isLoaded: () => mockNow.session !== null, loadedSession: () => mockNow.session, stopGeneration: (...a: unknown[]) => mockStop(...(a as [])),
}));
jest.mock("../../llm/run-record", () => ({ getLastRun: () => mockNow.run }));
jest.mock("../../store/chat-store", () => ({
  useChatStore: { getState: () => ({ modelLoading: mockNow.loading, showNotice: (s: string) => mockNotices.push(s) }) },
}));
jest.mock("../../store/model-store", () => ({
  activationInFlight: () => null, unloadInFlight: () => false,
  useModelStore: { getState: () => ({ rest: async (why: string) => {
    if (!mockNow.session || mockNow.owner) return false;
    mockRests.push(why);
    mockNow.session = null;
    return true;
  } }) },
}));

import { t } from "../../strings";
import { saveLimit } from "../../limits";
import { useLowMemory } from "../choice";
import { wasStoppedForMemory } from "../state";
import { lookAtMemory, noteAppState, resetMemoryWatchForTests, startMemoryWatch } from "../watch";

const free = (mb: number) => ({ availableMb: mb + 400, thresholdMb: 400 });
const chat = { surface: "chat", turnId: "t1", conversationId: "c1" };
let now = 1_000_000;
const look = (mb: number) => lookAtMemory(free(mb), (now += 1000));

beforeEach(() => {
  Object.assign(mockNow, { owner: null, session: { loadedAt: 1 }, embed: false, run: null, loading: false });
  mockNotices.length = 0;
  mockRests.length = 0;
  jest.clearAllMocks();
  mockMemory.mockResolvedValue(null);
  resetMemoryWatchForTests();
});

it("gives back the search model first and leaves the chat model alone", async () => {
  mockNow.embed = true;
  await look(701);
  expect(mockNow.embed).toBe(true);
  await look(699);
  expect(mockNow.embed).toBe(false);
  expect(mockRests).toEqual([]);
});

it("finishes the answer, then unloads, and says both, when the user chose that", async () => {
  useLowMemory.setState({ action: "finish" });
  mockNow.owner = chat;
  await look(200);
  await look(200);
  expect(mockSave).toHaveBeenCalledTimes(1);
  expect(mockNotices).toEqual([t("lowMemory.afterAnswer")]);
  expect(mockStop).not.toHaveBeenCalled();
  mockNow.owner = null;
  await look(200);
  expect(mockRests).toEqual(["memory"]);
  expect(mockNotices[1]).toBe(t("lowMemory.unloaded"));
  // Loaded again by the next message, and still too little: it counts anew.
  mockNow.session = { loadedAt: 2 };
  await look(200);
  expect(mockRests).toEqual(["memory", "memory"]);
});

it("keeps the model when memory has recovered before the answer is finished", async () => {
  useLowMemory.setState({ action: "finish" });
  mockNow.owner = chat;
  await look(200);
  await look(2000);
  mockNow.owner = null;
  await look(2000);
  expect(mockRests).toEqual([]);
});

it("stops the answer when the user chose that, and remembers why", async () => {
  useLowMemory.setState({ action: "stop" });
  mockNow.owner = chat;
  await look(200);
  expect(mockStop).toHaveBeenCalledWith({ surface: "chat", conversationId: "c1" });
  expect(wasStoppedForMemory("t1")).toBe(true);
  expect(wasStoppedForMemory("t2")).toBe(false);
  mockNow.owner = null;
  await look(200);
  expect(mockRests).toEqual(["memory"]);
});

it("lets a spoken answer finish even then", async () => {
  useLowMemory.setState({ action: "stop" });
  mockNow.owner = { ...chat, surface: "assist" };
  await look(200);
  expect(mockStop).not.toHaveBeenCalled();
});

it("on screen only warns, once, and keeps the model", async () => {
  await look(200);
  await look(100);
  expect(mockNotices).toEqual([t("lowMemory.warn")]);
  expect(mockRests).toEqual([]);
});

it("does nothing while a model loads, and nothing at a level set to 0", async () => {
  useLowMemory.setState({ action: "finish" });
  mockNow.loading = true;
  await look(50);
  expect(mockRests).toEqual([]);
  mockNow.loading = false;
  await saveLimit("memorySecondMb", 0);
  await look(50);
  await saveLimit("memorySecondMb", undefined);
  expect(mockRests).toEqual([]);
});

describe("in the background", () => {
  it("unloads after the set time, counted from the end of the answer, and stops looking", async () => {
    noteAppState("background", now);
    mockNow.owner = chat;
    now += 20 * 60_000;
    expect(await look(5000)).toBe(true);
    mockNow.owner = null;
    now += 9 * 60_000;
    expect(await look(5000)).toBe(true);
    expect(mockRests).toEqual([]);
    now += 60_000;
    expect(await look(5000)).toBe(false);
    expect(mockRests).toEqual(["background"]);
    expect(mockNotices).toEqual([]);
  });

  it("unloads at once when memory gets scarce, but finishes an answer first, whatever was chosen", async () => {
    useLowMemory.setState({ action: "stop" });
    noteAppState("background", now);
    await look(5000);
    expect(mockRests).toEqual([]);
    mockNow.owner = chat;
    await look(200);
    expect([mockStop.mock.calls.length, mockSave.mock.calls.length, mockRests.length, mockNotices.length]).toEqual([0, 1, 0, 0]);
    mockNow.owner = null;
    expect(await look(200)).toBe(false);
    expect(mockRests).toEqual(["background"]);
  });

  it("never unloads with 0 minutes", async () => {
    await saveLimit("backgroundUnloadMinutes", 0);
    noteAppState("background", now);
    now += 600 * 60_000;
    await look(600);
    await saveLimit("backgroundUnloadMinutes", undefined);
    expect(mockRests).toEqual([]);
  });

  it("does not unload after coming back", async () => {
    noteAppState("background", now);
    now += 60 * 60_000;
    noteAppState("active", now);
    await look(5000);
    expect(mockRests).toEqual([]);
  });
});

it("looks three times as often during an answer, once at a time, and ends without the phone's figures", async () => {
  mockNow.owner = chat;
  mockMemory.mockReset().mockResolvedValueOnce(free(5000)).mockImplementationOnce(async () => { mockNow.owner = null; return free(5000); }).mockResolvedValue(null);
  await Promise.all([startMemoryWatch(), startMemoryWatch()]);
  expect(mockMemory.mock.calls).toEqual([[2000], [2000], [6000]]);
  expect(useLowMemory.getState().freeMb).toBe(5000);
});
