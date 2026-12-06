import { DEFAULT_LANGUAGE, languageFromConfig } from "../types";

describe("the assistant language default (docs/BUGS.md #102)", () => {
  it("is English when nothing usable is stored", () => {
    expect(DEFAULT_LANGUAGE).toBe("en");
    expect(languageFromConfig(null)).toBe("en");
    expect(languageFromConfig(undefined)).toBe("en");
    expect(languageFromConfig("fr")).toBe("en");
  });
  it("a stored choice always wins", () => {
    expect(languageFromConfig("it")).toBe("it");
    expect(languageFromConfig("en")).toBe("en");
  });
});
