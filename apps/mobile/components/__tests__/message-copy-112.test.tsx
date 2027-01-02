// Brief 112 Part A: Failing-first tests for Copy, Select text, long-press menu,
// More icon on user & assistant messages, code block Copy, clipboard safety, and no logging.

import React from "react";
import { Alert, Clipboard, Text } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

jest.mock("../../lib/native/speech", () => ({
  canSpeak: () => false,
  stopSpeaking: jest.fn(),
}));

/* eslint-disable import/first */
import { ChatBubble } from "../ChatBubble";
import { Markdown } from "../Markdown";
import { copyTextToClipboard } from "../../lib/ui/clipboard";
import { CLIPBOARD_MAX_BYTES } from "../../lib/diagnostics/clipboard-safe";
import type { Message } from "../../lib/orchestrator/types";
/* eslint-enable import/first */

let tree: ReactTestRenderer | null = null;

beforeEach(() => {
  jest.spyOn(Clipboard, "setString").mockImplementation(() => undefined);
  jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  if (tree) {
    await act(async () => {
      tree?.unmount();
    });
    tree = null;
  }
  jest.restoreAllMocks();
});

function assistantMsg(content: string, extra: Partial<Message> = {}): Message {
  return {
    id: "m-a1",
    conversationId: "c1",
    role: "assistant",
    content,
    createdAt: 1,
    ...extra,
  };
}

function userMsg(content: string): Message {
  return {
    id: "m-u1",
    conversationId: "c1",
    role: "user",
    content,
    createdAt: 1,
  };
}

describe("Brief 112 Part A: copyTextToClipboard helper", () => {
  it("copies exact text, refuses empty and oversized strings, and never logs message text", () => {
    expect(copyTextToClipboard("secret answer")).toEqual({ ok: true });
    expect(Clipboard.setString).toHaveBeenCalledWith("secret answer");
    expect(console.log).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();

    expect(copyTextToClipboard("")).toEqual({ ok: false, reason: "empty" });
    const huge = "x".repeat(CLIPBOARD_MAX_BYTES + 10);
    expect(copyTextToClipboard(huge)).toEqual({ ok: false, reason: "too_large" });
  });
});

describe("Brief 112 Part A: ChatBubble copy, menu, select text, and code copy", () => {
  it("copies shown answer without markup or <think> tags via the Copy icon and never logs it", async () => {
    const msg = assistantMsg("<think>private thought</think>\nHello **world**!\n\n```js\nconst a = 1;\n```");
    await act(async () => {
      tree = renderer.create(<ChatBubble message={msg} language="en" onReport={() => undefined} />);
    });

    const copyBtn = tree!.root.findByProps({ testID: "copy-answer" });
    await act(async () => {
      copyBtn.props.onPress();
    });
    expect(Clipboard.setString).toHaveBeenCalledWith("Hello world!\n\nconst a = 1;");
    expect(console.log).not.toHaveBeenCalled();

    const hint = tree!.root.findByProps({ testID: "bubble-action-hint" });
    expect(hint.props.children).toBe("Copied");
  });

  it("opens menu on long press with Copy, Select text, and Report a problem, and opens single selectable view", async () => {
    const onReport = jest.fn();
    const msg = assistantMsg("Line **one**\n\nLine two", {
      generation: { modelName: "TestModel", tokensPerSecond: 10, promptMs: 1, totalTokens: 5 } as never,
    });
    await act(async () => {
      tree = renderer.create(<ChatBubble message={msg} language="en" onReport={onReport} />);
    });

    const pressable = tree!.root.findByProps({ testID: "message-bubble-pressable" });
    await act(async () => {
      pressable.props.onLongPress();
    });
    expect(tree!.root.findByProps({ testID: "message-menu" })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: "message-menu-copy" })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: "message-menu-select" })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: "message-menu-report" })).toBeTruthy();

    await act(async () => {
      tree!.root.findByProps({ testID: "message-menu-select" }).props.onPress();
    });
    const selectableNode = tree!.root.findByProps({ testID: "message-select-text" });
    expect(selectableNode.props.selectable).toBe(true);
    expect(selectableNode.props.children).toBe("Line one\n\nLine two");

    // Re-open menu and trigger Report
    await act(async () => {
      pressable.props.onLongPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "message-menu-report" }).props.onPress();
    });
    expect(onReport).toHaveBeenCalledWith(msg);
  });

  it("shows More icon under user messages and copies exact user text without Report", async () => {
    await act(async () => {
      tree = renderer.create(<ChatBubble message={userMsg("My exact prompt")} language="en" />);
    });

    const moreBtn = tree!.root.findByProps({ testID: "more-message-actions" });
    await act(async () => {
      moreBtn.props.onPress();
    });
    expect(tree!.root.findByProps({ testID: "message-menu" })).toBeTruthy();
    expect(tree!.root.findAllByProps({ testID: "message-menu-report" })).toHaveLength(0);

    await act(async () => {
      tree!.root.findByProps({ testID: "message-menu-copy" }).props.onPress();
    });
    expect(Clipboard.setString).toHaveBeenCalledWith("My exact prompt");
  });

  it("gives code blocks their own Copy button that copies raw code without fences", async () => {
    await act(async () => {
      tree = renderer.create(
        <Markdown content={"Before\n\n```python\nprint(42)\n```"} color="#000" />,
      );
    });
    const codeCopy = tree!.root.findByProps({ testID: "copy-code-block" });
    await act(async () => {
      codeCopy.props.onPress();
    });
    expect(Clipboard.setString).toHaveBeenCalledWith("print(42)");
    // Ensure a rendered code Text node is still present.
    const texts = tree!.root.findAllByType(Text).map((n) => String(n.props.children));
    expect(texts).toContain("print(42)");
  });

  it("copies answered proposal outcome text (what is shown), never the hidden original question", async () => {
    const msg = assistantMsg("Set a timer for 5 min?", {
      toolCall: JSON.stringify({
        tool: "set_timer",
        args: { seconds: 300 },
        wording: {
          pending: "Set timer?",
          completed: "Timer set for 5 minutes.",
          failed: "Timer failed.",
          cancelled: "Cancelled.",
          successState: "completed",
        },
      }),
      toolResult: JSON.stringify({ success: true, message: "Timer set" }),
    });
    await act(async () => {
      tree = renderer.create(<ChatBubble message={msg} language="en" />);
    });
    const shown = tree!.root.findByProps({ testID: "action-outcome-text" }).props.children as string;
    const copyBtn = tree!.root.findByProps({ testID: "copy-answer" });
    await act(async () => {
      copyBtn.props.onPress();
    });
    expect(Clipboard.setString).toHaveBeenCalledWith(shown);
  });
});
