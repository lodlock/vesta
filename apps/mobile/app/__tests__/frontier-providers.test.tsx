// The advanced frontier-provider editor, end to end over REAL SQLite: the screen writes only
// the user layer through catalog-store, and what it shows comes from the resolver.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text, TextInput, TouchableOpacity } from "react-native";
import { expoSqliteOver, tempSqliteFile } from "../../lib/storage/__tests__/real-sqlite";
import FrontierProvidersScreen from "../frontier-providers";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
const mockPush = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush }) }));

let file: ReturnType<typeof tempSqliteFile>;
const trees: ReactTestRenderer[] = [];

// One database for the suite (`database.ts` caches its handle); each test starts from an
// empty user layer.
beforeAll(() => {
  file = tempSqliteFile();
  mockDb = expoSqliteOver(file.raw);
});
beforeEach(async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  await (require("../../lib/storage/database") as typeof import("../../lib/storage/database")).getDatabase();
  file.raw.exec("DELETE FROM frontier_provider_overrides; DELETE FROM frontier_custom_models; DELETE FROM frontier_custom_providers;");
});
afterEach(() => {
  trees.splice(0).forEach((t) => act(() => t.unmount()));
});
afterAll(() => {
  file.dispose();
});

const walk = (v: unknown): string => Array.isArray(v) ? v.map(walk).join("")
  : typeof v === "string" || typeof v === "number" ? String(v) : "";
const texts = (node: ReactTestRenderer["root"]) => node.findAllByType(Text).map((t) => walk(t.props.children));

async function mount() {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = renderer.create(<FrontierProvidersScreen />); });
  trees.push(tree);
  return tree;
}
async function press(tree: ReactTestRenderer, label: string) {
  const b = tree.root.findAllByType(TouchableOpacity).find((x) => x.props.accessibilityLabel === label);
  if (!b) throw new Error(`no button ${label}`);
  await act(async () => { await b.props.onPress(); });
}
async function type(tree: ReactTestRenderer, testID: string, value: string) {
  const input = tree.root.findAllByType(TextInput).find((x) => x.props.testID === testID)!;
  await act(async () => { input.props.onChangeText(value); });
}
const card = (tree: ReactTestRenderer, id: string) => tree.root.findAllByProps({ testID: `frontier-provider-${id}` })[0];

it("shows the shipped providers with inherited state and no overrides", async () => {
  const tree = await mount();
  for (const id of ["chatgpt", "claude", "gemini", "perplexity", "grok", "deepseek"]) expect(card(tree, id)).toBeTruthy();
  await press(tree, "open-perplexity");
  const lines = texts(card(tree, "perplexity"));
  expect(lines).toContain("Submission: auto_submit (device_verified, observed)");
  expect(lines).toContain("Effective: on · Base: on · Override: none");
});

it("disables ChatGPT Voice through an override, shows base vs override, and resets to inherited", async () => {
  const tree = await mount();
  await press(tree, "open-chatgpt");
  await press(tree, "tri-chatgpt-app_voice-enabled-disabled");
  let voice = tree.root.findAllByProps({ testID: "frontier-transport-chatgpt-app_voice" })[0];
  expect(texts(voice)).toContain("Effective: off · Base: on · Override: user (disabled)");
  expect(texts(voice).some((l) => l.startsWith("Blocked: Transport disabled (user)"))).toBe(true);
  expect(file.raw.prepare("SELECT patch FROM frontier_provider_overrides").all()).toEqual([
    { patch: JSON.stringify({ version: 1, transports: { app_voice: { enabled: "disabled" } } }) },
  ]);

  await press(tree, "reset-chatgpt");
  voice = tree.root.findAllByProps({ testID: "frontier-transport-chatgpt-app_voice" })[0];
  expect(texts(voice)).toContain("Effective: on · Base: on · Override: none");
  expect(file.raw.prepare("SELECT COUNT(*) AS n FROM frontier_provider_overrides").get()).toEqual({ n: 0 });
});

it("adds a custom provider from a template, adds and edits a model, then deletes the provider", async () => {
  const tree = await mount();
  await press(tree, "template-openai_compatible_api");
  await type(tree, "add-id", "lan-qwen");
  await type(tree, "add-name", "LAN Qwen");
  await type(tree, "add-extra", "http://192.168.1.20:8080");
  await press(tree, "add-create");
  expect(card(tree, "lan-qwen")).toBeTruthy();

  await press(tree, "open-lan-qwen");
  await type(tree, "model-id-lan-qwen", "qwen2.5:7b");
  await type(tree, "model-name-lan-qwen", "Qwen 2.5");
  await type(tree, "model-context-lan-qwen", "32768");
  await press(tree, "save-model-lan-qwen");
  expect(texts(card(tree, "lan-qwen"))).toContain("Qwen 2.5 (qwen2.5:7b) · context 32768 (custom, declared)");

  await press(tree, "edit-model-lan-qwen-qwen2.5:7b");
  await type(tree, "model-context-lan-qwen", "8192");
  await press(tree, "save-model-lan-qwen");
  expect(texts(card(tree, "lan-qwen"))).toContain("Qwen 2.5 (qwen2.5:7b) · context 8192 (custom, declared)");

  await press(tree, "delete-lan-qwen");
  await press(tree, "confirm-delete-lan-qwen");
  expect(tree.root.findAllByProps({ testID: "frontier-provider-lan-qwen" })).toHaveLength(0);
  expect(file.raw.prepare("SELECT COUNT(*) AS n FROM frontier_custom_models").get()).toEqual({ n: 0 });
});

it("shows a validation error and stores nothing when a custom provider collides with a shipped one", async () => {
  const tree = await mount();
  await press(tree, "template-custom_local");
  await type(tree, "add-id", "chatgpt");
  await type(tree, "add-name", "Mine");
  await press(tree, "add-create");
  const err = tree.root.findAllByProps({ testID: "frontier-error" })[0];
  expect(walk(err.props.children)).toMatch(/shipped provider/);
  expect(file.raw.prepare("SELECT COUNT(*) AS n FROM frontier_custom_providers").get()).toEqual({ n: 0 });
  // The shipped record is unchanged and offers no delete.
  await press(tree, "open-chatgpt");
  expect(tree.root.findAllByType(TouchableOpacity).some((b) => b.props.accessibilityLabel === "delete-chatgpt")).toBe(false);
});

it("ChatGPT's plan transport is not a handoff: no 'Ask before handoff', and it links to the account screen", async () => {
  const tree = await mount();
  await press(tree, "open-chatgpt");
  const block = tree.root.findAllByProps({ testID: "frontier-transport-chatgpt-plan_oauth" })[0];
  const lines = texts(block);
  expect(lines[0]).toBe("ChatGPT plan (Sign in with ChatGPT) · account_plan_api");
  expect(lines).not.toContain("Ask before handoff");
  expect(block.findAllByProps({ testID: "tri-chatgpt-plan_oauth-confirm" })).toHaveLength(0);
  // The app handoffs keep their confirmation control.
  expect(tree.root.findAllByProps({ testID: "tri-chatgpt-app_text_send-confirm" }).length).toBeGreaterThan(0);
  await press(tree, "open-chatgpt-plan");
  expect(mockPush).toHaveBeenCalledWith("/chatgpt-plan");
});
