// An automatic report keeps the places in the code and none of an error's words, however many lines it has.

import { framesOf } from "../capture";

const FRAMES = [
  "    at find (address at index.android.bundle:1:9)",
  "    at anonymous (index.android.bundle:1:20)",
  "    at async Contacts.load (http://localhost:8081/index.bundle:10:2)",
  "    at new Contact [as make] (address at index.android.bundle:1:30)",
  "    at ?anon_0_next (address at index.android.bundle:1:40)",
  "    at address at index.android.bundle:1:50",
];

it("keeps every kind of place that the app's engine writes", () => {
  expect(framesOf(["TypeError: x", ...FRAMES].join("\n"))).toBe(FRAMES.join("\n"));
});

it("drops the lines of a message that only look like places", () => {
  const message = "cannot read\nat my private words\n  at home (with Anna)\nat ten past 10:30:15 see me";
  const stack = [`Error: ${message}`, ...FRAMES].join("\n");
  expect(framesOf(stack, message)).toBe(FRAMES.join("\n"));
  expect(framesOf(stack)).toBe(FRAMES.join("\n"));
});

it("drops a message that quotes a place exactly, when the message is known", () => {
  const message = "first\n    at secret (diary.txt:1:2)";
  expect(framesOf([`Error: ${message}`, FRAMES[0]].join("\n"), message)).toBe(FRAMES[0]);
});

it("has nothing to keep without a place", () => {
  expect(framesOf("Error: at my private words")).toBeNull();
  expect(framesOf(null, "x")).toBeNull();
});
