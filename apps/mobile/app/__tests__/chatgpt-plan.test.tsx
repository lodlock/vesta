// Settings → Frontier providers → ChatGPT plan, over REAL SQLite with the native bridge
// mocked: disconnected, signing in / cancel, the account states, Add account, the model picker
// (selected model disappearing), and Manage usage opening ChatGPT's usage settings.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, Linking, Text, TouchableOpacity } from "react-native";
import { expoSqliteOver, tempSqliteFile } from "../../lib/storage/__tests__/real-sqlite";
import { getDatabase } from "../../lib/storage/database";
import ChatGptPlanScreen from "../chatgpt-plan";
import { useChatGptPlanStore } from "../../lib/store/chatgpt-plan-store";
import * as profiles from "../../lib/chatgpt-plan/profiles";

// jest.mock calls are hoisted above the imports.
let mockDb: ReturnType<typeof expoSqliteOver> | null = null;
jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

const mockSignIn = jest.fn();
const mockCancel = jest.fn(async () => undefined);
const mockSignOut = jest.fn();
const mockDiscover = jest.fn();
jest.mock("../../lib/native/chatgpt-auth", () => ({ chatGptAuthAvailable: () => true }));
jest.mock("../../lib/chatgpt-plan/service", () => ({
  chatGptPlanServices: () => ({ signIn: { signIn: mockSignIn, cancel: mockCancel }, credentials: { signOut: mockSignOut } }),
  refreshChatGptModels: (id: string) => mockDiscover(id),
}));

let file: ReturnType<typeof tempSqliteFile>;
const trees: ReactTestRenderer[] = [];

beforeAll(() => {
  file = tempSqliteFile();
  mockDb = expoSqliteOver(file.raw);
});
beforeEach(async () => {
  await getDatabase();
  file.raw.exec("DELETE FROM chatgpt_plan_profiles; DELETE FROM chatgpt_plan_models; DELETE FROM config WHERE key = 'chatgpt_plan_active_profile';");
  useChatGptPlanStore.setState({ signIn: { kind: "idle" }, lastSignIn: null, lastSignOut: null, lastDiscovery: null, busy: false, error: null });
  [mockSignIn, mockCancel, mockSignOut, mockDiscover].forEach((m) => m.mockReset());
  mockCancel.mockResolvedValue(undefined);
});
afterEach(() => {
  trees.splice(0).forEach((t) => act(() => t.unmount()));
});
afterAll(() => file.dispose());

const walk = (v: unknown): string => Array.isArray(v) ? v.map(walk).join("")
  : typeof v === "string" || typeof v === "number" ? String(v) : "";
const texts = (tree: ReactTestRenderer) => tree.root.findAllByType(Text).map((t) => walk(t.props.children));
const button = (tree: ReactTestRenderer, label: string) => tree.root.findAllByType(TouchableOpacity).find((x) => x.props.accessibilityLabel === label);

async function mount() {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = renderer.create(<ChatGptPlanScreen />); });
  await act(async () => { await useChatGptPlanStore.getState().load(); });
  trees.push(tree);
  return tree;
}
async function press(tree: ReactTestRenderer, label: string) {
  const b = button(tree, label);
  if (!b) throw new Error(`no button ${label}`);
  await act(async () => { await b.props.onPress(); });
}

async function profile(id: string, clientId: string, planState: "granted" | "not_granted", credentialState: "present" | "needs_reauth" = "present") {
  await profiles.createRegistration({ id, clientId, hostId: "urn:uuid:h", now: 1 });
  await profiles.recordSignedIn(id, { issuer: "https://auth.openai.com", subject: `s-${id}`, email: `${id}@example.com`, displayName: null,
    session: { grantedScopes: [], planState, accessExpiresAt: null, earliestRefreshAt: null, earliestRefreshAtRaw: null },
    hostId: "urn:uuid:h", outcome: "signed_in", now: 1 });
  if (credentialState !== "present") await profiles.setCredentialState(id, credentialState, 2);
}

it("disconnected: offers Continue with ChatGPT; signing in shows Cancel, which cancels the transaction", async () => {
  let finish!: (r: unknown) => void;
  mockSignIn.mockImplementation(() => new Promise((r) => { finish = r; }));
  const tree = await mount();
  expect(texts(tree)).toContain("Disconnected");
  await act(async () => { void button(tree, "chatgpt-continue")!.props.onPress(); });
  expect(mockSignIn).toHaveBeenCalledWith({ kind: "new" });
  expect(texts(tree)).toContain("Signing in…");
  await press(tree, "chatgpt-cancel");
  expect(mockCancel).toHaveBeenCalled();
  await act(async () => { finish({ kind: "cancelled" }); });
  expect(texts(tree)).toContain("Sign-in cancelled.");
  expect(texts(tree)).not.toContain("Signing in…");
});

it("connected identity without plan permission is shown as such, with Reconnect and no model picker", async () => {
  await profile("a", "oaiapp_a", "not_granted");
  await profiles.setActiveProfileId("a");
  const tree = await mount();
  expect(texts(tree)).toContain("Signed in, but plan usage was not authorized for LODNARB. Reconnect to grant it.");
  expect(button(tree, "chatgpt-reconnect-a")).toBeTruthy();
  expect(button(tree, "chatgpt-refresh-models")).toBeUndefined();
});

it("using the plan: picker lists visibility=list in server order; a vanished selection is UNAVAILABLE", async () => {
  await profile("a", "oaiapp_a", "granted");
  await profiles.setActiveProfileId("a");
  await profiles.replaceModels("a", [
    { slug: "gpt-b", displayName: "GPT B", visibility: "list" },
    { slug: "hidden", displayName: "Hidden", visibility: "hide" },
    { slug: "gpt-a", displayName: "GPT A", visibility: "list" },
  ], 10);
  await profiles.setSelectedModel("a", "gone-model", 11);
  const tree = await mount();
  expect(texts(tree)).toContain("Using ChatGPT plan");
  const models = tree.root.findAllByType(TouchableOpacity).map((b) => b.props.accessibilityLabel).filter((l: string) => l.startsWith("chatgpt-model-"));
  expect(models).toEqual(["chatgpt-model-gpt-b", "chatgpt-model-gpt-a"]);
  expect(texts(tree).some((t) => t.includes("The selected model (gone-model) is no longer offered"))).toBe(true);
  await press(tree, "chatgpt-model-gpt-a");
  expect((await profiles.getProfile("a"))!.selectedModelSlug).toBe("gpt-a");
  // Manage usage opens ChatGPT's usage settings in the browser; no reset time is shown.
  // RN 0.88 types Linking.openURL as Promise<void>.
  const openURL = jest.spyOn(Linking, "openURL").mockResolvedValue(undefined);
  expect(button(tree, "chatgpt-manage-usage")!.props.disabled).toBeFalsy();
  await press(tree, "chatgpt-manage-usage");
  expect(openURL).toHaveBeenCalledWith("https://chatgpt.com/settings/usage");
  openURL.mockRestore();
});

it("needs reconnect, saved accounts, switching the active account refreshes its models, Add account", async () => {
  await profile("a", "oaiapp_a", "granted");
  await profile("b", "oaiapp_b", "granted", "needs_reauth");
  await profiles.setActiveProfileId("b");
  mockDiscover.mockResolvedValue({ status: "ok", listed: 0, total: 0, skipped: 0 });
  const tree = await mount();
  expect(texts(tree)).toContain("Needs reconnect: the saved sign-in is no longer valid.");
  expect(texts(tree)).toContain("Saved accounts");
  await press(tree, "chatgpt-use-a");
  expect(await profiles.getActiveProfileId()).toBe("a");
  expect(mockDiscover).toHaveBeenCalledWith("a");
  expect((await profiles.listProfiles()).map((p) => p.id)).toEqual(["a", "b"]);
  mockSignIn.mockResolvedValue({ kind: "cancelled" });
  await press(tree, "chatgpt-add");
  expect(mockSignIn).toHaveBeenCalledWith({ kind: "new" });
});

it("sign out reports an unconfirmed remote revocation honestly", async () => {
  await profile("a", "oaiapp_a", "granted");
  await profiles.setActiveProfileId("a");
  mockSignOut.mockResolvedValue({ revocation: "not_confirmed" });
  const tree = await mount();
  await press(tree, "chatgpt-signout-a");
  expect(mockSignOut).toHaveBeenCalledWith("a");
  expect(texts(tree)).toContain("Signed out locally. Remote revocation could not be confirmed.");
});

it("a signed-out retained account is the SELECTED account, not an active one, and offers Reconnect", async () => {
  await profile("a", "oaiapp_a", "granted");
  await profiles.setActiveProfileId("a");
  await profiles.recordSignedOut("a", "confirmed", 3);
  const tree = await mount();
  const all = texts(tree);
  expect(all.some((t) => t.startsWith("Active account"))).toBe(false);
  expect(all).toContain("Selected account · a@example.com");
  expect(all).toContain("Signed out · account retained");
  expect(button(tree, "chatgpt-reconnect-a")).toBeTruthy();
  expect(button(tree, "chatgpt-reauthorize-a")).toBeUndefined();
  // The registration is kept.
  expect((await profiles.getProfile("a"))!.clientId).toBe("oaiapp_a");
});

it("a healthy account says Connected and offers an optional Reauthorize on the same profile", async () => {
  await profile("a", "oaiapp_a", "granted");
  await profiles.setActiveProfileId("a");
  const tree = await mount();
  expect(texts(tree)).toContain("Connected · ChatGPT plan");
  expect(button(tree, "chatgpt-reconnect-a")).toBeUndefined();
  expect(texts(tree).some((t) => t.startsWith("Reauthorize is optional"))).toBe(true);
  mockSignIn.mockResolvedValue({ kind: "cancelled" });
  await press(tree, "chatgpt-reauthorize-a");
  // The existing reauthorization path for THIS profile — never a new sign-in.
  expect(mockSignIn).toHaveBeenCalledWith({ kind: "reauth", profileId: "a" });
  expect(mockSignIn).not.toHaveBeenCalledWith({ kind: "new" });
  expect((await profiles.listProfiles()).map((p) => p.id)).toEqual(["a"]);
});

it("reports cancelSignIn and openURL failures instead of dropping them silently", async () => {
  let finish!: (r: unknown) => void;
  mockSignIn.mockImplementation(() => new Promise((r) => { finish = r; }));
  mockCancel.mockRejectedValueOnce(new Error("cancel failed"));
  const tree = await mount();
  await act(async () => { void button(tree, "chatgpt-continue")!.props.onPress(); });
  await press(tree, "chatgpt-cancel");
  expect(texts(tree)).toContain("cancel failed");
  await act(async () => { finish({ kind: "cancelled" }); });

  await profile("a", "oaiapp_a", "granted");
  await profiles.setActiveProfileId("a");
  const tree2 = await mount();
  const linkSpy = jest.spyOn(Linking, "openURL").mockRejectedValueOnce(new Error("no browser"));
  const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  try {
    await press(tree2, "chatgpt-manage-usage");
    expect(alertSpy).toHaveBeenCalledWith(
      "Could not open link",
      "No browser opened this page. no browser",
    );
  } finally {
    linkSpy.mockRestore();
    alertSpy.mockRestore();
  }
});
