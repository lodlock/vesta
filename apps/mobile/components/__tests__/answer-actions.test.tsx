// What stands under an answer: the way to report it, and the way out of thinking in it.

import React from "react";
import { act, create } from "react-test-renderer";
import { ChatBubble, StreamingBubble } from "../ChatBubble";
import { OwnInstructionsBar } from "../OwnInstructionsBar";
import { addSection, NO_EDIT } from "../../lib/orchestrator/prompt-edits";
import type { Message } from "../../lib/orchestrator/types";

const ALOUD = "A line\n\nWait, that is long.\nWait, count again.\nLet me count.\nHmm, no.";
const answer = (content: string): Message => ({
  id: "a", conversationId: "c", role: "assistant", content, createdAt: 1,
  generation: { v: 1, generatedAt: 1, backend: "bigmoe", backendLabel: "x", computeLabel: "y",
    outputLimit: { requested: 1, effective: 1, thought: { asked: 512, tokens: 520, end: "limit" } } } as never,
});
const render = (el: React.ReactElement) => {
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(el); });
  const find = (id: string) => tree.root.findAll((n) => n.props.testID === id && n.props.onPress)[0];
  return { find, text: () => JSON.stringify(tree.toJSON()) };
};

it("every answer of a model can be reported, and an ordinary one offers nothing else", () => {
  const onReport = jest.fn();
  const { find } = render(<ChatBubble message={answer("Paris.")} onReport={onReport} onLength={jest.fn()} />);
  act(() => find("report-answer").props.onPress());
  expect(onReport).toHaveBeenCalled();
  expect(find("final-version")).toBeUndefined();
});

it("an answer with thinking in it offers the final version, and more thinking", () => {
  const onLength = jest.fn();
  const { find, text } = render(<ChatBubble message={answer(ALOUD)} onLength={onLength} />);
  expect(text()).toContain("seems to contain thinking");
  act(() => find("final-version").props.onPress());
  act(() => find("more-thinking").props.onPress());
  expect(onLength.mock.calls.map(([a]) => a)).toEqual(["final-version", "more-thinking"]);
});

it("the same while it is still being written", () => {
  const stop = jest.fn();
  expect(render(<StreamingBubble text="A line" onFinalVersion={stop} />).find("final-version-now")).toBeUndefined();
  const { find } = render(<StreamingBubble text={`<think>x</think>${ALOUD}`} onFinalVersion={stop} />);
  act(() => find("final-version-now").props.onPress());
  expect(stop).toHaveBeenCalled();
});

it("the chat shows the user's instructions, and nothing without any", () => {
  const onPress = jest.fn();
  expect(render(<OwnInstructionsBar edit={NO_EDIT} onPress={onPress} />).text()).toBe("null");
  const { find, text } = render(<OwnInstructionsBar edit={addSection(NO_EDIT, "Answer with OK.")} onPress={onPress} />);
  expect(text()).toContain("Answer with OK.");
  act(() => find("own-instructions-bar").props.onPress());
  expect(onPress).toHaveBeenCalled();
});
