// The widget's deep links. Build 1206: `lodnarb:///chat?voice_text=What%20time%20is%20it?` showed
// Expo Router's Unmatched Route screen — `lodnarb://chat` is the path `/chat`, and no `chat` route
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
    "lodnarb:///chat?voice_text=What%20time%20is%20it?", // as the Unmatched Route screen showed it
    "lodnarb://chat?voice_text=What%20time%20is%20it%3F", // as LodnarbVoiceActivity builds it (Uri.encode)
    "lodnarb://chat?focus=true", // widget header and chat bar
    "lodnarb://chat",
    "/chat?voice_text=hi",
    "chat",
  ];
  it.each(forms)("%s → /", (p) => {
    expect(redirectSystemPath({ path: p, initial: true })).toBe("/");
    expect(redirectSystemPath({ path: p, initial: false })).toBe("/");
  });

  it("leaves every other path exactly as it arrived", () => {
    for (const p of ["/", "/settings", "lodnarb://settings", "lodnarb:///history", "https://example.com/chat", "/chatgpt-plan", "lodnarb://chatter"]) {
      expect(redirectSystemPath({ path: p, initial: false })).toBe(p);
    }
    expect(isWidgetChatPath("https://example.com/chat")).toBe(false);
  });

  it("puts no payload in the route: the rewritten path carries no query", () => {
    expect(redirectWidgetSystemPath("lodnarb://chat?voice_text=secret")).toBe("/");
  });

  it("there is still no `chat` route, and the rewrite file is the router's own hook", () => {
    const appDir = path.join(__dirname, "../../../app");
    expect(fs.existsSync(path.join(appDir, "chat.tsx"))).toBe(false);
    expect(fs.readFileSync(path.join(appDir, "+native-intent.tsx"), "utf8")).toMatch(/export function redirectSystemPath/);
  });
});

describe("the payload", () => {
  it("decodes encoded text, including ? & + and non-ASCII", () => {
    expect(parseWidgetLink("lodnarb://chat?voice_text=What%20time%20is%20it%3F")).toEqual({ kind: "voice", text: "What time is it?" });
    expect(parseWidgetLink("lodnarb:///chat?voice_text=What%20time%20is%20it?")).toEqual({ kind: "voice", text: "What time is it?" });
    expect(parseWidgetLink("lodnarb://chat?voice_text=a%26b%2Bc%3Dd")).toEqual({ kind: "voice", text: "a&b+c=d" });
    expect(parseWidgetLink("lodnarb://chat?voice_text=che%20ore%20sono%3F%20%C3%A8")).toEqual({ kind: "voice", text: "che ore sono? è" });
  });

  it("caps long text and ignores blank text", () => {
    const long = "x".repeat(WIDGET_PREFILL_MAX_CHARS + 5);
    expect(parseWidgetLink(`lodnarb://chat?voice_text=${long}`)).toEqual({ kind: "voice", text: "x".repeat(WIDGET_PREFILL_MAX_CHARS) });
    expect(parseWidgetLink("lodnarb://chat?voice_text=%20%20")).toBeNull();
  });

  it("first voice_text wins; malformed encoding is refused; focus is focus", () => {
    expect(parseWidgetLink("lodnarb://chat?voice_text=one&voice_text=two")).toEqual({ kind: "voice", text: "one" });
    expect(parseWidgetLink("lodnarb://chat?voice_text=%E0%A4%A")).toBeNull();
    expect(parseWidgetLink("lodnarb://chat?focus=true")).toEqual({ kind: "focus" });
    expect(parseWidgetLink("lodnarb://settings?voice_text=hi")).toBeNull();
    expect(parseWidgetLink(null)).toBeNull();
  });
});

describe("delivery", () => {
  const RID_A = "3f2b8c1e-0a4d-4e6f-9b7a-1c2d3e4f5a6b";
  const RID_B = "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b";
  const voice = (text: string, rid?: string) =>
    `lodnarb://chat?voice_text=${encodeURIComponent(text)}${rid ? `&req=${rid}` : ""}`;

  it("parses the widget's request id, and ignores a malformed one", () => {
    expect(parseWidgetLink(voice("hi", RID_A))).toEqual({ kind: "voice", text: "hi", requestId: RID_A });
    expect(parseWidgetLink("lodnarb://chat?voice_text=hi&req=x%20y")).toEqual({ kind: "voice", text: "hi" });
  });

  it("a launch intent re-read (remount, activity recreated with the same intent) is delivered once", () => {
    const url = voice("What time is it?", RID_A);
    expect(takeInitialWidgetLink(url)).toEqual({ kind: "voice", text: "What time is it?", requestId: RID_A });
    expect(takeInitialWidgetLink(url)).toBeNull();
    // A warm link in between used to make the launch URL "new" again (the old last-URL guard).
    expect(takeWidgetLink(voice("other", RID_B))).not.toBeNull();
    expect(takeInitialWidgetLink(url)).toBeNull();
  });

  it("a NEW request that recreates the activity while the process lives is delivered", () => {
    // The first request launched the app; MainActivity is later destroyed with the JS process
    // still alive, and the next widget request creates it afresh — read via getInitialURL.
    expect(takeInitialWidgetLink(voice("first", RID_A))).not.toBeNull();
    expect(takeInitialWidgetLink(voice("second", RID_B))).toEqual({ kind: "voice", text: "second", requestId: RID_B });
  });

  it("the same words spoken twice are two requests, by either path", () => {
    expect(takeInitialWidgetLink(voice("lights", RID_A))).not.toBeNull();
    expect(takeInitialWidgetLink(voice("lights", RID_B))).not.toBeNull();
    __resetWidgetLinkForTests();
    expect(takeWidgetLink(voice("lights", RID_A))).not.toBeNull();
    expect(takeWidgetLink(voice("lights", RID_B))).not.toBeNull();
  });

  it("a request delivered as an event is not delivered again when later re-read as the launch intent", () => {
    const url = voice("hello", RID_A);
    expect(takeWidgetLink(url)).not.toBeNull();
    expect(takeInitialWidgetLink(url)).toBeNull();
    expect(takeWidgetLink(url)).toBeNull(); // the same id twice is one request
  });

  it("a launch with no link consumes nothing: a later request is still delivered", () => {
    expect(takeInitialWidgetLink(null)).toBeNull();
    expect(takeInitialWidgetLink(voice("late", RID_A))).not.toBeNull();
  });

  it("id-less links: every event is its own delivery; an identical launch URL is read once", () => {
    const url = "lodnarb://chat?voice_text=What%20time%20is%20it%3F";
    expect(takeWidgetLink(url)).not.toBeNull();
    expect(takeWidgetLink(url)).not.toBeNull();
    expect(takeInitialWidgetLink(url)).toBeNull(); // already delivered in this process
    expect(takeInitialWidgetLink("lodnarb://chat?voice_text=different")).not.toBeNull();
    expect(takeInitialWidgetLink("lodnarb://chat?focus=true")).not.toBeNull();
    expect(takeInitialWidgetLink("lodnarb://chat?focus=true")).toBeNull();
    expect(takeWidgetLink("lodnarb://chat?focus=true")).not.toBeNull();
  });

  it("remembers a bounded number of requests", () => {
    for (let i = 0; i < 100; i++) {
      expect(takeWidgetLink(voice(`q${i}`, `req-${String(i).padStart(8, "0")}`))).not.toBeNull();
    }
    // The oldest aged out; the most recent are still recognised as already delivered.
    expect(takeWidgetLink(voice("q99", "req-00000099"))).toBeNull();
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

describe("the root layout's and the chat screen's wiring", () => {
  const root = fs.readFileSync(path.join(__dirname, "../../../app/_layout.tsx"), "utf8");
  const src = fs.readFileSync(path.join(__dirname, "../../../app/(shell)/index.tsx"), "utf8");
  it("reads the launch URL and events through their per-request takes", () => {
    expect(root).toMatch(/getInitialURL\(\)[\s\S]{0,120}takeInitialWidgetLink\(url\)/);
    expect(root).toMatch(/addEventListener\("url",[\s\S]{0,80}takeWidgetLink\(url\)/);
    // One reader: a second one in the chat would race the root for the same request.
    expect(src).not.toMatch(/getInitialURL|addEventListener\("url"/);
  });
  it("only pre-fills and focuses: it never sends", () => {
    const handler = src.slice(src.indexOf("const handleWidgetLink"), src.indexOf("// A link waiting"));
    expect(handler.length).toBeGreaterThan(100);
    expect(handler).toMatch(/setText\(link\.text\)/);
    expect(handler).not.toMatch(/sendMessage|\.send\(|onSend/);
  });
});

describe("the native widget request", () => {
  it("LodnarbVoiceActivity stamps every widget voice link with a fresh request id", () => {
    const kt = fs.readFileSync(
      path.join(__dirname, "../../../native/android/src/main/java/com/postcog/lodnarb/LodnarbVoiceActivity.kt"),
      "utf8",
    );
    expect(kt).toContain('lodnarb://chat?voice_text=${Uri.encode(spokenText)}&req=${java.util.UUID.randomUUID()}');
  });
});
