// Brief 112 Part A: Failing-first tests for markdownToPlainText (exact shown text without markup).

import { markdownToPlainText } from "../plain-text";

describe("markdownToPlainText (Brief 112 Part A)", () => {
  it("strips heading, bold, italic, and inline code markers while keeping shown text", () => {
    const md = "# Title\n\nHello **bold** and *italic* with `code` here.";
    expect(markdownToPlainText(md)).toBe("Title\n\nHello bold and italic with code here.");
  });

  it("keeps bullet and numbered list prefixes as shown on screen and strips fences from code blocks", () => {
    const md = "- First **item**\n- Second\n\n1. One\n2. Two\n\n```ts\nconst x = 1;\nconsole.log(x);\n```";
    expect(markdownToPlainText(md)).toBe(
      "• First item\n• Second\n\n1. One\n2. Two\n\nconst x = 1;\nconsole.log(x);",
    );
  });

  it("preserves literal unmatched markers and snake_case identifiers", () => {
    expect(markdownToPlainText("Use my_var_name and 5 * 3 * 2")).toBe("Use my_var_name and 5 * 3 * 2");
  });

  it("returns empty string for empty input", () => {
    expect(markdownToPlainText("")).toBe("");
  });
});
