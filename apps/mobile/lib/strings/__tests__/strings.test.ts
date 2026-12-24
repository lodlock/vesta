import { EN, t, type StringId } from "../index";

describe("UI strings", () => {
  it("has a non-empty English text for every id", () => {
    for (const [id, text] of Object.entries(EN)) {
      expect(id).toMatch(/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$/);
      expect(text.trim().length).toBeGreaterThan(0);
    }
  });

  it("returns the text for an id", () => {
    expect(t("chat.input.placeholder")).toBe("Message...");
  });

  it("fills named slots and leaves a missing one visible", () => {
    // Exercised through a cast: no current id has slots in every test run.
    const fill = t as unknown as (id: string, vars?: Record<string, string | number>) => string;
    (EN as Record<string, string>)["test.slots"] = "{a} and {b}";
    try {
      expect(fill("test.slots", { a: 1 })).toBe("1 and {b}");
      expect(fill("test.slots", { a: "x", b: "y" })).toBe("x and y");
    } finally {
      delete (EN as Record<string, string>)["test.slots"];
    }
  });

  it("types ids", () => {
    const id: StringId = "chat.input.placeholder";
    expect(typeof t(id)).toBe("string");
  });
});
