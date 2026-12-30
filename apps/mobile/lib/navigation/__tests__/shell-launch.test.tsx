// The app's own layouts on the real Expo Router: where a launch lands, what Back does, and that
// the four launch paths that assumed "the chat is the first screen" still reach it in both
// layouts. The chat, settings and pushed screens are stand-ins; the root layout, the shell, Home,
// Create, Library, the bar and the system-path hook are the real files.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert, BackHandler, Keyboard, Linking, Platform, Text } from "react-native";

Platform.OS = "android" as never;
process.env.EXPO_ROUTER_IMPORT_MODE = "sync";

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConversationWritingMode: jest.fn(async () => null),
  getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => { mockConfig[k] = v; }),
}));

const mockUrlListeners = new Set<(e: { url: string }) => void>();
jest.mock("expo-linking", () => ({
  ...jest.requireActual("expo-linking"),
  createURL: (p: string) => `lodnarb://${p}`,
  resolveScheme: () => "lodnarb",
  addEventListener: (_: string, cb: (e: { url: string }) => void) => {
    mockUrlListeners.add(cb);
    return { remove: () => mockUrlListeners.delete(cb) };
  },
}));

jest.mock("../../store/chat-store", () => {
  const { create } = jest.requireActual("zustand");
  const useChatStore = create((set: (s: object) => void) => ({
    language: "en", conversationId: "latest", conversationTitle: "Latest chat", messages: [{ id: "m" }], modelLoaded: false,
    init: jest.fn(async () => {}),
    loadConversation: jest.fn(async (id: string) => set({ conversationId: id })),
    ensureModelLoaded: jest.fn(async () => {}),
    updateModelStatus: jest.fn(), clearConversation: jest.fn(), showNotice: jest.fn(),
  }));
  return { useChatStore };
});
jest.mock("../../store/assist-store", () => {
  const { create } = jest.requireActual("zustand");
  const useAssistStore = create((set: (s: object) => void) => ({
    active: false, leaving: false, selector: null,
    setOpenChatSelector: (selector: unknown) => set({ selector }),
    adoptLaunch: jest.fn(), handle: jest.fn(() => set({ active: true })), userLeft: jest.fn(), endIfSettled: jest.fn(),
  }));
  return { useAssistStore };
});
let mockAssist: object | null = null;
jest.mock("../../assist/launch-gate", () => ({
  resolveAssistLaunch: jest.fn(async () => ({ assist: mockAssist, adopted: mockAssist ? "assist" : "app" })),
}));
jest.mock("../../native/assist", () => ({
  consumeAssistRequest: jest.fn(async () => null), onAssistRequest: () => () => {}, onAssistUserLeave: () => () => {},
  getAssistLaunch: jest.fn(async () => null), getProcessStartMillis: jest.fn(async () => 0),
}));
jest.mock("../../llm/embed-engine", () => ({ unloadEmbeddingModel: jest.fn(async () => {}), isEmbeddingLoaded: () => false }));
jest.mock("../../router-lifecycle/session-device", () => ({ installDeviceRouterSessionGate: jest.fn() }));
jest.mock("uuid", () => ({ v4: () => "id" }));
jest.mock("../../mcp/mcp-lifecycle", () => ({ isMcpEnabled: jest.fn(async () => false), isMcpLanBindEnabled: jest.fn(async () => false) }));
jest.mock("../../../components/AssistOverlay", () => ({ AssistOverlay: () => null }));
jest.mock("../../../components/StartupSplash", () => ({ StartupSplash: () => null }));

const mockSettingsLife = { mounts: 0, unmounts: 0 };
jest.mock("../../../components/settings/SettingsScreen", () => {
  const { useEffect } = jest.requireActual("react");
  return function SettingsStub() {
    useEffect(() => {
      mockSettingsLife.mounts++;
      return () => { mockSettingsLife.unmounts++; };
    }, []);
    return null;
  };
});

/* eslint-disable @typescript-eslint/no-require-imports -- after the platform is set, above */
const { ExpoRoot } = require("expo-router/build/ExpoRoot");
const { inMemoryContext } = require("expo-router/build/testing-library/context-stubs");
const { router, usePathname } = require("expo-router");
const { useChatStore } = require("../../store/chat-store");
const { useAssistStore } = require("../../store/assist-store");
const { useShellStore } = require("../shell-store");
const { __resetWidgetLinkForTests } = require("../widget-link");
const { __resetFirstScreenForTests } = require("../first-screen");
const { requestConversationOpen, takeConversationOpenRequest } = require("../../lockscreen/continuation");
const RootLayout = require("../../../app/_layout").default;
/* eslint-enable @typescript-eslint/no-require-imports */

let shown = "";
let chatMounts = 0;
const prefilled: unknown[] = [];

/** Takes a waiting link the way the chat screen does. */
function ChatStub() {
  const link = useShellStore((s: { widgetLink: unknown }) => s.widgetLink);
  React.useEffect(() => { chatMounts++; }, []);
  React.useEffect(() => {
    const taken = useShellStore.getState().takeWidgetLink();
    if (taken) prefilled.push(taken);
  }, [link]);
  return <Text>chat</Text>;
}
function Root() {
  const pathname = usePathname();
  React.useLayoutEffect(() => { shown = pathname; }, [pathname]);
  return <RootLayout />;
}
const Pushed = () => <Text>pushed</Text>;

let tree: ReactTestRenderer | null = null;
let backHandlers: (() => boolean | null | undefined)[] = [];
let appState: ((s: string) => void) | null = null;
let keyboard: Record<string, ((e: object) => void)[]> = {};

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 4)); });
};
const run = async (f: () => unknown) => {
  await act(async () => { await f(); });
  await settle();
};
/** Android Back. False: nothing handled it, so the system leaves the app. */
const back = async (): Promise<boolean> => {
  let handled = false;
  await run(() => { handled = [...backHandlers].reverse().some((h) => h() === true); });
  return handled;
};
const link = (url: string) => run(() => {
  // Both of the app's listeners: Expo Router's and the root layout's.
  for (const l of [...mockUrlListeners, ...urlEvents]) l({ url });
});
let urlEvents: ((e: { url: string }) => void)[] = [];

async function launch({ url = null as string | null, layout = null as string | null, assist = null as object | null } = {}) {
  if (layout) mockConfig.ui_navigation_v1 = JSON.stringify({ layout });
  mockAssist = assist;
  jest.spyOn(Linking, "getInitialURL").mockResolvedValue(url);
  const context = inMemoryContext({
    _layout: Root,
    "+native-intent": require("../../../app/+native-intent"),
    "(shell)/_layout": require("../../../app/(shell)/_layout"),
    "(shell)/index": ChatStub,
    "(shell)/home": require("../../../app/(shell)/home"),
    "(shell)/create": require("../../../app/(shell)/create"),
    "(shell)/library": require("../../../app/(shell)/library"),
    "(shell)/settings": require("../../../app/(shell)/settings"),
    discover: require("../../../app/discover"),
    history: Pushed, models: Pushed, documents: Pushed, memories: Pushed, diagnostics: Pushed, mcp: Pushed,
    "fallback-profile": Pushed, "frontier-providers": Pushed, "chatgpt-plan": Pushed, "router-spike": Pushed,
  });
  await act(async () => { tree = renderer.create(<ExpoRoot context={context} />); });
  await settle();
}
const bar = () => tree!.root.findAll((n) => typeof n.type === "string" && n.props.accessibilityRole === "tab");
const barNames = () => bar().map((n) => n.props.accessibilityLabel);
const press = (testID: string) => run(() => tree!.root.findAll((n) => n.props.testID === testID && n.props.onPress)[0].props.onPress());

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  backHandlers = []; urlEvents = []; keyboard = {}; prefilled.length = 0; chatMounts = 0; appState = null;
  mockUrlListeners.clear();
  Object.assign(mockSettingsLife, { mounts: 0, unmounts: 0 });
  useShellStore.setState({ layout: "assistant", chatRequested: false, widgetLink: null });
  useChatStore.setState({ conversationId: "latest" });
  useAssistStore.setState({ active: false, leaving: false });
  takeConversationOpenRequest();
  __resetWidgetLinkForTests();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(BackHandler, "addEventListener").mockImplementation((_e, h) => {
    const call = () => h({} as never);
    backHandlers.push(call);
    return { remove: () => { backHandlers = backHandlers.filter((x) => x !== call); } };
  });
  jest.spyOn(Linking, "addEventListener").mockImplementation(((_e: string, l: (e: { url: string }) => void) => {
    urlEvents.push(l);
    return { remove: () => { urlEvents = urlEvents.filter((x) => x !== l); } };
  }) as never);
  jest.spyOn(Keyboard, "addListener").mockImplementation(((e: string, l: (x: object) => void) => {
    (keyboard[e] ??= []).push(l);
    return { remove: () => { keyboard[e] = keyboard[e].filter((x) => x !== l); } };
  }) as never);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  jest.spyOn(require("react-native").AppState, "addEventListener").mockImplementation(((e: string, l: (s: string) => void) => {
    if (e === "change") { const prev = appState; appState = (s) => { prev?.(s); l(s); }; }
    return { remove: () => {} };
  }) as never);
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = null;
  __resetFirstScreenForTests();
  jest.restoreAllMocks();
});

describe("an ordinary launch", () => {
  it("with no saved layout opens the chat, and Back leaves the app", async () => {
    await launch();
    expect(shown).toBe("/");
    expect(barNames()).toEqual(["Assistant", "Create", "Library", "Settings"]);
    expect(await back()).toBe(false);
  });

  it("workspace-first opens Home without mounting the chat; Back leaves from Home", async () => {
    await launch({ layout: "workspace" });
    expect(shown).toBe("/home");
    expect(chatMounts).toBe(0);
    expect(barNames()).toEqual(["Home", "Assistant", "Workspace", "Manage"]);
    expect(await back()).toBe(false);
  });

  it("still initializes the chat model in both layouts (D6)", async () => {
    await launch({ layout: "workspace" });
    expect(useChatStore.getState().init).toHaveBeenLastCalledWith({ loadModel: true });
  });

  it("recreation lands on the saved start screen again", async () => {
    await launch({ layout: "workspace" });
    await press("shell-tab-settings");
    await act(async () => tree!.unmount());
    await launch();
    expect(shown).toBe("/home");
  });
});

describe("moving around", () => {
  it("assistant-first: Back from any tab returns to the chat, then leaves", async () => {
    await launch();
    for (const tab of ["create", "library", "settings"]) {
      await press(`shell-tab-${tab}`);
      expect(shown).toBe(`/${tab}`);
      expect(await back()).toBe(true);
      expect(shown).toBe("/");
    }
    expect(await back()).toBe(false);
  });

  it("workspace-first: Library and Discover are reachable from Home", async () => {
    await launch({ layout: "workspace" });
    await press("go-core.library");
    expect(shown).toBe("/library");
    await press("shell-back");
    expect(shown).toBe("/home");
    await press("go-core.discover");
    expect(shown).toBe("/discover");
    expect(await back()).toBe(true);
    expect(shown).toBe("/home");
  });

  it("assistant-first: Library is on the bar, and Discover opens from Create and Library", async () => {
    await launch();
    for (const tab of ["create", "library"]) {
      await press(`shell-tab-${tab}`);
      expect(shown).toBe(`/${tab}`);
      await press("go-core.discover");
      expect(shown).toBe("/discover");
      expect(await back()).toBe(true);
      expect(shown).toBe(`/${tab}`);
    }
  });

  it("workspace-first: Discover also opens from Workspace", async () => {
    await launch({ layout: "workspace" });
    await press("shell-tab-create");
    await press("go-core.discover");
    expect(shown).toBe("/discover");
  });

  it("a pushed screen goes back to the tab it was opened from", async () => {
    await launch();
    await press("shell-tab-library");
    await press("go-core.documents");
    expect(shown).toBe("/documents");
    await back();
    expect(shown).toBe("/library");
  });

  it("switching layout rearranges the bar at once and moves Back's destination", async () => {
    await launch();
    await press("shell-tab-settings");
    await run(() => useShellStore.getState().setLayout("workspace"));
    expect(shown).toBe("/settings");
    expect(barNames()).toEqual(["Home", "Assistant", "Workspace", "Manage"]);
    await back();
    expect(shown).toBe("/home");
  });

  it("the bar is gone while the keyboard is open", async () => {
    await launch();
    await run(() => keyboard.keyboardDidShow.forEach((l) => l({ endCoordinates: { screenY: 0, height: 0 } })));
    expect(bar()).toHaveLength(0);
    await run(() => keyboard.keyboardDidHide.forEach((l) => l({})));
    expect(bar()).toHaveLength(4);
  });

  it("Settings keeps its unsaved state under a pushed screen and drops it on leaving the tab", async () => {
    await launch();
    await press("shell-tab-settings");
    await run(() => router.push("/models"));
    await back();
    expect(mockSettingsLife).toEqual({ mounts: 1, unmounts: 0 });
    await press("shell-tab-index");
    expect(mockSettingsLife).toEqual({ mounts: 1, unmounts: 1 });
    await press("shell-tab-settings");
    expect(mockSettingsLife).toEqual({ mounts: 2, unmounts: 1 });
  });

  it("five taps on the same target open it once, and one Back returns (#152)", async () => {
    await launch();
    // All in one go, as the queued taps of a frozen start arrive.
    await run(() => { for (let i = 0; i < 5; i++) router.navigate("/history"); });
    expect(shown).toBe("/history");
    await back();
    expect(shown).toBe("/");
    // With a parameter as well, and spread over time.
    for (let i = 0; i < 3; i++) await run(() => router.navigate({ pathname: "/models", params: { id: "a" } }));
    expect(shown).toBe("/models");
    await back();
    expect(shown).toBe("/");
    expect(await back()).toBe(false);
  });

  it("marks the tab in front as selected", async () => {
    await launch();
    await press("shell-tab-library");
    expect(bar().filter((n) => n.props.accessibilityState.selected).map((n) => n.props.accessibilityLabel)).toEqual(["Library"]);
  });
});

describe.each(["assistant", "workspace"])("explicit launches beat the saved layout (%s-first)", (layout) => {
  it("widget, cold: the chat, with the words waiting exactly once", async () => {
    await launch({ layout, url: "lodnarb://chat?voice_text=what%20time%20is%20it&req=11111111-1111" });
    expect(shown).toBe("/");
    expect(prefilled).toEqual([{ kind: "voice", text: "what time is it", requestId: "11111111-1111" }]);
  });

  it("widget, warm: from another tab and from a pushed screen", async () => {
    await launch({ layout });
    await press("shell-tab-settings");
    await link("lodnarb://chat?voice_text=one&req=22222222-2222");
    expect(shown).toBe("/");
    await run(() => router.navigate("/library"));
    await run(() => router.push("/history"));
    await link("lodnarb://chat?voice_text=two&req=33333333-3333");
    expect(shown).toBe("/");
    expect(prefilled.map((p) => (p as { text: string }).text)).toEqual(["one", "two"]);
  });

  it("lock-screen continuation, cold", async () => {
    requestConversationOpen("from-lock");
    await launch({ layout });
    expect(shown).toBe("/");
    expect(useChatStore.getState().conversationId).toBe("from-lock");
  });

  it("lock-screen continuation, warm: from another tab and from a pushed screen", async () => {
    await launch({ layout });
    for (const go of [() => router.navigate("/library"), () => router.push("/models")]) {
      await run(go);
      requestConversationOpen("from-lock");
      await run(() => appState!("active"));
      expect(shown).toBe("/");
      expect(useChatStore.getState().conversationId).toBe("from-lock");
    }
  });

  it("an ordinary resume moves nothing", async () => {
    await launch({ layout });
    await press("shell-tab-create");
    await run(() => appState!("active"));
    expect(shown).toBe("/create");
  });

  it("assistant Open chat, from an assistant launch", async () => {
    await launch({ layout, assist: { text: "hi", invocationId: 1, token: "t" } });
    expect(useChatStore.getState().init).toHaveBeenLastCalledWith({ loadModel: false });
    expect(bar()).toHaveLength(0);
    await run(async () => {
      await useAssistStore.getState().selector("from-assist", {});
      useAssistStore.setState({ active: false });
    });
    expect(shown).toBe("/");
    expect(useChatStore.getState().conversationId).toBe("from-assist");
  });

  it("assistant Open chat that fails asks for nothing", async () => {
    await launch({ layout, assist: { text: "hi", invocationId: 2, token: "t" } });
    const messages = useChatStore.getState().messages;
    useChatStore.setState({ messages: [] });
    await expect(useAssistStore.getState().selector("missing", {})).rejects.toThrow();
    expect(useShellStore.getState().chatRequested).toBe(false);
    useChatStore.setState({ messages });
  });
});

describe("existing URLs", () => {
  it.each(["/settings", "/history", "/models", "/documents", "/memories", "/diagnostics", "/mcp",
    "/fallback-profile", "/frontier-providers", "/chatgpt-plan", "/router-spike", "/discover"])(
    "lodnarb:/%s opens, whatever the layout", async (p) => {
      await launch({ layout: "workspace", url: `lodnarb:/${p}` });
      expect(shown).toBe(p);
    });
});

it("the start-screen card saves the choice, and says so when it cannot", async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { StartScreenCard } = require("../../../components/settings/StartScreenCard");
  await act(async () => { tree = renderer.create(<StartScreenCard />); });
  await press("start-screen-workspace");
  expect(mockConfig.ui_navigation_v1).toBe('{"layout":"workspace"}');
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../storage/database").setConfig.mockRejectedValueOnce(new Error("disk full"));
  await press("start-screen-assistant");
  expect(alert).toHaveBeenCalledTimes(1);
  expect(useShellStore.getState().layout).toBe("workspace");
});
