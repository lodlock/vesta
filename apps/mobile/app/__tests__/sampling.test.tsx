// The answer style screen: two levels, reset, warning, and values an engine does not take.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, ScrollView, Switch, Text, TextInput, TouchableOpacity } from "react-native";

const mockParams: { conversationId?: string } = {};
let mockLane: string | null = "llama_cpp";
const mockStored: Record<string, string | null> = {};
let mockBroken = false;
let mockWriteBroken = false;
jest.mock("expo-router", () => ({ useLocalSearchParams: () => mockParams }));
jest.mock("../../lib/llm/llm-engine", () => ({ loadedBackendId: () => mockLane }));
const mockChat = { conversationId: "c1", messages: [] as { role: string; content: string }[] };
jest.mock("../../lib/store/chat-store", () => ({ useChatStore: { getState: () => mockChat } }));
jest.mock("../../lib/storage/database", () => ({
  getConfig: async (key: string) => {
    if (mockBroken) throw new Error("no");
    return mockStored[key] ?? null;
  },
  setConfig: async (key: string, value: string) => {
    if (mockWriteBroken) throw new Error("disk full");
    mockStored[key] = value;
  },
  getConversationSampling: async (id: string) => mockStored[id] ?? null,
  setConversationSampling: async (id: string, json: string | null) => {
    if (mockWriteBroken) throw new Error("disk full");
    mockStored[id] = json;
  },
  getConversationWritingMode: async () => null,
}));

import SamplingScreen from "../sampling";
import { samplingFor, useSamplingStore } from "../../lib/store/sampling-store";

// React Native loads each part at first use; here, so that the first test does not pay for it.
void [ScrollView, Switch, Text, TextInput, TouchableOpacity];

let tree: ReactTestRenderer;
const mount = async (conversationId?: string) => {
  if (conversationId) mockParams.conversationId = conversationId;
  else delete mockParams.conversationId;
  await act(async () => { tree = renderer.create(<SamplingScreen />); });
};
const find = (testID: string) => tree.root.findAll((n) => n.props.testID === testID);
const press = (testID: string) => act(async () => { find(testID).find((n) => n.props.onPress)!.props.onPress(); });
const type = (testID: string, text: string) =>
  act(async () => { find(testID).find((n) => n.props.onChangeText)!.props.onChangeText(text); });
const textOf = (testID: string) => find(testID).find((n) => n.type === ("Text" as never))?.props.children;

beforeEach(() => {
  for (const key of Object.keys(mockStored)) delete mockStored[key];
  mockLane = "llama_cpp";
  mockBroken = false;
  mockWriteBroken = false;
  useSamplingStore.setState({ user: null, presets: null, byConversation: {} });
});
afterEach(() => act(async () => tree.unmount()));

it("says at a small limit that it is little for a task with many rules", async () => {
  await mount("c1");
  await press("thinking-512");
  expect(textOf("thinking-small")).toContain("choose at least 2,048");
  await press("thinking-2048");
  expect(find("thinking-small")).toHaveLength(0);
  mockChat.messages = [{ role: "user", content: "Rule. ".repeat(300) }];
  await press("thinking-1024");
  expect(textOf("thinking-small")).toContain("The last message in this chat");
  mockChat.messages = [];
  await type("thinking-own", "77");
  await press("thinking-own-use");
  expect((await samplingFor("c1", null))?.thinking).toBe(77);
  await press("thinking-on");
  expect(textOf("thinking-none")).toContain("leave no room for an answer");
});

it("sets a default for all chats, a value for one chat, and resets each", async () => {
  await mount();
  await press("sampling-preset-creative");
  expect(await samplingFor("c1", null)).toEqual({ temperature: 1, topP: 0.95 });
  await act(async () => tree.unmount());

  await mount("c1");
  await press("sampling-advanced");
  expect(textOf("sampling-now-temperature")).toBe("In use: 1 (your default for all chats)");
  await type("sampling-temperature", "0,2");
  expect(textOf("sampling-now-temperature")).toBe("In use: 0.2 (this chat)");
  expect(await samplingFor("c1", null)).toEqual({ temperature: 0.2, topP: 0.95 });
  expect(await samplingFor("c2", null)).toEqual({ temperature: 1, topP: 0.95 });
  expect(mockStored.c1).toBe('{"temperature":0.2}');
  await press("sampling-reset-temperature");
  expect(mockStored.c1).toBeNull();
  expect(textOf("sampling-now-temperature")).toBe("In use: 1 (your default for all chats)");
  await type("sampling-topK", "20");
  await press("sampling-reset-all");
  expect(await samplingFor("c1", null)).toEqual({ temperature: 1, topP: 0.95 });
});

it("warns about an extreme value but takes it, and keeps the last one on nonsense", async () => {
  await mount();
  await press("sampling-advanced");
  await type("sampling-temperature", "3");
  expect(find("sampling-warning-temperature").length).toBeGreaterThan(0);
  await type("sampling-temperature", "300");
  expect(useSamplingStore.getState().user).toEqual({ temperature: 3 });
  await type("sampling-temperature", "");
  expect(useSamplingStore.getState().user).toEqual({});
});

it("shows what the engine does not take instead of ignoring it", async () => {
  mockLane = "qualcomm_npu";
  mockStored.chat_sampling = '{"minP":0.1}';
  await mount();
  await press("sampling-advanced");
  expect(find("sampling-unavailable-minP").length).toBeGreaterThan(0);
  expect(find("sampling-unavailable-penaltyLastN").length).toBeGreaterThan(0);
  expect(find("sampling-minP")).toHaveLength(0);
  expect(find("sampling-topK").length).toBeGreaterThan(0);
  expect(JSON.stringify(tree.toJSON())).toContain("Your value 0.1 is kept, but not used now.");
});

it("saves, uses and deletes an own style", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  await mount();
  await press("sampling-advanced");
  await type("sampling-topK", "30");
  await type("sampling-preset-name", " Mine ");
  await press("sampling-preset-save");
  await press("sampling-preset-none");
  await press("sampling-own-Mine");
  expect(useSamplingStore.getState().user).toEqual({ topK: 30 });
  await press("sampling-delete-Mine");
  await act(async () => alert.mock.calls[0][2]![1].onPress!());
  expect(mockStored.chat_sampling_presets).toBe("[]");
  expect(useSamplingStore.getState().user).toEqual({ topK: 30 });
});

it("offers nothing when the stored values cannot be read", async () => {
  mockBroken = true;
  await mount();
  expect(find("sampling-error").length).toBeGreaterThan(0);
  expect(find("sampling-preset-none")).toHaveLength(0);
});

it("reverts sampling and keeps preset draft name when saving fails", async () => {
  await mount();
  await press("sampling-preset-creative");
  expect(useSamplingStore.getState().user).toEqual({ temperature: 1, topP: 0.95 });

  mockWriteBroken = true;
  await press("sampling-preset-precise");
  expect(useSamplingStore.getState().user).toEqual({ temperature: 1, topP: 0.95 });
  expect(find("sampling-error").length).toBeGreaterThan(0);

  await press("sampling-advanced");
  await type("sampling-preset-name", "KeepMe");
  await press("sampling-preset-save");
  expect(useSamplingStore.getState().presets).toEqual([]);
  expect(find("sampling-preset-name").find((n) => n.props.value !== undefined)?.props.value).toBe("KeepMe");
});
