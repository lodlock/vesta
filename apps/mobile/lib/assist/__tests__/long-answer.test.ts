jest.mock("../../storage/database", () => ({ getConfig: jest.fn(), setConfig: jest.fn() }));
import { endAtSentence, parseMoveToChatSeconds, wasCutOff } from "../long-answer";

it("ends a cut-off text at its last full sentence", () => {
  expect(endAtSentence('The door opened. "Who is there?" Nobody ans')).toBe('The door opened. "Who is there?"');
  expect(endAtSentence("It cost 3.50 euros. And th")).toBe("It cost 3.50 euros.");
  expect(endAtSentence("All complete.")).toBe("All complete.");
});

it("keeps the text when there is no usable sentence end", () => {
  expect(endAtSentence("One. a long list of things without any end to it")).toBe("One. a long list of things without any end to it…");
});

it("reads the countdown setting, with 0 as off", () => {
  expect(["0", "15", "7", null].map(parseMoveToChatSeconds)).toEqual([0, 15, 10, 10]);
});

it("only a local length stop counts as cut off", () => {
  expect(wasCutOff(undefined)).toBe(false);
  expect(wasCutOff({ stopReason: "length" } as never)).toBe(true);
  expect(wasCutOff({ stopReason: "length", remote: {} } as never)).toBe(false);
});
