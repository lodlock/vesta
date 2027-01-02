// Converts Markdown into the plain text shown on screen (no markup markers or fences).
// Reuses parseMarkdown so what is copied matches what the Markdown renderer displays.

import { parseMarkdown, type Block, type Inline } from "./parse";

function inlineToPlainText(nodes: Inline[]): string {
  return nodes
    .map((n) => {
      switch (n.t) {
        case "text":
        case "code":
          return n.v;
        case "bold":
        case "italic":
          return inlineToPlainText(n.children);
      }
    })
    .join("");
}

function blockToPlainText(block: Block): string {
  switch (block.t) {
    case "p":
    case "h":
      return inlineToPlainText(block.inline);
    case "code":
      return block.v;
    case "ul":
      return block.items.map((item) => `• ${inlineToPlainText(item)}`).join("\n");
    case "ol":
      return block.items.map((item, i) => `${i + 1}. ${inlineToPlainText(item)}`).join("\n");
  }
}

export function markdownToPlainText(md: string): string {
  if (!md) return "";
  return parseMarkdown(md).map(blockToPlainText).join("\n\n");
}
