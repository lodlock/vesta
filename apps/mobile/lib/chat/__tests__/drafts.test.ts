import { __resetDraftsForTests, forgetDraft, keepDraft, knownDraft, loadDraft, saveDrafts } from "../drafts";
import { forgetHistoryStart, historyToSend, startHistoryAt } from "../history-start";
import type { Message } from "../../orchestrator/types";

const mockRows = new Map<string, string>();
jest.mock("../../storage/database", () => ({
  getConfig: async (k: string) => mockRows.get(k) ?? null,
  setConfig: async (k: string, v: string) => { mockRows.set(k, v); },
  deleteConfig: async (k: string) => { mockRows.delete(k); },
}));

beforeEach(() => { mockRows.clear(); __resetDraftsForTests(); });
const restart = __resetDraftsForTests;

test("a draft outlives a restart, one per chat, and whole", async () => {
  const lyrics = "la ".repeat(20_000);
  keepDraft("a", lyrics);
  keepDraft("b", "second");
  await saveDrafts();
  restart();
  expect(knownDraft("a")).toBeUndefined();
  expect(await loadDraft("a")).toBe(lyrics);
  expect(await loadDraft("b")).toBe("second");
});

test("a sent text does not come back, and a deleted chat leaves nothing", async () => {
  keepDraft("a", "text");
  await saveDrafts();
  keepDraft("a", "");
  await Promise.resolve();
  restart();
  expect(await loadDraft("a")).toBe("");
  keepDraft("a", "again");
  await saveDrafts();
  await forgetDraft("a");
  expect(mockRows.size).toBe(0);
});

test("what is typed while the stored draft is being read wins", async () => {
  mockRows.set("draft:a", "old");
  const reading = loadDraft("a");
  keepDraft("a", "new");
  expect(await reading).toBe("new");
});

test("a chat can go on without its older messages, also after the next ones", async () => {
  const m = (id: string) => ({ id }) as Message;
  const all = [m("1"), m("2"), m("3"), m("4")];
  expect(await historyToSend("c", all.slice(0, 2), "3")).toHaveLength(2);
  await startHistoryAt("c", "3");
  expect(await historyToSend("c", all.slice(0, 2), "3")).toEqual([]);
  expect((await historyToSend("c", all, "5")).map((x) => x.id)).toEqual(["3", "4"]);
  // The message is gone: rather too much than nothing.
  expect(await historyToSend("c", all.slice(0, 2), "6")).toHaveLength(2);
  await forgetHistoryStart("c");
  expect(await historyToSend("c", all, "5")).toHaveLength(4);
});
