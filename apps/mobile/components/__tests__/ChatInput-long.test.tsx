import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { TextInput } from "react-native";
import { ChatInput, type ChatInputHandle } from "../ChatInput";
import { __resetDraftsForTests, knownDraft } from "../../lib/chat/drafts";
import type { Room } from "../../lib/context/room";

const mockRows = new Map<string, string>();
jest.mock("../../lib/storage/database", () => ({
  getConfig: async (k: string) => mockRows.get(k) ?? null,
  setConfig: async (k: string, v: string) => { mockRows.set(k, v); },
  deleteConfig: async (k: string) => { mockRows.delete(k); },
}));
jest.mock("../../lib/orchestrator/background-work", () => ({ pauseBackgroundWork: jest.fn() }));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

const LONG = "word ".repeat(1_000).trim();
const room = (r: Partial<Room>): Room => ({ left: 100, leftAlone: 100, message: 1_000, exact: true, mayTry: true, ...r });
const onSend = jest.fn();
let tree: ReactTestRenderer;

beforeEach(() => { mockRows.clear(); __resetDraftsForTests(); onSend.mockReset(); jest.useFakeTimers(); });
afterEach(() => { act(() => tree.unmount()); jest.useRealTimers(); });

const show = async (props: Partial<React.ComponentProps<typeof ChatInput>> = {}) => {
  const element = <ChatInput onSend={onSend} disabled={false} draftId="a" {...props} />;
  await act(async () => { if (tree?.toJSON()) tree.update(element); else tree = renderer.create(element); });
};
const box = () => tree.root.findAllByType(TextInput)[0];
const type = (text: string) => act(async () => { box().props.onChangeText(text); });
const byId = (id: string) => tree.root.findAll((n) => n.props.testID === id);
const press = (id: string) => act(async () => { byId(id).find((n) => n.props.onPress)!.props.onPress(); });
const send = () => act(async () => { tree.root.findAll((n) => n.props.accessibilityLabel === "Send message" && n.props.onPress)[0].props.onPress(); });

test("the box has no limit, and the whole text is sent", async () => {
  await show();
  expect(box().props.maxLength).toBeUndefined();
  await type("x".repeat(50_000));
  await send();
  expect(onSend).toHaveBeenCalledWith("x".repeat(50_000));
  expect(box().props.value).toBe("");
});

test("a long message shows what is left; a short one shows nothing", async () => {
  const measure = jest.fn(async () => room({ left: 250 }));
  await show({ measure });
  await type("short");
  await act(async () => { jest.advanceTimersByTime(1_000); });
  expect(measure).not.toHaveBeenCalled();
  await type(LONG);
  await act(async () => { jest.advanceTimersByTime(1_000); });
  expect(byId("message-room")[0].props.children).toBe("1,000 tokens, room for 250 more");
});

test("too long: nothing is sent, the text stays, and it can go without older messages", async () => {
  await show({ measure: async () => room({ left: -300, leftAlone: 200 }) });
  await type(LONG);
  await send();
  expect(onSend).not.toHaveBeenCalled();
  expect(box().props.value).toBe(LONG);
  expect(byId("message-too-long").length).toBeGreaterThan(0);
  await press("too-long-without-older");
  expect(onSend).toHaveBeenCalledWith(LONG, { withoutOlder: true });
  expect(box().props.value).toBe("");
});

test("too long even alone: no way that cannot work is offered", async () => {
  await show({ measure: async () => room({ left: -900, leftAlone: -900, mayTry: false }), onNewChat: jest.fn() });
  await type(LONG);
  await send();
  expect([byId("too-long-without-older"), byId("too-long-new-chat"), byId("too-long-anyway")].flat()).toHaveLength(0);
  await press("too-long-back");
  expect(box().props.value).toBe(LONG);
});

test("moving to a new chat takes the text along and keeps a draft that is there", async () => {
  mockRows.set("draft:new", "earlier");
  const onNewChat = jest.fn();
  await show({ measure: async () => room({ left: -300 }), onNewChat });
  await type(LONG);
  await send();
  await press("too-long-new-chat");
  expect(onNewChat).toHaveBeenCalled();
  expect(knownDraft("new")).toBe(`earlier\n${LONG}`);
  expect(knownDraft("a")).toBe("");
});

test("each chat has its own draft, and the big editor edits the same one", async () => {
  await show();
  await type("for a");
  await show({ draftId: "b" });
  expect(box().props.value).toBe("");
  await type("for b");
  await show({ draftId: "a" });
  expect(box().props.value).toBe("for a");
  await press("message-enlarge");
  await act(async () => { byId("editor-input").find((n) => n.props.onChangeText)!.props.onChangeText("longer"); });
  await press("editor-done");
  expect(tree.root.findAllByType(TextInput).pop()!.props.value).toBe("longer");
  expect(knownDraft("a")).toBe("longer");
});

test("a message that was not taken stays, and added text never replaces a draft", async () => {
  onSend.mockReturnValue(false);
  const ref = React.createRef<ChatInputHandle>();
  mockRows.set("draft:a", "mine");
  await act(async () => { tree = renderer.create(<ChatInput ref={ref} onSend={onSend} disabled={false} draftId="a" />); });
  await send();
  expect(box().props.value).toBe("mine");
  await act(async () => { ref.current!.addText("spoken"); });
  expect(box().props.value).toBe("mine\nspoken");
});
