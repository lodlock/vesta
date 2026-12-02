// The widget's deep links. Build 1206: `vesta:///chat?voice_text=What%20time%20is%20it?` showed
// Expo Router's Unmatched Route screen — `vesta://chat` is the path `/chat`, and no `chat` route
// exists (the chat screen is `/`). This was the case on SDK 55 as well: no lineage ever had a
// `chat` route or a `+native-intent` rewrite. The fix is Expo Router's own system-path hook.

import * as fs from "fs";
import * as path from "path";
import {
  __resetWidgetLinkForTests,
  isWidgetChatPath,
  parseWidgetLink,
  redirectWidgetSystemPath,
  takeInitialWidgetLink,
  takeWidgetLink,
  widgetPromptNeedsFreshConversation,
  WIDGET_PREFILL_MAX_CHARS,
} from "../widget-link";
import { redirectSystemPath } from "../../../app/+native-intent";

beforeEach(() => __resetWidgetLinkForTests());

describe("the router never shows Unmatched Route for a widget link", () => {
  const forms = [
    "vesta:///chat?voice_text=What%20time%20is%20it?", // as the Unmatched Route screen showed it
    "vesta://chat?voice_text=What%20time%20is%20it%3F", // as VestaVoiceActivity builds it (Uri.encode)
    "vesta://chat?focus=true", // widget header and chat bar
    "vesta://chat",
    "/chat?voice_text=hi",
    "chat",
  ];
  it.each(forms)("%s → /", (p) => {
    expect(redirectSystemPath({ path: p, initial: true })).toBe("/");
    expect(redirectSystemPath({ path: p, initial: false })).toBe("/");
  });

  it("leaves every other path exactly as it arrived", () => {
    for (const p of ["/", "/settings", "vesta://settings", "vesta:///history", "https://example.com/chat", "/chatgpt-plan", "vesta://chatter"]) {
      expect(redirectSystemPath({ path: p, initial: false })).toBe(p);
    }
    expect(isWidgetChatPath("https://example.com/chat")).toBe(false);
  });

  it("puts no payload in the route: the rewritten path carries no query", () => {
    expect(redirectWidgetSystemPath("vesta://chat?voice_text=secret")).toBe("/");
  });

  it("there is still no `chat` route, and the rewrite file is the router's own hook", () => {
    const appDir = path.join(__dirname, "../../../app");
    expect(fs.existsSync(path.join(appDir, "chat.tsx"))).toBe(false);
    expect(fs.readFileSync(path.join(appDir, "+native-intent.tsx"), "utf8")).toMatch(/export function redirectSystemPath/);
  });
});

describe("the payload", () => {
  it("decodes encoded text, including ? & + and non-ASCII", () => {
    expect(parseWidgetLink("vesta://chat?voice_text=What%20time%20is%20it%3F")).toEqual({ kind: "voice", text: "What time is it?" });
    expect(parseWidgetLink("vesta:///chat?voice_text=What%20time%20is%20it?")).toEqual({ kind: "voice", text: "What time is it?" });
    expect(parseWidgetLink("vesta://chat?voice_text=a%26b%2Bc%3Dd")).toEqual({ kind: "voice", text: "a&b+c=d" });
    expect(parseWidgetLink("vesta://chat?voice_text=che%20ore%20sono%3F%20%C3%A8")).toEqual({ kind: "voice", text: "che ore sono? è" });
  });

  it("caps long text and ignores blank text", () => {
    const long = "x".repeat(5000);
    expect(parseWidgetLink(`vesta://chat?voice_text=${long}`)).toEqual({ kind: "voice", text: "x".repeat(WIDGET_PREFILL_MAX_CHARS) });
    expect(parseWidgetLink("vesta://chat?voice_text=%20%20")).toBeNull();
  });

  it("first voice_text wins; malformed encoding is refused; focus is focus", () => {
    expect(parseWidgetLink("vesta://chat?voice_text=one&voice_text=two")).toEqual({ kind: "voice", text: "one" });
    expect(parseWidgetLink("vesta://chat?voice_text=%E0%A4%A")).toBeNull();
    expect(parseWidgetLink("vesta://chat?focus=true")).toEqual({ kind: "focus" });
    expect(parseWidgetLink("vesta://settings?voice_text=hi")).toBeNull();
    expect(parseWidgetLink(null)).toBeNull();
  });
});

describe("delivery", () => {
  it("cold launch: the launch URL is delivered once per process, however often it is re-read", () => {
    const url = "vesta://chat?voice_text=What%20time%20is%20it%3F";
    expect(takeInitialWidgetLink(url)).toEqual({ kind: "voice", text: "What time is it?" });
    expect(takeInitialWidgetLink(url)).toBeNull();
    // A warm link in between used to make the launch URL "new" again (the old last-URL guard).
    expect(takeWidgetLink("vesta://chat?voice_text=other")).toEqual({ kind: "voice", text: "other" });
    expect(takeInitialWidgetLink(url)).toBeNull();
  });

  it("a launch with no link consumes the launch slot too", () => {
    expect(takeInitialWidgetLink(null)).toBeNull();
    expect(takeInitialWidgetLink("vesta://chat?voice_text=late")).toBeNull();
  });

  it("warm / backgrounded: each event is its own delivery — the same words twice are two requests", () => {
    const url = "vesta://chat?voice_text=What%20time%20is%20it%3F";
    expect(takeWidgetLink(url)).not.toBeNull();
    expect(takeWidgetLink(url)).not.toBeNull();
  });
});

describe("conversation targeting", () => {
  it("an empty default draft is reused", () => {
    expect(widgetPromptNeedsFreshConversation({ messageCount: 0, routingKind: "default" })).toBe(false);
  });
  it("a conversation with messages, or with its own model or profile, is never the target", () => {
    expect(widgetPromptNeedsFreshConversation({ messageCount: 3, routingKind: "default" })).toBe(true);
    expect(widgetPromptNeedsFreshConversation({ messageCount: 0, routingKind: "override" })).toBe(true);
    expect(widgetPromptNeedsFreshConversation({ messageCount: 0, routingKind: "chatgpt_plan" })).toBe(true);
    expect(widgetPromptNeedsFreshConversation({ messageCount: 0, routingKind: "unreadable" })).toBe(true);
  });
});

describe("the chat screen's wiring", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../../app/index.tsx"), "utf8");
  it("reads the launch URL through the once-per-process take, and events through the per-event take", () => {
    expect(src).toMatch(/getInitialURL\(\)[\s\S]{0,120}takeInitialWidgetLink\(url\)/);
    expect(src).toMatch(/addEventListener\("url",[\s\S]{0,80}takeWidgetLink\(url\)/);
  });
  it("only pre-fills and focuses: it never sends", () => {
    const handler = src.slice(src.indexOf("const handleWidgetLink"), src.indexOf("// Cold launch"));
    expect(handler).toMatch(/setText\(link\.text\)/);
    expect(handler).not.toMatch(/sendMessage|\.send\(|onSend/);
  });
});
