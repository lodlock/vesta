import { answerShare, roomLeft } from "../room";

const base = { capacity: 4096, app: 1770, history: 0, exact: true };

test("the app's prompt, older messages and the answer's share are taken off", () => {
  expect(answerShare(4096)).toBe(1024);
  expect(answerShare(32_768)).toBe(2048);
  const room = roomLeft({ ...base, history: 500, message: 600 });
  expect(room).toEqual({ left: 202, leftAlone: 702, message: 600, exact: true, mayTry: true });
});

test("too long says by how much, with and without older messages", () => {
  const room = roomLeft({ ...base, history: 900, message: 1000 });
  expect(room.left).toBe(-598);
  expect(room.leftAlone).toBe(302);
});

test("a counted message that leaves no room for an answer is not worth trying; an estimate may be wrong", () => {
  expect(roomLeft({ ...base, message: 3000 }).mayTry).toBe(false);
  expect(roomLeft({ ...base, message: 1500 }).mayTry).toBe(true);
  expect(roomLeft({ ...base, message: 3000, exact: false }).mayTry).toBe(true);
});
