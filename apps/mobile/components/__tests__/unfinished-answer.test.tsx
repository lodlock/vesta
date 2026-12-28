import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { ChatBubble } from "../ChatBubble";
import type { Message } from "../../lib/orchestrator/types";

const show = async (part: Partial<Message>, onLength = jest.fn()) => {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<ChatBubble message={{ id: "a", conversationId: "c", role: "assistant", content: "", createdAt: 1, ...part }} onLength={onLength} />);
  });
  return { tree, notice: () => String(tree.root.findAllByProps({ testID: "length-limit-notice" })[0]?.props.children) };
};

it("says why an answer is not finished and offers to go on", async () => {
  const onLength = jest.fn();
  const { tree, notice } = await show({ content: "One. Two.", unfinished: "low_memory" }, onLength);
  expect(notice()).toBe("Not finished · Android closed LODNARB because memory was low");
  await act(async () => { tree.root.findAllByProps({ testID: "continue-answer" })[0].props.onPress(); });
  expect(onLength).toHaveBeenCalledWith("continue", expect.objectContaining({ id: "a" }));
});

it("offers to answer again when only thinking, or nothing, was there", async () => {
  for (const content of ["", "<think>still at it"]) {
    const { tree, notice } = await show({ content, unfinished: "unknown" });
    expect(notice()).toBe("No answer yet · LODNARB was closed while it was being written");
    expect(tree.root.findAllByProps({ testID: "answer-again" }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: "continue-answer" })).toEqual([]);
  }
});
