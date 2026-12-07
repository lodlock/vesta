// The native half of explicit provider handoff: the wire shape, error mapping, the TS bridge
// against a mocked SystemActionsModule, and the Kotlin/plugin sources themselves (asserted the
// way this repo pins native behavior it cannot run under Jest).

import * as fs from "fs";
import * as path from "path";

// Built inside the factory: imports are hoisted above any `const` in this file.
jest.mock("react-native", () => {
  const emitted: { name: string; cb: (e: unknown) => void }[] = [];
  return {
    NativeModules: { SystemActionsModule: {
      launchProviderHandoff: jest.fn(),
      getHandoffDeviceState: jest.fn(),
      addListener: jest.fn(),
      removeListeners: jest.fn(),
    } },
    Platform: { OS: "android" },
    AppState: { currentState: "active", addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
    NativeEventEmitter: class {
      addListener(name: string, cb: (e: unknown) => void) {
        emitted.push({ name, cb });
        return { remove: jest.fn() };
      }
    },
    __emitted: emitted,
  };
});
jest.mock("../../storage/database", () => ({ getMessages: jest.fn(async () => []), getConfig: jest.fn() }));

import { emptyPatch, setTransportToggle } from "../../frontier/overrides";
import { parseCustomProvider } from "../../frontier/records";
import { EMPTY_OVERLAY, resolveCatalog, type CatalogOverlay } from "../../frontier/resolver";
import { SHIPPED_CATALOG } from "../../frontier/shipped-catalog";
import { customProviderFromTemplate } from "../../frontier/templates";
import { ANDROID_INTENT_ACTIONS } from "../../frontier/types";
import { launchNativeHandoff, readHandoffDeviceState } from "../../native/provider-handoff";
import { launchOutcomeOf, toNativeRequest, type NativeLaunchResult } from "../native-request";
import { EXTRA_PROCESS_TEXT, EXTRA_TEXT } from "../plan";
import {
  __setHandoffServiceForTests,
  confirmHandoff,
  deviceHandoffPorts,
  installHandoffDeviceObservers,
  onHeldHandoffsSettled,
  tryExplicitProviderHandoff,
} from "../service";
import type { HandoffOrigin } from "../pending";
import { handoffTraces } from "../trace";

const rn = jest.requireMock("react-native") as {
  NativeModules: { SystemActionsModule: Record<string, jest.Mock> };
  AppState: { currentState: string; addEventListener: jest.Mock };
  __emitted: { name: string; cb: (e: unknown) => void }[];
};
const mockNative = rn.NativeModules.SystemActionsModule;
const mockAppState = rn.AppState;
const mockEmitted = rn.__emitted;

const NOW = Date.parse("2026-10-28T12:00:00Z");
const MOBILE = path.resolve(__dirname, "../../..");
const KT_DIR = path.join(MOBILE, "native/android/src/main/java/com/postcog/lodnarb");
const read = (p: string) => fs.readFileSync(p, "utf8");

const started = (over: Partial<NativeLaunchResult> = {}) => ({ status: "started", preflight: "unknown", ...over });

beforeEach(() => {
  jest.clearAllMocks();
  mockAppState.addEventListener.mockImplementation(() => ({ remove: jest.fn() }));
  mockAppState.currentState = "active";
  mockNative.getHandoffDeviceState.mockResolvedValue({ keyguard: "unlocked", foreground: true });
  mockNative.launchProviderHandoff.mockResolvedValue(started());
});

describe("wire shape", () => {
  it("SEND / PROCESS_TEXT / VIEW map to the three wire kinds, package kept exactly", () => {
    expect(toNativeRequest({ action: ANDROID_INTENT_ACTIONS.SEND, packageName: "com.openai.chatgpt", mimeType: "text/plain",
      textExtra: { key: EXTRA_TEXT, value: "  exact\ntext " }, dataUri: null }))
      .toEqual({ kind: "send", packageName: "com.openai.chatgpt", mimeType: "text/plain", text: "  exact\ntext ", uri: null });
    expect(toNativeRequest({ action: ANDROID_INTENT_ACTIONS.PROCESS_TEXT, packageName: "Com.Example.App_1", mimeType: "text/plain",
      textExtra: { key: EXTRA_PROCESS_TEXT, value: "x" }, dataUri: null }))
      .toMatchObject({ kind: "process_text", packageName: "Com.Example.App_1" });
    expect(toNativeRequest({ action: ANDROID_INTENT_ACTIONS.VIEW, packageName: "com.openai.chatgpt", mimeType: null,
      textExtra: null, dataUri: "https://chatgpt.com/voice" }))
      .toEqual({ kind: "view", packageName: "com.openai.chatgpt", mimeType: null, text: null, uri: "https://chatgpt.com/voice" });
  });

  it("anything else cannot be expressed: other actions, mismatched extras, missing package", () => {
    const base = { packageName: "com.x.y", mimeType: "text/plain" as const, textExtra: { key: EXTRA_TEXT, value: "x" } as const, dataUri: null };
    expect(toNativeRequest({ ...base, action: "android.intent.action.CALL" as never })).toBeNull();
    expect(toNativeRequest({ ...base, action: "android.intent.action.SENDTO" as never })).toBeNull();
    expect(toNativeRequest({ ...base, action: ANDROID_INTENT_ACTIONS.PROCESS_TEXT })).toBeNull(); // EXTRA_TEXT ≠ process_text
    expect(toNativeRequest({ ...base, action: ANDROID_INTENT_ACTIONS.SEND, packageName: "" })).toBeNull();
    expect(toNativeRequest({ ...base, action: ANDROID_INTENT_ACTIONS.VIEW })).toBeNull();
  });

  it("every native status maps to a distinct outcome; unknown preflight never blocks", () => {
    const r = (status: NativeLaunchResult["status"]): NativeLaunchResult =>
      ({ status, preflight: "unknown", errorClass: "E", message: "m" });
    expect(launchOutcomeOf(r("started"))).toEqual({ kind: "launched", preflight: "unknown" });
    expect(launchOutcomeOf(r("activity_not_found"))).toMatchObject({ kind: "activity_not_found" });
    expect(launchOutcomeOf(r("security_exception"))).toMatchObject({ kind: "security_rejected" });
    expect(launchOutcomeOf(r("invalid_request"))).toMatchObject({ kind: "invalid_request" });
    expect(launchOutcomeOf(r("keyguard_locked"))).toEqual({ kind: "blocked", reason: "keyguard_locked" });
    expect(launchOutcomeOf(r("not_foreground"))).toEqual({ kind: "blocked", reason: "not_foreground" });
    expect(launchOutcomeOf(r("launch_failed"))).toMatchObject({ kind: "failed", errorClass: "E" });
    expect(launchOutcomeOf({ ...r("bridge_error"), errorClass: null })).toMatchObject({ kind: "failed", errorClass: "bridge_error" });
  });
});

describe("TS bridge", () => {
  it("passes the request through and normalizes the answer", async () => {
    mockNative.launchProviderHandoff.mockResolvedValueOnce({ status: "activity_not_found", preflight: "unknown",
      errorClass: "android.content.ActivityNotFoundException", message: "No Activity found" });
    const req = { kind: "send" as const, packageName: "com.x.y", mimeType: "text/plain", text: "hi", uri: null };
    expect(await launchNativeHandoff(req)).toEqual({ status: "activity_not_found", preflight: "unknown",
      errorClass: "android.content.ActivityNotFoundException", message: "No Activity found" });
    expect(mockNative.launchProviderHandoff).toHaveBeenCalledWith(req);
  });

  it("a thrown bridge call or garbage state fails closed", async () => {
    mockNative.launchProviderHandoff.mockRejectedValueOnce(new Error("bridge down"));
    expect(await launchNativeHandoff({ kind: "view", packageName: "a.b", mimeType: null, text: null, uri: "https://x" }))
      .toMatchObject({ status: "bridge_error" });
    mockNative.getHandoffDeviceState.mockRejectedValueOnce(new Error("x"));
    expect(await readHandoffDeviceState()).toEqual({ keyguard: "unknown", foreground: null });
    mockNative.getHandoffDeviceState.mockResolvedValueOnce({ keyguard: "maybe", foreground: "yes" });
    expect(await readHandoffDeviceState()).toEqual({ keyguard: "unknown", foreground: null });
  });
});

describe("end to end through the real device ports", () => {
  const CHAT: HandoffOrigin = { surface: "chat", conversationId: "c1", messageId: "m1" };
  const actor = { surface: "chat" as const, conversationId: "c1" };
  function useCatalog(overlay: CatalogOverlay = EMPTY_OVERLAY) {
    return __setHandoffServiceForTests({ ports: { ...deviceHandoffPorts(), now: () => NOW,
      catalog: async () => resolveCatalog(SHIPPED_CATALOG, overlay, NOW), originStillValid: async () => true } });
  }
  let restore = () => {};
  afterEach(() => restore());

  it("ChatGPT Voice is launched package-pinned, with no unpinned fallback when it fails", async () => {
    restore = useCatalog();
    const r = await tryExplicitProviderHandoff("Open ChatGPT Voice", "en", CHAT);
    mockNative.launchProviderHandoff.mockResolvedValueOnce({ status: "activity_not_found", preflight: "unknown" });
    const done = await confirmHandoff(r!.pendingId!, actor, "en");
    expect(done.status).toBe("app_unavailable");
    expect(mockNative.launchProviderHandoff).toHaveBeenCalledTimes(1);
    expect(mockNative.launchProviderHandoff).toHaveBeenCalledWith({ kind: "view", packageName: "com.openai.chatgpt",
      mimeType: null, text: null, uri: "https://chatgpt.com/voice" });
  });

  it("keyguard showing: the native launcher is never called", async () => {
    restore = useCatalog();
    mockNative.getHandoffDeviceState.mockResolvedValue({ keyguard: "locked", foreground: true });
    const r = await tryExplicitProviderHandoff("Ask ChatGPT hi", "en", CHAT);
    expect((await confirmHandoff(r!.pendingId!, actor, "en")).status).toBe("pending_unlock");
    expect(mockNative.launchProviderHandoff).not.toHaveBeenCalled();
  });

  it("AppState active alone is not foreground eligibility, and vice versa", async () => {
    restore = useCatalog();
    mockNative.getHandoffDeviceState.mockResolvedValue({ keyguard: "unlocked", foreground: false });
    let r = await tryExplicitProviderHandoff("Ask ChatGPT hi", "en", CHAT);
    expect((await confirmHandoff(r!.pendingId!, actor, "en")).status).toBe("pending_foreground");
    mockNative.getHandoffDeviceState.mockResolvedValue({ keyguard: "unlocked", foreground: true });
    mockAppState.currentState = "background";
    r = await tryExplicitProviderHandoff("Ask ChatGPT hi", "en", CHAT);
    expect((await confirmHandoff(r!.pendingId!, actor, "en")).status).toBe("pending_foreground");
    expect(mockNative.launchProviderHandoff).not.toHaveBeenCalled();
  });

  it("an unlock event only re-evaluates; a held request launches once, duplicates do nothing", async () => {
    restore = useCatalog();
    mockNative.getHandoffDeviceState.mockResolvedValue({ keyguard: "locked", foreground: false });
    const r = await tryExplicitProviderHandoff("Ask ChatGPT hi", "en", CHAT);
    await confirmHandoff(r!.pendingId!, actor, "en");
    const settled: string[] = [];
    const off = onHeldHandoffsSettled((rs) => settled.push(...rs.map((x) => x.status)));
    installHandoffDeviceObservers(() => "en");
    const unlock = mockEmitted.find((e) => e.name === "lodnarbHandoffDevice")!.cb;

    // Keyguard gone but LODNARB not in front: the hint launches nothing.
    mockNative.getHandoffDeviceState.mockResolvedValue({ keyguard: "unlocked", foreground: false });
    unlock("user_present");
    await new Promise((res) => setImmediate(res));
    expect(mockNative.launchProviderHandoff).not.toHaveBeenCalled();

    // LODNARB comes to the front: the AppState transition re-evaluates and launches once.
    mockNative.getHandoffDeviceState.mockResolvedValue({ keyguard: "unlocked", foreground: true });
    const toActive = (mockAppState.addEventListener.mock.calls[0] as unknown as [string, (s: string) => void])[1];
    toActive("active");
    unlock("user_present");
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
    expect(mockNative.launchProviderHandoff).toHaveBeenCalledTimes(1);
    expect(settled).toEqual(["launched"]);
    off();
  });

  it("screen broadcasts are traced only while a request is held for the device (BUGS #115)", async () => {
    restore = useCatalog();
    installHandoffDeviceObservers(() => "en");
    const device = mockEmitted.find((e) => e.name === "lodnarbHandoffDevice")!.cb;
    const deviceEvents = () => handoffTraces().filter((t) => t.event === "device_event").length;

    // Nothing held: a screen_off decides nothing and records nothing.
    const before = deviceEvents();
    device("screen_off");
    device("user_present");
    await new Promise((res) => setImmediate(res));
    expect(deviceEvents()).toBe(before);

    // A request held for unlock: the same broadcasts are now evidence, and are recorded.
    mockNative.getHandoffDeviceState.mockResolvedValue({ keyguard: "locked", foreground: false });
    const r = await tryExplicitProviderHandoff("Ask ChatGPT hi", "en", CHAT);
    await confirmHandoff(r!.pendingId!, actor, "en");
    device("screen_off");
    await new Promise((res) => setImmediate(res));
    expect(deviceEvents()).toBe(before + 1);
  });

  it("a custom provider's package is passed as configured, with no visibility prerequisite", async () => {
    const mine = parseCustomProvider(customProviderFromTemplate("android_app_handoff",
      { id: "myai", displayName: "My AI", packageName: "org.example.unlisted" }));
    restore = useCatalog({ ...EMPTY_OVERLAY, customProviders: [{ ok: true, record: mine }] });
    const r = await tryExplicitProviderHandoff("Ask myai hello", "en", CHAT);
    mockNative.launchProviderHandoff.mockResolvedValueOnce(started({ preflight: "unknown" }));
    expect((await confirmHandoff(r!.pendingId!, actor, "en")).status).toBe("launched");
    expect(mockNative.launchProviderHandoff).toHaveBeenCalledWith({ kind: "send", packageName: "org.example.unlisted",
      mimeType: "text/plain", text: "hello", uri: null });
  });

  it("confirmation waived by override still goes through the same pinned path", async () => {
    restore = useCatalog({ ...EMPTY_OVERLAY, overrides: new Map([["chatgpt", { ok: true as const, updatedAt: 1,
      patch: setTransportToggle(emptyPatch(), "app_text_send", "requireConfirmation", "disabled") }]]) });
    expect(await tryExplicitProviderHandoff("Ask ChatGPT hi", "en", CHAT)).toMatchObject({ status: "launched" });
    expect(mockNative.launchProviderHandoff).toHaveBeenCalledWith(expect.objectContaining({ kind: "send",
      packageName: "com.openai.chatgpt" }));
  });
});

describe("Kotlin and config sources", () => {
  const handoff = read(path.join(KT_DIR, "LodnarbProviderHandoff.kt"));
  const mod = read(path.join(KT_DIR, "SystemActionsModule.kt"));
  const section = mod.slice(mod.indexOf("// ── Explicit provider handoff"), mod.indexOf("// ── File integrity"));

  it("only three intent kinds exist, mapped to SEND / PROCESS_TEXT / VIEW", () => {
    const kinds = [...handoff.matchAll(/^\s+(\w+)\("(\w+)", Intent\.(ACTION_\w+)\)/gm)].map((m) => [m[2], m[3]]);
    expect(kinds).toEqual([["send", "ACTION_SEND"], ["process_text", "ACTION_PROCESS_TEXT"], ["view", "ACTION_VIEW"]]);
    // No action string from the request ever reaches an Intent constructor.
    expect(handoff).toMatch(/Intent\(k\.action\)/);
    expect(section).not.toMatch(/getString\("action"\)/);
  });

  it("the intent is always package-pinned and never a chooser or broad fallback", () => {
    expect(handoff).toMatch(/\.setPackage\(packageName\)/);
    expect(handoff + section).not.toMatch(/createChooser|ACTION_CHOOSER|setComponent|setClassName/);
    expect(handoff).toMatch(/REQUEST_KEYS = setOf\("kind", "packageName", "mimeType", "text", "uri"\)/);
  });

  it("lock policy is isKeyguardLocked(), not isDeviceLocked()", () => {
    expect(handoff).toMatch(/\.isKeyguardLocked/);
    expect(handoff + mod).not.toMatch(/\.isDeviceLocked\b/);
  });

  it("the unlock receiver only notifies JS and is registered at runtime", () => {
    const receiver = section.slice(section.indexOf("private val handoffDeviceReceiver"), section.indexOf("private fun registerHandoffDeviceReceiver"));
    expect(receiver).toMatch(/emitDeviceEvent\("lodnarbHandoffDevice"/);
    expect(receiver).not.toMatch(/startActivity|launch\(/);
    expect(section).toMatch(/registerReceiver\(handoffDeviceReceiver, filter, Context\.RECEIVER_NOT_EXPORTED\)/);
  });

  it("launches happen only from LODNARB's resumed activity, after the keyguard check", () => {
    const launch = section.slice(section.indexOf("fun launchProviderHandoff"));
    const order = ["keyguardLocked", "keyguard_locked", "not_foreground", "LodnarbProviderHandoff.launch(activity"]
      .map((t) => launch.indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(launch).not.toMatch(/applicationContext\.startActivity|reactApplicationContext\.startActivity/);
  });

  it("native failures are caught and translated, not thrown", () => {
    for (const s of ["ActivityNotFoundException", "SecurityException", "\"activity_not_found\"", "\"security_exception\"", "\"launch_failed\""]) {
      expect(handoff).toContain(s);
    }
  });

  it("no <queries>, no QUERY_ALL_PACKAGES, no manifest receiver for the unlock hint", () => {
    const plugin = read(path.join(MOBILE, "plugins/with-system-actions.js"));
    const perms = read(path.join(MOBILE, "plugins/with-permission-profile.js"));
    const appJson = read(path.join(MOBILE, "app.json"));
    for (const src of [plugin, perms, appJson]) {
      expect(src).not.toMatch(/QUERY_ALL_PACKAGES|"queries"|<queries/);
      expect(src).not.toMatch(/USER_PRESENT/);
    }
  });
});
