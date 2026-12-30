// The screen for the instructions: all chats, one chat, the warning at the action part, versions.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, ScrollView, Switch, Text, TextInput, TouchableOpacity } from "react-native";

const mockParams: { conversationId?: string; sent?: string } = {};
const mockStored: Record<string, string | null> = {};
let mockBroken = false;
let mockWriteBroken = false;
const mockChat = { conversationId: "c1", messages: [] as { role: string; content: string }[], language: "en" };
jest.mock("expo-router", () => ({ useLocalSearchParams: () => mockParams }));
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: Object.assign((pick: (s: unknown) => unknown) => pick(mockChat), { getState: () => mockChat }),
}));
jest.mock("../../lib/orchestrator/memory-manager", () => ({ getMemoriesForPrompt: async () => "- likes tea" }));
jest.mock("../../lib/orchestrator/knowledge-manager", () => ({ getKnowledgeForPrompt: async () => null }));
jest.mock("../../lib/storage/database", () => ({
  getConfig: async (key: string) => {
    if (mockBroken) throw new Error("no");
    return mockStored[key] ?? null;
  },
  setConfig: async (key: string, value: string) => {
    if (mockWriteBroken) throw new Error("disk full");
    mockStored[key] = value;
  },
  getConversationPrompt: async (id: string) => mockStored[id] ?? null,
  setConversationPrompt: async (id: string, json: string | null) => {
    if (mockWriteBroken) throw new Error("disk full");
    mockStored[id] = json;
  },
  getConversationWritingMode: async (id: string) => mockStored[`w:${id}`] ?? null,
}));

import PromptScreen from "../prompt";
import { promptEditFor, usePromptStore } from "../../lib/store/prompt-store";
import { useWritingModeStore } from "../../lib/store/writing-mode-store";

// React Native loads each part at first use; here, so that the first test does not pay for it.
void [ScrollView, Switch, Text, TextInput, TouchableOpacity];

let tree: ReactTestRenderer;
const mount = async (conversationId?: string) => {
  if (conversationId) mockParams.conversationId = conversationId;
  else delete mockParams.conversationId;
  await act(async () => { tree = renderer.create(<PromptScreen />); });
};
const find = (testID: string) => tree.root.findAll((n) => n.props.testID === testID);
const press = (testID: string) => act(async () => { find(testID).find((n) => n.props.onPress)!.props.onPress(); });
const type = (testID: string, text: string) =>
  act(async () => { find(testID).find((n) => n.props.onChangeText)!.props.onChangeText(text); });
const flip = (testID: string, on: boolean) =>
  act(async () => { find(testID).find((n) => n.props.onValueChange)!.props.onValueChange(on); });
const textOf = (testID: string) => find(testID).find((n) => n.type === ("Text" as never))?.props.children;

beforeEach(() => {
  for (const key of Object.keys(mockStored)) delete mockStored[key];
  mockBroken = false;
  mockWriteBroken = false;
  mockChat.messages = [];
  usePromptStore.setState({ all: null, presets: null, byConversation: {} });
  useWritingModeStore.setState({ byConversation: {} });
});
afterEach(() => act(async () => tree.unmount()));

it("shows the whole text that is sent, at once when the chat asks for it", async () => {
  await mount();
  expect(find("prompt-sent")).toHaveLength(0);
  await press("prompt-show-sent");
  expect(textOf("prompt-sent")).toContain("likes tea");
  await act(async () => tree.unmount());
  mockParams.sent = "1";
  await mount("c1");
  expect(find("prompt-sent").length).toBeGreaterThan(0);
  delete mockParams.sent;
});

it("changes a part for all chats, and one chat can differ and go back", async () => {
  await mount();
  await press("prompt-kind-story");
  await press("prompt-edit-craft");
  await type("prompt-input-craft", "Short scenes.");
  await press("prompt-save-craft");
  expect(textOf("prompt-text-craft")).toBe("Short scenes.");
  await act(async () => tree.unmount());

  mockStored["w:c1"] = '{"v":1,"temperature":1,"kind":"story"}';
  await mount("c1");
  expect(textOf("prompt-kind")).toBe("Story");
  expect(textOf("prompt-text-craft")).toBe("Short scenes.");
  await press("prompt-default"); // a choice against the version for all chats
  expect((await promptEditFor("c1", "story"))?.texts).toEqual({});
  expect((await promptEditFor("c2", "story"))?.texts["en:craft"].text).toBe("Short scenes.");
  await press("prompt-follow-all");
  expect(mockStored.c1).toBeNull();
  expect(textOf("prompt-text-craft")).toBe("Short scenes.");
});

it("warns once before the action part, and not before the rest", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await mount();
  await flip("prompt-switch-identity", false);
  expect(alert).not.toHaveBeenCalled();
  await flip("prompt-switch-tools", false);
  expect(usePromptStore.getState().all?.assistant?.off).toEqual(["identity"]);
  await act(async () => { alert.mock.calls[0][2]![1].onPress!(); });
  expect(usePromptStore.getState().all?.assistant?.off).toEqual(["identity", "tools"]);
  expect(find("prompt-actions-changed").length).toBeGreaterThan(0);
  await press("prompt-edit-rules");
  expect(alert).toHaveBeenCalledTimes(1);
  await press("prompt-restore-all");
  expect(mockStored.prompt_edits).toBe("");
  alert.mockRestore();
});

it("in a chat it shows the actions that this chat needs, but editing starts from all of them", async () => {
  jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => buttons![1].onPress!());
  mockChat.messages = [{ role: "user", content: "what is the time in Tokyo" }];
  await mount("c1");
  expect(textOf("prompt-text-tools")).toContain("get_time");
  expect(textOf("prompt-text-tools")).not.toContain("send_sms");
  await press("prompt-edit-tools");
  expect(find("prompt-input-tools")[0].props.value).toContain("send_sms");
  jest.restoreAllMocks();
});

it("adds a part to Free, saves it as a version, and uses it in a chat", async () => {
  await mount();
  await press("prompt-kind-free");
  expect(textOf("prompt-total")).toBe("No instructions are sent.");
  await press("prompt-add");
  await type("prompt-add-input", "Write like a telegram.");
  await press("prompt-add-save");
  await type("prompt-preset-name", "Telegram");
  await press("prompt-preset-save");
  await press("prompt-default");
  await act(async () => tree.unmount());

  mockStored["w:c1"] = '{"v":1,"temperature":1,"kind":"free"}';
  await mount("c1");
  await press("prompt-preset-Telegram");
  expect((await promptEditFor("c1", "free"))?.own.map((s) => s.text)).toEqual(["Write like a telegram."]);
  expect(await promptEditFor("c2", "free")).toBeNull();
});

it("offers nothing when the stored version cannot be read", async () => {
  mockBroken = true;
  await mount();
  expect(find("prompt-error").length).toBeGreaterThan(0);
  expect(find("prompt-add")).toHaveLength(0);
});

it("reverts the store and shows an error when saving fails", async () => {
  await mount();
  expect(usePromptStore.getState().all?.assistant?.off ?? []).toEqual([]);
  mockWriteBroken = true;
  await flip("prompt-switch-identity", false);
  expect(usePromptStore.getState().all?.assistant?.off ?? []).toEqual([]);
  expect(find("prompt-error").length).toBeGreaterThan(0);
});
