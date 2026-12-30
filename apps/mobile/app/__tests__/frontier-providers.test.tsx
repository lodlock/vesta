// The advanced frontier-provider editor, end to end over REAL SQLite: the screen writes only
// the user layer through catalog-store, and what it shows comes from the resolver.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Text, TextInput, TouchableOpacity } from "react-native";
import { expoSqliteOver, tempSqliteFile } from "../../lib/storage/__tests__/real-sqlite";
import FrontierProvidersScreen from "../frontier-providers";
import * as plan from "../../lib/chatgpt-plan/profiles";

let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));
const mockPush = jest.fn();
jest.mock("expo-router", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useEffect } = require("react") as typeof import("react");
  return {
    useRouter: () => ({ navigate: mockPush }),
    // Focus = mount, for a screen rendered on its own.
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});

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
  file.raw.exec("DELETE FROM chatgpt_plan_profiles; DELETE FROM chatgpt_plan_models; DELETE FROM config WHERE key = 'chatgpt_plan_active_profile';");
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
/** The error line inside one FormField's own block, or undefined. */
const fieldError = (tree: ReactTestRenderer, testID: string): string | undefined => {
  const block = tree.root.findAllByProps({ testID: `${testID}-field` })[0];
  const line = block.findAllByType(Text).find((t) => t.props.testID === `${testID}-error`);
  return line ? walk(line.props.children) : undefined;
};
const customCount = () => (file.raw.prepare("SELECT COUNT(*) AS n FROM frontier_custom_providers").get() as { n: number }).n;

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
  // Shown at the Provider ID field, not as a screen-level banner.
  expect(fieldError(tree, "add-id")).toBe("Another provider already uses this Provider ID. Choose a different one.");
  expect(tree.root.findAllByProps({ testID: "frontier-error" })).toHaveLength(0);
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

// ── Root cards: operational account state beside, not instead of, catalog policy ──

async function planProfile(id: string, planState: "granted" | "not_granted" = "granted") {
  await plan.createRegistration({ id, clientId: `oaiapp_${id}`, hostId: "urn:uuid:h", now: 1 });
  await plan.recordSignedIn(id, { issuer: "https://auth.openai.com", subject: `s-${id}`, email: `${id}@example.com`, displayName: null,
    session: { grantedScopes: [], planState, accessExpiresAt: null, earliestRefreshAt: null, earliestRefreshAtRaw: null },
    hostId: "urn:uuid:h", outcome: "signed_in", now: 1 });
  await plan.setActiveProfileId(id);
}
const accountLine = (tree: ReactTestRenderer, id: string) => {
  const found = tree.root.findAllByProps({ testID: `frontier-account-${id}` });
  return found.length ? walk(found[0].props.children) : null;
};

describe("root card operational state", () => {
  it("untouched: ChatGPT says not signed in; providers with no account concept show no account line at all", async () => {
    const tree = await mount();
    expect(accountLine(tree, "chatgpt")).toBe("Account: ChatGPT plan · not signed in");
    for (const id of ["claude", "gemini", "perplexity", "grok", "deepseek"]) expect(accountLine(tree, id)).toBeNull();
    // Catalog policy is still its own, separate line.
    expect(texts(card(tree, "chatgpt"))).toContain("Allowed by catalog policy");
    expect(texts(card(tree, "claude"))).toContain("Allowed by catalog policy");
  });

  it("connected", async () => {
    await planProfile("a");
    const tree = await mount();
    expect(accountLine(tree, "chatgpt")).toBe("Account: Connected · ChatGPT plan");
    expect(texts(card(tree, "chatgpt"))).toContain("Allowed by catalog policy");
  });

  it("signed out, registration retained", async () => {
    await planProfile("a");
    await plan.recordSignedOut("a", "confirmed", 2);
    expect(accountLine(await mount(), "chatgpt")).toBe("Account: Signed out · account retained");
  });

  it("needs reconnect", async () => {
    await planProfile("a");
    await plan.setCredentialState("a", "needs_reauth", 2);
    expect(accountLine(await mount(), "chatgpt")).toBe("Account: Needs reconnect");
  });

  it("plan not authorized", async () => {
    await planProfile("a", "not_granted");
    expect(accountLine(await mount(), "chatgpt")).toBe("Account: Plan not authorized");
  });

  it("usage limited", async () => {
    await planProfile("a");
    await plan.recordApiError("a", "usage_limit_reached", true, 2);
    expect(accountLine(await mount(), "chatgpt")).toBe("Account: Usage limited · ChatGPT plan");
  });
});

// ── Add custom provider: every field labelled from the template's own schema ──

const field = (tree: ReactTestRenderer, testID: string) => tree.root.findAllByType(TextInput).find((x) => x.props.testID === testID);
const fieldLabel = (tree: ReactTestRenderer, testID: string) =>
  walk(tree.root.findAllByProps({ testID: `${testID}-field` })[0].findAllByType(Text)[0].props.children);

describe("custom provider form", () => {
  it("OpenAI-compatible API: Provider ID, Display name and Base URL, each with a persistent label and an example", async () => {
    const tree = await mount();
    await press(tree, "template-openai_compatible_api");
    expect(fieldLabel(tree, "add-id")).toBe("Provider ID");
    expect(fieldLabel(tree, "add-name")).toBe("Display name");
    expect(fieldLabel(tree, "add-extra")).toBe("Base URL");
    // Accessible names are the labels, not the placeholders.
    expect(field(tree, "add-id")!.props.accessibilityLabel).toBe("Provider ID");
    expect(field(tree, "add-name")!.props.accessibilityLabel).toBe("Display name");
    expect(field(tree, "add-extra")!.props.accessibilityLabel).toBe("Base URL");
    expect(field(tree, "add-id")!.props.placeholder).toBe("lan-lmstudio");
    expect(field(tree, "add-name")!.props.placeholder).toBe("Living-room LM Studio");
    // The base URL excludes /v1 because the template's endpoint paths already carry it.
    expect(field(tree, "add-extra")!.props.placeholder).toBe("http://192.168.1.10:1234");
    expect(texts(tree.root).some((t) => t.includes("/v1/chat/completions and /v1/models"))).toBe(true);
    expect(texts(tree.root)).toContain("Models are added after the provider is created, from its card.");
    // The example values are accepted by the schema they describe.
    await type(tree, "add-id", "lan-lmstudio");
    await type(tree, "add-name", "Living-room LM Studio");
    await type(tree, "add-extra", "http://192.168.1.10:1234");
    await press(tree, "add-create");
    expect(tree.root.findAllByProps({ testID: "frontier-error" })).toHaveLength(0);
    expect(card(tree, "lan-lmstudio")).toBeTruthy();
  });

  it("switching template shows that template's field set", async () => {
    const tree = await mount();
    await press(tree, "template-android_app_handoff");
    expect(fieldLabel(tree, "add-extra")).toBe("Android package");
    expect(field(tree, "add-extra")!.props.placeholder).toBe("com.example.notes");
    await press(tree, "template-deep_link");
    expect(fieldLabel(tree, "add-extra")).toBe("Link URI");
    await press(tree, "template-custom_local");
    // Needs nothing beyond id and name.
    expect(field(tree, "add-extra")).toBeUndefined();
    expect(fieldLabel(tree, "add-id")).toBe("Provider ID");
    expect(fieldLabel(tree, "add-name")).toBe("Display name");
  });

  it("model fields are labelled, and only the context window is optional", async () => {
    const tree = await mount();
    await press(tree, "template-custom_local");
    await type(tree, "add-id", "local-thing");
    await type(tree, "add-name", "Local thing");
    await press(tree, "add-create");
    await press(tree, "open-local-thing");
    expect(fieldLabel(tree, "model-id-local-thing")).toBe("Model ID");
    expect(fieldLabel(tree, "model-name-local-thing")).toBe("Display name");
    expect(field(tree, "model-context-local-thing")!.props.accessibilityLabel).toBe("Context window (tokens) (optional)");
    expect(field(tree, "model-id-local-thing")!.props.accessibilityLabel).toBe("Model ID");
  });

  it("Create with every field empty: each field shows its own friendly error, nothing is stored", async () => {
    const tree = await mount();
    await press(tree, "template-openai_compatible_api");
    await press(tree, "add-create");
    expect(fieldError(tree, "add-id")).toBe("Provider ID is required.");
    expect(fieldError(tree, "add-name")).toBe("Display name is required.");
    expect(fieldError(tree, "add-extra")).toBe("Base URL is required. Example: http://192.168.1.10:1234");
    // No raw schema text anywhere on screen, and no screen-level banner.
    expect(texts(tree.root).some((t) => /must match|provider\.id|\^\[a-z\]|Invalid custom provider/.test(t))).toBe(false);
    expect(tree.root.findAllByProps({ testID: "frontier-error" })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: "add-form-error" })).toHaveLength(0);
    expect(customCount()).toBe(0);
    // Labels, examples and helper text are still there beside the errors.
    expect(fieldLabel(tree, "add-extra")).toBe("Base URL");
    expect(field(tree, "add-extra")!.props.placeholder).toBe("http://192.168.1.10:1234");
    expect(texts(tree.root).some((t) => t.startsWith("The server root, without /v1"))).toBe(true);
  });

  it("malformed Provider ID and Base URL: refused at those fields; the valid name has no error; fixing them creates", async () => {
    const tree = await mount();
    await press(tree, "template-openai_compatible_api");
    await type(tree, "add-id", "LAN Studio");
    await type(tree, "add-name", "LAN Studio");
    await type(tree, "add-extra", "192.168.1.10:1234");
    await press(tree, "add-create");
    expect(fieldError(tree, "add-id")).toBe("Use lowercase letters, numbers, - or _, starting with a letter.");
    expect(fieldError(tree, "add-name")).toBeUndefined();
    expect(fieldError(tree, "add-extra")).toBe("Start with http:// or https://, for example http://192.168.1.10:1234");
    expect(customCount()).toBe(0);
    // The values stay in the form so they can be corrected.
    expect(field(tree, "add-id")!.props.value).toBe("LAN Studio");

    // Editing one field clears only that field's error.
    await type(tree, "add-id", "lan-studio");
    expect(fieldError(tree, "add-id")).toBeUndefined();
    expect(fieldError(tree, "add-extra")).toBeDefined();

    await type(tree, "add-extra", "http://192.168.1.10:1234/?token=x");
    await press(tree, "add-create");
    expect(fieldError(tree, "add-extra")).toBe("Base URL cannot contain a query (?…) or fragment (#…).");
    expect(customCount()).toBe(0);

    await type(tree, "add-extra", "http://192.168.1.10:1234");
    await press(tree, "add-create");
    expect(card(tree, "lan-studio")).toBeTruthy();
    expect(customCount()).toBe(1);
  });

  it("switching template clears the previous template's errors", async () => {
    const tree = await mount();
    await press(tree, "template-openai_compatible_api");
    await press(tree, "add-create");
    expect(fieldError(tree, "add-id")).toBeDefined();
    await press(tree, "template-custom_local");
    expect(fieldError(tree, "add-id")).toBeUndefined();
  });

  it("the form is inside the keyboard-aware scroll view, which keeps taps for the Create button", async () => {
    const tree = await mount();
    const scroll = tree.root.findAllByProps({ testID: "frontier-scroll" }).find((n) => n.props.keyboardShouldPersistTaps);
    expect(scroll?.props.keyboardShouldPersistTaps).toBe("handled");
  });

  it("clears context window, refuses blank display name on edit, and confirms before deleting a model", async () => {
    const tree = await mount();
    await press(tree, "template-openai_compatible_api");
    await type(tree, "add-id", "local-llm");
    await type(tree, "add-name", "Local LLM");
    await type(tree, "add-extra", "http://192.168.1.10:1234");
    await press(tree, "add-create");
    await press(tree, "open-local-llm");

    await type(tree, "model-id-local-llm", "m1");
    await type(tree, "model-name-local-llm", "Model One");
    await type(tree, "model-context-local-llm", "32768");
    await press(tree, "save-model-local-llm");
    expect(texts(card(tree, "local-llm")).join(" ")).toContain("32768");

    await press(tree, "edit-model-local-llm-m1");
    await type(tree, "model-name-local-llm", "");
    await press(tree, "save-model-local-llm");
    expect(texts(tree.root).join(" ")).toContain("Display name cannot be empty.");

    await type(tree, "model-name-local-llm", "Model One");
    await type(tree, "model-context-local-llm", "");
    await press(tree, "save-model-local-llm");
    expect(texts(card(tree, "local-llm")).join(" ")).not.toContain("32768");

    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    try {
      await press(tree, "delete-model-local-llm-m1");
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(texts(card(tree, "local-llm")).join(" ")).toContain("Model One");
      await act(async () => { await alertSpy.mock.calls[0][2]![1].onPress!(); });
      expect(texts(card(tree, "local-llm")).join(" ")).not.toContain("Model One");
    } finally {
      alertSpy.mockRestore();
    }
  });
});
