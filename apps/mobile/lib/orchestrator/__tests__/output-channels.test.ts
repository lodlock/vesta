// The three output channels: reasoning, structured protocol, final prose.
//
// The property every case here is really asserting: **a protocol payload never
// appears in `prose`**, at any prefix of the stream. That is what makes
// "classify up front" different from "erase afterwards", and it is the bug the
// module exists to close — the chat bubble used to render accumulated raw text
// with nothing but a think-tag split, so partial tool JSON flashed into it and
// an unclosed `<think>` showed as literal markup.

import { classifyOutput, splitReasoning, asToolCall } from "../output-channels";
import { parseResponse, looksLikeToolAttempt, stripThinkTags } from "../response-parser";

describe("reasoning channel", () => {
  it("separates a matched block from the answer", () => {
    const c = classifyOutput("<think>I should check the clock</think>It is 4pm.");
    expect(c.reasoning).toBe("I should check the clock");
    expect(c.reasoningMarker).toBe("<think>");
    expect(c.reasoningOpen).toBe(false);
    expect(c.prose).toBe("It is 4pm.");
  });

  it("treats an UNCLOSED block as reasoning all the way to the end", () => {
    // The leak: this used to return the whole string as content, so the user
    // read a literal `<think>` for as long as the block stayed open — which on
    // a streaming turn is every reasoning turn, until the close tag arrives.
    const c = classifyOutput("<think>the user wants an alarm and");
    expect(c.reasoning).toBe("the user wants an alarm and");
    expect(c.reasoningOpen).toBe(true);
    expect(c.prose).toBe("");
    expect(c.prose).not.toContain("<think>");
  });

  it("reads an orphan closing tag the way stripThinkTags always has", () => {
    const c = classifyOutput("thought about it</think>Done.");
    expect(c.reasoning).toBe("thought about it");
    expect(c.prose).toBe("Done.");
  });

  it("carries more than one block and names the marker it found", () => {
    const c = classifyOutput("<think>a</think>mid<think>b</think>end");
    expect(c.reasoning).toBe("a\nb");
    expect(c.prose).toBe("midend");
  });

  it("recognises a non-Qwen marker pair", () => {
    const c = classifyOutput("<|think|>hmm<|/think|>Hello");
    expect(c.reasoningMarker).toBe("<|think|>");
    expect(c.prose).toBe("Hello");
  });

  it("reports no reasoning for an empty suppression block", () => {
    // Qwen3 emits a literal empty `<think>\n\n</think>` when reasoning is off.
    const c = classifyOutput("<think>\n\n</think>Hi");
    expect(c.reasoning).toBeNull();
    expect(c.prose).toBe("Hi");
  });
});

describe("protocol channel — valid payloads", () => {
  it("hides a bare tool call from prose and returns the call", () => {
    const c = classifyOutput('{"tool":"set_timer","parameters":{"minutes":5}}');
    expect(c.protocol?.call).toEqual({ tool: "set_timer", parameters: { minutes: 5 } });
    expect(c.protocol?.complete).toBe(true);
    expect(c.prose).toBe("");
  });

  it("hides a fenced tool call, fence included", () => {
    const c = classifyOutput('```json\n{"tool":"get_time","parameters":{}}\n```');
    expect(c.protocol?.call?.tool).toBe("get_time");
    expect(c.protocol?.fenced).toBe(true);
    expect(c.prose).toBe("");
    expect(c.prose).not.toContain("```");
  });

  it("keeps the sentence and hides the payload when the model wrote both", () => {
    const c = classifyOutput('Setting that now.\n{"tool":"set_timer","parameters":{"minutes":5}}');
    expect(c.protocol?.call?.tool).toBe("set_timer");
    expect(c.prose).toBe("Setting that now.");
  });

  it("finds a payload that is not at a line start, because parseResponse does", () => {
    const c = classifyOutput('Sure: {"tool":"get_time","parameters":{}}');
    expect(c.protocol?.call?.tool).toBe("get_time");
    expect(c.prose).toBe("Sure:");
  });

  it("carries reasoning and a payload in one stream", () => {
    // The physically observed QAIRT shape: reasoning, then the tool decision,
    // then the JSON payload.
    const c = classifyOutput(
      '<think>This is conversation, not an action.</think>\n{"tool":"general_chat","parameters":{},"message":"Hello!"}',
    );
    expect(c.reasoning).toBe("This is conversation, not an action.");
    expect(c.protocol?.call?.tool).toBe("general_chat");
    expect(c.protocol?.call?.message).toBe("Hello!");
    expect(c.prose).toBe("");
  });
});

describe("protocol channel — defects", () => {
  it("withholds an incomplete payload and says a tool was named", () => {
    const c = classifyOutput('{"tool":"set_alarm","parameters":{"time":"07:');
    expect(c.protocol?.complete).toBe(false);
    expect(c.protocol?.defect).toBe("incomplete");
    expect(c.protocol?.toolKeySeen).toBe(true);
    expect(c.prose).toBe("");
  });

  it("withholds an incomplete object that has not named a tool yet", () => {
    // This is the EOS-during-partial-JSON case. `toolKeySeen` is false, so it
    // is not evidence that a tool call was attempted — but the fragment is
    // still withheld, because showing it is the leak.
    const c = classifyOutput('{"ti');
    expect(c.protocol?.defect).toBe("incomplete");
    expect(c.protocol?.toolKeySeen).toBe(false);
    expect(c.prose).toBe("");
  });

  it("reports a closed payload that is not JSON as unparseable protocol", () => {
    const c = classifyOutput("{\"tool\": 'set_alarm', \"parameters\": {}}");
    expect(c.protocol?.complete).toBe(true);
    expect(c.protocol?.defect).toBe("unparseable");
    expect(c.protocol?.call).toBeNull();
    expect(c.prose).toBe("");
  });
});

describe("ordinary JSON is not protocol", () => {
  it("leaves a valid non-tool object as prose", () => {
    const text = '{"capital":"Rome","population":2800000}';
    const c = classifyOutput(text);
    expect(c.protocol).toBeNull();
    expect(c.prose).toBe(text);
  });

  it("leaves a JSON example the user asked for as prose", () => {
    const text = 'Here is the shape:\n```json\n{"name":"Ada","age":36}\n```';
    const c = classifyOutput(text);
    expect(c.protocol).toBeNull();
    expect(c.prose).toBe(text);
  });

  it("does not turn a nested tool key into a tool call", () => {
    const text = '{"example":{"tool":"set_alarm"}}';
    const c = classifyOutput(text);
    expect(c.protocol?.call ?? null).toBeNull();
    expect(parseResponse(text)).toBeNull();
  });

  it("keeps prose that merely mentions a brace", () => {
    const text = "Use { } for a block in that language.";
    expect(classifyOutput(text).prose).toBe(text);
    expect(classifyOutput(text).protocol).toBeNull();
  });

  it("finds the real payload after a non-tool object", () => {
    const c = classifyOutput('{"note":"first"}\n{"tool":"get_time","parameters":{}}');
    expect(c.protocol?.call?.tool).toBe("get_time");
    expect(c.prose).toBe('{"note":"first"}');
  });
});

describe("no protocol bytes at any prefix of a stream", () => {
  const streams = [
    '<think>the user wants a 5 minute timer</think>{"tool":"set_timer","parameters":{"minutes":5}}',
    '```json\n{"tool":"set_alarm","parameters":{"time":"07:00"}}\n```',
    'On it.\n{"tool":"set_timer","parameters":{"minutes":5},"message":"Timer set"}',
  ];
  // The guarantee is about the two channels that are not prose: no brace of a
  // structured payload and no reasoning markup, at any prefix. A bare "```"
  // that has not yet been followed by a brace is markdown, not protocol, and
  // the renderer already treats it as markdown.
  it.each(streams)("never leaks a fragment while %s arrives", (full) => {
    for (let i = 1; i <= full.length; i++) {
      const prose = classifyOutput(full.slice(0, i)).prose;
      expect(prose).not.toContain('"tool"');
      expect(prose).not.toContain("<think>");
      expect(prose).not.toContain("{");
    }
  });
});

describe("display text — what a message persists", () => {
  it("keeps reasoning markup and drops the payload", () => {
    const c = classifyOutput('<think>a</think>{"tool":"get_time","parameters":{}}');
    // Reasoning markup survives byte-for-byte: the Thinking UI and
    // `observedThinkingBlock` both read it back out of stored content.
    expect(c.display).toBe("<think>a</think>");
    expect(c.display).not.toContain('"tool"');
  });

  it("keeps a reasoning block that follows the payload", () => {
    const c = classifyOutput('{"tool":"get_time","parameters":{}}<think>why</think>');
    expect(c.display).toBe("<think>why</think>");
  });

  it("is the whole text when there is no payload", () => {
    const c = classifyOutput("<think>a</think>Hello");
    expect(c.display).toBe("<think>a</think>Hello");
  });
});

describe("asToolCall normalizes exactly four things and repairs nothing else", () => {
  it("defaults an absent parameters key to no arguments", () => {
    expect(asToolCall({ tool: "general_chat" })).toEqual({
      tool: "general_chat",
      parameters: {},
    });
  });
  it("defaults null, a string and an array to no arguments", () => {
    for (const parameters of [null, "x", [1, 2]]) {
      expect(asToolCall({ tool: "set_timer", parameters })?.parameters).toEqual({});
    }
  });
  it("refuses a missing, empty or non-string tool name", () => {
    expect(asToolCall({ parameters: {} })).toBeNull();
    expect(asToolCall({ tool: "", parameters: {} })).toBeNull();
    expect(asToolCall({ tool: 7, parameters: {} })).toBeNull();
    expect(asToolCall([{ tool: "set_timer" }])).toBeNull();
    expect(asToolCall(null)).toBeNull();
  });
  it("keeps an unknown tool name and a wrongly-typed argument intact", () => {
    // Refusing these is `validateParams`' job, by name. Repairing them here
    // would hide what the model actually emitted from the layer that reports it.
    expect(asToolCall({ tool: "make_toast", parameters: { minutes: "five" } })).toEqual({
      tool: "make_toast",
      parameters: { minutes: "five" },
    });
  });
  it("keeps a message only when it is a string", () => {
    expect(asToolCall({ tool: "a", message: 3 })).toEqual({ tool: "a", parameters: {} });
    expect(asToolCall({ tool: "a", message: "hi" })?.message).toBe("hi");
  });
});

describe("the channel classifier and parseResponse agree about the same bytes", () => {
  const fixtures = [
    '{"tool":"set_timer","parameters":{"minutes":5}}',
    '{"tool":"general_chat"}',
    '```json\n{"tool":"get_time","parameters":{}}\n```',
    'Sure.\n{"tool":"set_alarm","parameters":{"time":"07:00"}}',
    '<think>hmm</think>{"tool":"get_time","parameters":{}}',
    '{"note":"first"}\n{"tool":"get_time","parameters":{}}',
    '{"capital":"Rome"}',
    '{"example":{"tool":"set_alarm"}}',
    "Just a sentence.",
    '{"tool":"set_alarm","parameters":{"time":"07:',
    "",
  ];
  it.each(fixtures)("same verdict for %j", (raw) => {
    const viaChannels = classifyOutput(raw).protocol?.call ?? null;
    expect(viaChannels).toEqual(parseResponse(raw));
  });
});

describe("looksLikeToolAttempt", () => {
  it("catches a payload the model introduced with a sentence", () => {
    // The prefix test this replaces required the text to START with `{`, so
    // this shape reached the user as raw partial JSON.
    expect(looksLikeToolAttempt('Setting that:\n{"tool":"set_alarm","parameters":{"time":"07:')).toBe(true);
  });
  it("does not call an unnamed truncated object a tool attempt", () => {
    expect(looksLikeToolAttempt("{\"ti")).toBe(false);
  });
  it("is false for a complete valid call, which is not an attempt but a call", () => {
    expect(looksLikeToolAttempt('{"tool":"get_time","parameters":{}}')).toBe(false);
  });
});

describe("stripThinkTags keeps the payload, because its callers are parsers", () => {
  it("removes reasoning and leaves the JSON", () => {
    expect(stripThinkTags('<think>a</think>{"tool":"get_time"}')).toBe('{"tool":"get_time"}');
  });
  it("removes an unclosed block entirely", () => {
    expect(stripThinkTags("<think>still going")).toBe("");
  });
});

describe("splitReasoning — the one display split", () => {
  it("never hands protocol bytes to a renderer", () => {
    const s = splitReasoning('<think>a</think>{"tool":"set_timer","parameters":{"minutes":5}}');
    expect(s.thinking).toBe("a");
    expect(s.content).toBe("");
    expect(s.protocolWithheld).toBe(true);
  });
  it("reports an open block so a renderer can say so", () => {
    expect(splitReasoning("<think>thinking").open).toBe(true);
  });
  it("passes ordinary prose through untouched", () => {
    const s = splitReasoning("Hello there.");
    expect(s).toEqual({
      thinking: null,
      content: "Hello there.",
      open: false,
      protocolWithheld: false,
    });
  });
});
