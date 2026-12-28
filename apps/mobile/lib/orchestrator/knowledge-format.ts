// Pure knowledge-injection helpers, kept dependency-free so they're unit-testable
// without pulling in expo-file-system / uuid.

import { limit } from "../limits";

// Hard-cap injected knowledge so a large store does not overflow the context unless the user allows it.
// Truncates on a line boundary near the limit and appends a visible notice.
export function capInjectedKnowledge(
  block: string,
  max = limit("knowledgeChars"),
): string {
  if (block.length <= max) return block;
  const notice = "\n\n[...knowledge truncated to fit the context window]";
  // If there's no room for content + notice, hard-truncate to max so the result
  // never exceeds the budget (the notice itself can be longer than a tiny max).
  if (max <= notice.length) return block.slice(0, max);
  const budget = max - notice.length;
  let cut = block.lastIndexOf("\n", budget);
  if (cut < budget * 0.5) cut = budget; // no nearby newline — hard cut
  return block.slice(0, cut).trimEnd() + notice;
}
