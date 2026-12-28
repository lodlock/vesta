/* eslint-disable import/first -- mocks first */
const mockSaved: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: async (k: string) => mockSaved[k] ?? null, setConfig: async (k: string, v: string) => { mockSaved[k] = v; },
}));
import { atEndAfter, loadFollow, movesWith, saveFollow, useFollow } from "../follow";

it("follows until the user scrolls up, unless another choice was saved", async () => {
  await loadFollow();
  expect(useFollow.getState().follow).toBe("until");
  await saveFollow("never");
  useFollow.setState({ follow: "until" });
  await loadFollow();
  expect(useFollow.getState().follow).toBe("never");
  mockSaved.follow_answer = "?";
  await loadFollow();
  expect(useFollow.getState().follow).toBe("until");
  expect([movesWith("until", true), movesWith("until", false), movesWith("always", false), movesWith("never", true)]).toEqual([true, false, true, false]);
});

it("takes a small way up as leaving the end only while an answer is written", () => {
  const at = { height: 500, content: 2000 };
  expect(atEndAfter({ ...at, offset: 1470, from: 1500, writing: true })).toBe(false);
  expect(atEndAfter({ ...at, offset: 1495, from: 1500, writing: true })).toBe(true);
  expect(atEndAfter({ ...at, offset: 1470, from: 1500, writing: false })).toBe(true);
  // Back down to the end: it follows again.
  expect(atEndAfter({ ...at, offset: 1490, from: 900, writing: true })).toBe(true);
  expect(atEndAfter({ ...at, offset: 1000, from: null, writing: true })).toBe(false);
  // The app scrolled, and the answer grew meanwhile.
  expect(atEndAfter({ ...at, offset: 1300, from: null, writing: true })).toBe(true);
});
