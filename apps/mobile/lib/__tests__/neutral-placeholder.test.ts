// The composer placeholder is neutral and the same everywhere a message is typed
// (G01 round 2): the main composer, the home-screen widget's chat bar and Quick
// Chat. Round 2 found the widget still saying "Message LODNARB…" after the main
// composer had become "Message...".

import fs from "fs";
import path from "path";

const MOBILE = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), "utf8");

// The composer takes its placeholder from the strings table (#140), by id.
function composerPlaceholder(): string {
  if (!/placeholder=\{t\("chat\.input\.placeholder"\)\}/.test(read("components/ChatInput.tsx"))) {
    throw new Error("ChatInput.tsx does not use the chat.input.placeholder string");
  }
  const m = read("lib/strings/index.ts").match(/"chat\.input\.placeholder": "([^"]+)"/);
  if (!m) throw new Error("lib/strings has no chat.input.placeholder");
  return m[1];
}

describe("one neutral composer placeholder", () => {
  const expected = composerPlaceholder();

  it("the main composer's placeholder names no product", () => {
    expect(expected).toBe("Message...");
  });

  it("the widget's chat bar uses it", () => {
    const m = read("native/android/src/main/res/values/widget_strings.xml").match(
      /<string name="widget_hint">([^<]*)<\/string>/,
    );
    expect(m?.[1]).toBe(expected);
  });

  it("Quick Chat uses it", () => {
    const m = read("native/android/src/main/java/com/postcog/lodnarb/LodnarbQuickChatActivity.kt").match(
      /\bhint = "([^"]*)"/,
    );
    expect(m?.[1]).toBe(expected);
  });
});
