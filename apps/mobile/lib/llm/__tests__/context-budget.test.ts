// What survives a trim, and what the budget is actually for.
//
// The trim exists because resetting a QAIRT session is not enough on its own.
// Reset sets n_past to 0, which makes the prompt the whole budget — but once a
// conversation's own history exceeds the bundle's compiled context length, a
// fresh session fits it no better than a stale one. Something has to go, and
// the order it goes in is the difference between "LODNARB forgot the start of
// this chat" and "LODNARB forgot who it is".

import {
  trimHistoryToFit,
  estimateTokens,
  DEFAULT_QAIRT_CONTEXT_TOKENS,
  type BudgetMessage,
} from "../context-budget";

/** A message of roughly `tokens` estimated size (~3 chars per token). */
const sized = (
  role: BudgetMessage["role"],
  tokens: number,
  tag = "x",
): BudgetMessage => ({ role, content: tag.repeat(tokens * 3) });

describe("trimHistoryToFit", () => {
  it("leaves a conversation that already fits completely alone", () => {
    const messages = [
      sized("system", 100),
      sized("user", 10),
      sized("assistant", 10),
      sized("user", 10),
    ];

    const result = trimHistoryToFit(messages, 4096, 320);

    expect(result.trimmed).toBe(false);
    expect(result.dropped).toBe(0);
    expect(result.messages).toEqual(messages);
  });

  it("reserves room for the answer, not just the prompt", () => {
    // Output tokens come out of the SAME window: a prompt that merely fits
    // leaves nothing to generate into, and would trade a refusal at prefill
    // for a truncated reply mid-decode. So the budget is below the context.
    const { budget } = trimHistoryToFit([], 4096, 320);

    expect(budget).toBeLessThan(4096 - 320);
  });

  it("drops the OLDEST turns first", () => {
    const system = sized("system", 100, "s");
    const oldest = sized("user", 400, "a");
    const middle = sized("assistant", 400, "b");
    const newest = sized("user", 400, "c");
    const current = sized("user", 100, "d");

    const result = trimHistoryToFit(
      [system, oldest, middle, newest, current],
      1024,
      64,
    );

    expect(result.trimmed).toBe(true);
    expect(result.messages).not.toContain(oldest);
    // The newest turns are what the user is actually talking about.
    expect(result.messages).toContain(current);
    expect(result.messages[0]).toBe(system);
  });

  it("never drops the system message, which carries memories and knowledge", () => {
    const system = sized("system", 600, "s");
    const messages = [
      system,
      sized("user", 300, "a"),
      sized("assistant", 300, "b"),
      sized("user", 20, "c"),
    ];

    const result = trimHistoryToFit(messages, 1024, 64);

    expect(result.trimmed).toBe(true);
    // Dropping this would leave a generic model wearing LODNARB's name: the
    // static prefix is what makes the assistant itself.
    expect(result.messages[0]).toBe(system);
  });

  it("never drops the user's current message, even when it alone overflows", () => {
    const system = sized("system", 100, "s");
    const huge = sized("user", 5000, "h");

    const result = trimHistoryToFit([system, huge], 4096, 320);

    // Refusing to send the user's own words would be a worse failure than a
    // runtime error, and the caller surfaces the runtime's answer either way.
    expect(result.messages[result.messages.length - 1]).toBe(huge);
  });

  it("handles a history with no system message", () => {
    const messages = [
      sized("user", 500, "a"),
      sized("assistant", 500, "b"),
      sized("user", 50, "c"),
    ];

    const result = trimHistoryToFit(messages, 1024, 64);

    expect(result.trimmed).toBe(true);
    expect(result.messages[result.messages.length - 1]).toBe(messages[2]);
  });

  it("returns an empty list unchanged rather than inventing a message", () => {
    const result = trimHistoryToFit([], 4096, 320);

    expect(result.messages).toEqual([]);
    expect(result.trimmed).toBe(false);
  });

  it("trims to something that actually fits the budget it reports", () => {
    const messages = [
      sized("system", 200, "s"),
      ...Array.from({ length: 20 }, (_, i) => sized("user", 100, String(i % 9))),
      sized("user", 30, "z"),
    ];

    const result = trimHistoryToFit(messages, 2048, 256);

    expect(result.trimmed).toBe(true);
    expect(estimateTokens(result.messages)).toBeLessThanOrEqual(result.budget);
  });
});

describe("DEFAULT_QAIRT_CONTEXT_TOKENS", () => {
  it("matches the single CL variant Gemma-4-E4B-it exports", () => {
    // Confirmed on device: "LLMModel initialized: 4 shards, 1 CL variants
    // [4096]". Only a fallback — the bundle's own number wins where it can be
    // read, because a bundle shipping 2048 against this default fails at the
    // runtime with nothing on screen to explain it.
    expect(DEFAULT_QAIRT_CONTEXT_TOKENS).toBe(4096);
  });
});
