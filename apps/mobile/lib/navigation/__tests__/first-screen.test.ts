import { AppState } from "react-native";
import { FIRST_SCREEN_WAIT_MS, __resetFirstScreenForTests, afterFirstScreen, firstScreenMounted } from "../first-screen";
import { getStartupTrace } from "../../dev/startup-trace";

const mockEmit = jest.fn();
jest.mock("../../diagnostics/event-log", () => ({ emit: (e: unknown) => mockEmit(e) }));

let leave: (state: string) => void = () => {};
beforeEach(() => {
  jest.useFakeTimers();
  __resetFirstScreenForTests();
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, l: (s: string) => void) => {
    leave = l;
    return { remove: () => {} };
  }) as never);
});
afterEach(() => { __resetFirstScreenForTests(); jest.useRealTimers(); jest.restoreAllMocks(); });

const watch = () => {
  const seen = { done: false };
  void afterFirstScreen().then(() => { seen.done = true; });
  return seen;
};

test("opens at the latest after the limit, even if no frame is ever drawn", async () => {
  const seen = watch();
  await jest.advanceTimersByTimeAsync(FIRST_SCREEN_WAIT_MS - 1);
  expect(seen.done).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(seen.done).toBe(true);
});

test("opens once the screen is drawn; the time line has only numbers and the longest pause", async () => {
  const seen = watch();
  firstScreenMounted();
  expect(seen.done).toBe(false);
  await jest.advanceTimersByTimeAsync(200);
  expect(seen.done).toBe(true);
  const { moments } = getStartupTrace();
  expect(moments.responsive).toBeGreaterThanOrEqual(moments.firstScreen!);

  // The thread stands still for five seconds.
  jest.setSystemTime(Date.now() + 5_000);
  await jest.advanceTimersByTimeAsync(300);
  expect(getStartupTrace().longestPause!.ms).toBeGreaterThanOrEqual(4_900);

  leave("background");
  expect(mockEmit).toHaveBeenCalledTimes(1);
  const [event] = mockEmit.mock.calls[0];
  expect(event).toMatchObject({ category: "lifecycle", event: "start_timeline" });
  expect(Object.values(event.fields).every((v) => typeof v === "number")).toBe(true);
  expect(event).not.toHaveProperty("content");
  // Over: nothing is measured or written any more.
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockEmit).toHaveBeenCalledTimes(1);
});

test("a stopped watch leaves no timer behind and writes nothing", () => {
  firstScreenMounted();
  expect(jest.getTimerCount()).toBeGreaterThan(0);
  __resetFirstScreenForTests();
  mockEmit.mockClear();
  jest.advanceTimersByTime(60_000);
  expect(jest.getTimerCount()).toBe(0);
  expect(mockEmit).not.toHaveBeenCalled();
});
