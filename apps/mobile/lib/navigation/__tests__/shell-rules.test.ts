// The shell's decisions, without a navigator.

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => { mockConfig[k] = v; }),
}));

import { getConfig, setConfig } from "../../storage/database";
import { mcpExposure, replyLocation } from "../connectivity";
import { BAR, DESTINATIONS, shellRouteOrder, workspaceDestinations, type CoreDestinationId } from "../destinations";
import { startScreen, within } from "../launch";
import { parseShellLayout, SHELL_PREFERENCE_KEY, useShellStore } from "../shell-store";
import { destinationTitle, shellStrings } from "../strings";
import { LODNARB_LIGHT as t } from "../../theme/presets";
import { colors } from "../../theme";

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  useShellStore.setState({ layout: "assistant", chatRequested: false, widgetLink: null });
});

describe("the saved layout", () => {
  it.each([null, "", "nonsense", "null", "{}", '{"layout":"future"}', '"workspace"'])("%p is assistant-first", (raw) => {
    expect(parseShellLayout(raw)).toBe("assistant");
  });

  it("survives a restart", async () => {
    await useShellStore.getState().setLayout("workspace");
    expect(Object.keys(mockConfig)).toEqual([SHELL_PREFERENCE_KEY]);
    useShellStore.setState({ layout: "assistant" });
    await useShellStore.getState().hydrate();
    expect(useShellStore.getState().layout).toBe("workspace");
  });

  it("a save that fails is reported and changes nothing", async () => {
    jest.mocked(setConfig).mockRejectedValueOnce(new Error("disk full"));
    await expect(useShellStore.getState().setLayout("workspace")).rejects.toThrow("disk full");
    expect(useShellStore.getState().layout).toBe("assistant");
  });

  it("an unreadable preference does not stop the launch", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.mocked(getConfig).mockRejectedValueOnce(new Error("locked"));
    await expect(useShellStore.getState().hydrate()).resolves.toBeUndefined();
    expect(useShellStore.getState().layout).toBe("assistant");
    warn.mockRestore();
  });
});

describe("what a launch opens", () => {
  it("only an ordinary workspace-first launch opens Home", () => {
    const at = (chatRequested: boolean, openedByUrl: boolean, layout: "assistant" | "workspace") =>
      startScreen({ chatRequested, openedByUrl, layout });
    expect(at(false, false, "workspace")).toBe("/home");
    expect(at(false, false, "assistant")).toBeNull();
    expect(at(false, true, "workspace")).toBeNull();
    for (const url of [true, false]) expect(at(true, url, "workspace")).toBe("/");
  });

  it("does not hang on a launch URL that never comes, and treats a failed read as none", async () => {
    await expect(within(5, new Promise<string | null>(() => {}))).resolves.toBeNull();
    await expect(within(50, Promise.reject(new Error("no activity")))).resolves.toBeNull();
    await expect(within(50, Promise.resolve("lodnarb://x"))).resolves.toBe("lodnarb://x");
  });

  it("a widget link is delivered once and asks for the chat", () => {
    const shell = useShellStore.getState();
    shell.deliverWidgetLink({ kind: "voice", text: "hi" });
    expect(useShellStore.getState().chatRequested).toBe(true);
    shell.launchHandled();
    expect(useShellStore.getState().chatRequested).toBe(false);
    expect(shell.takeWidgetLink()).toEqual({ kind: "voice", text: "hi" });
    expect(shell.takeWidgetLink()).toBeNull();
  });
});

describe("destinations", () => {
  it("each layout starts on the first entry of its bar, and knows every shell route", () => {
    for (const layout of ["assistant", "workspace"] as const) {
      const order = shellRouteOrder(layout);
      expect(DESTINATIONS[BAR[layout][0]].route).toBe(order[0]);
      expect([...order].sort()).toEqual(["create", "home", "index", "library", "settings"]);
      for (const id of BAR[layout]) expect(DESTINATIONS[id].route).toBeDefined();
    }
  });

  it("claims no optional module", () => {
    expect(workspaceDestinations()).toEqual([]);
  });

  it("has a name for everything in both languages", () => {
    for (const language of ["en", "it"] as const) {
      for (const id of Object.keys(DESTINATIONS) as CoreDestinationId[]) {
        expect(destinationTitle(id, "assistant", language).length).toBeGreaterThan(0);
      }
      expect(destinationTitle("core.create", "workspace", language)).not.toBe(destinationTitle("core.create", "assistant", language));
    }
    expect(Object.keys(shellStrings("it")).sort()).toEqual(Object.keys(shellStrings("en")).sort());
  });
});

describe("what Home says about where things run", () => {
  it("follows the conversation's routing, and claims nothing it has not read", () => {
    expect(replyLocation({ kind: "default" })).toBe("device");
    expect(replyLocation({ kind: "chatgpt_plan", override: {} as never })).toBe("chatgpt_plan");
    expect(replyLocation({ kind: "unreadable", reason: "x" } as never)).toBe("unknown");
    expect(replyLocation(undefined)).toBe("unknown");
  });
  it("LAN binding counts only while the server is enabled", () => {
    expect(mcpExposure(false, true)).toBe("off");
    expect(mcpExposure(true, false)).toBe("device");
    expect(mcpExposure(true, true)).toBe("network");
  });
});

describe("the approved light palette", () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  it.each([
    ["primary text", t.text.primary, t.surface.background],
    ["secondary text", t.text.secondary, t.surface.background],
    ["muted text", t.text.muted, t.surface.background],
    ["muted text on a card", t.text.muted, t.surface.raised],
    ["muted text on a muted surface", t.text.muted, t.surface.muted],
    ["muted text on a tinted surface", t.text.muted, t.accent.muted],
    ["accent as text", t.accent.default, t.surface.background],
    ["text on accent", t.accent.onAccent, t.accent.default],
    ["user bubble", t.chat.userText, t.chat.userBubble],
    ["assistant bubble", t.chat.assistantText, t.chat.assistantBubble],
    ["success", t.status.success, t.surface.background],
    ["error", t.status.error, t.surface.background],
    ["warning text", t.status.warningText, t.surface.background],
    ["selected tab label", t.accent.default, t.surface.raised],
    ["idle tab label", t.text.secondary, t.surface.raised],
  ])("%s is at least 4.5:1", (_name, text, ground) => {
    expect(contrast(text, ground)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps muted text quieter than secondary text", () => {
    expect(luminance(t.text.muted)).toBeGreaterThan(luminance(t.text.secondary));
  });

  it("is what existing screens draw", () => {
    expect(colors.textMuted).toBe(t.text.muted);
    expect(colors.bg).toBe("#EAF1EF");
    expect(colors.success).toBe("#36704F");
    expect(colors.warning).toBe(t.status.warningText);
  });
});
