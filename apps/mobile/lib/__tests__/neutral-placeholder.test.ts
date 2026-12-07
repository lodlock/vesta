// The composer placeholder is neutral and the same everywhere a message is typed
// (G01 round 2): the main composer, the home-screen widget's chat bar and Quick
// Chat. Round 2 found the widget still saying "Message LODNARB…" after the main
// composer had become "Message...".

import fs from "fs";
import path from "path";

const MOBILE = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), "utf8");

function composerPlaceholder(): string {
  const m = read("components/ChatInput.tsx").match(/placeholder="([^"]+)"/);
  if (!m) throw new Error("ChatInput.tsx has no literal placeholder");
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
