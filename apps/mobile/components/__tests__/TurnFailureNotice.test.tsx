// The failure bubble as it actually renders.
//
// The defect being locked out is a presentational one: a terminal pre-answer
// failure showed only in the red banner at the top of the screen, so the turn
// looked unfinished in the thread. These assertions are therefore about what is
// ON SCREEN — the explanation, the test-injection marker, and the absence of
// anything that could read as model output.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";
import { TurnFailureNotice } from "../TurnFailureNotice";
import { ChatBubble } from "../ChatBubble";
import type { TurnFailure } from "../../lib/llm/turn-failure";
import type { Message } from "../../lib/orchestrator/types";

function failure(over: Partial<TurnFailure> = {}): TurnFailure {
  return {
    version: 1,
    userMessageId: "m1",
    stage: "cleanup",
    terminal: "cleanup-unconfirmed",
    failureClass: "generation-failed-before-output",
    reason: "Injected cleanup-unconfirmed (test failure injection).",
    detail: "Cleanup unknown: No receipt was produced for the failed session.",
    fallbackAttempted: false,
    cleanupConfirmed: false,
    injectedCase: "cleanup-unconfirmed",
    ...over,
  };
}

/** Every string the rendered tree puts on screen, flattened. */
function textOf(tree: ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .flatMap((node) => node.props.children)
    .filter((child): child is string => typeof child === "string")
    .join("\n");
}

let tree: ReactTestRenderer;
afterEach(() => {
  act(() => tree.unmount());
});

describe("TurnFailureNotice", () => {
  it("explains the refusal without being asked to expand anything", async () => {
    await act(async () => {
      tree = renderer.create(<TurnFailureNotice failure={failure()} language="en" />);
    });
    const shown = textOf(tree);

    expect(shown).toMatch(/could not confirm/i);
    expect(shown).toMatch(/refused to continue/i);
    expect(shown).toMatch(/did not load a fallback model/i);
    expect(shown).toMatch(/Nothing was generated/i);
  });

  it("marks an injected failure as a test injection, on screen, collapsed", async () => {
    await act(async () => {
      tree = renderer.create(<TurnFailureNotice failure={failure()} language="en" />);
    });
    // Not behind the disclosure: a tester reading a release build must not have
    // to tap anything to learn the failure was synthetic.
    expect(textOf(tree)).toMatch(/TEST INJECTION/);
    expect(textOf(tree)).toMatch(/cleanup-unconfirmed/);
  });

  it("shows no injection marker for a real failure", async () => {
    await act(async () => {
      tree = renderer.create(
        <TurnFailureNotice failure={failure({ injectedCase: null })} language="en" />,
      );
    });
    expect(textOf(tree)).not.toMatch(/TEST INJECTION/);
  });

  it("keeps the verbatim machine facts behind a disclosure", async () => {
    await act(async () => {
      tree = renderer.create(<TurnFailureNotice failure={failure()} language="en" />);
    });
    expect(textOf(tree)).not.toMatch(/Backend error/);

    const toggle = tree.root.findAllByProps({ accessibilityRole: "button" })[0];
    await act(async () => {
      toggle.props.onPress();
    });
    const expanded = textOf(tree);
    expect(expanded).toMatch(/Backend error: Injected cleanup-unconfirmed/);
    expect(expanded).toMatch(/Cleanup: NOT confirmed/);
    expect(expanded).toMatch(/Fallback model: not loaded/);
  });

  it("renders in Italian when the app is in Italian", async () => {
    await act(async () => {
      tree = renderer.create(<TurnFailureNotice failure={failure()} language="it" />);
    });
    const shown = textOf(tree);
    expect(shown).toMatch(/Nessuna risposta/);
    expect(shown).toMatch(/INIEZIONE DI TEST/);
  });
});

describe("ChatBubble with a failure message", () => {
  const message = (): Message => ({
    id: "m2",
    conversationId: "c1",
    role: "assistant",
    content: "",
    failure: failure(),
    createdAt: 1,
  });

  it("renders the notice, and nothing that reads as an answer", async () => {
    await act(async () => {
      tree = renderer.create(<ChatBubble message={message()} language="en" />);
    });

    expect(tree.root.findAllByType(TurnFailureNotice)).toHaveLength(1);
    expect(textOf(tree)).toMatch(/refused to continue/i);
    // Everything on screen came from the renderer. The message carries no
    // content, so there is no answer text and no tool badge beside it.
    expect(textOf(tree)).not.toMatch(/✓|✗/);
  });

  it("renders nothing of the kind for an ordinary assistant message", async () => {
    await act(async () => {
      tree = renderer.create(
        <ChatBubble
          message={{
            id: "m3",
            conversationId: "c1",
            role: "assistant",
            content: "Sunny, 22°C.",
            createdAt: 1,
          }}
          language="en"
        />,
      );
    });
    expect(tree.root.findAllByType(TurnFailureNotice)).toHaveLength(0);
    expect(textOf(tree)).toMatch(/Sunny, 22/);
  });
});
