/**
 * The home-screen widget's links into the app: `lodnarb://chat?voice_text=…` (the mic button, via
 * LodnarbVoiceActivity) and `lodnarb://chat?focus=true` (the header and the chat bar).
 *
 * Two consumers, kept apart on purpose:
 *
 *   Expo Router   sees the URL first, as a PATH. `lodnarb://chat` is the path `/chat`, and there
 *                 is no `chat` route — the chat screen is `/` (app/(shell)/index.tsx). Without a rewrite
 *                 that is the Unmatched Route screen (build 1206). `app/+native-intent.tsx` uses
 *                 {@link redirectWidgetSystemPath} to send it to `/`. The payload never travels
 *                 through the router: it is not a route parameter.
 *   _layout.tsx   reads the payload from React Native `Linking` (the raw URL, unchanged by the
 *                 router rewrite) through {@link takeInitialWidgetLink} and {@link takeWidgetLink},
 *                 and holds it (shell-store.ts) until the chat screen, which may not be mounted,
 *                 prefills it.
 *
 * Posture, unchanged: the scheme is BROWSABLE, so any app or web page can fire this link. It only
 * ever PRE-FILLS the composer; nothing is sent, run or dispatched without the user pressing send.
 */

/**
 * Longest prefill accepted. Far above anything typed or spoken; it only keeps a foreign link from
 * filling the memory.
 */
export const WIDGET_PREFILL_MAX_CHARS = 200_000;

export type WidgetLink =
  | { kind: "voice"; text: string; requestId?: string }
  | { kind: "focus" };

/** A request id as LodnarbVoiceActivity writes it (a UUID); anything else is ignored. */
const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

/** The route part of a system path or URL: "lodnarb://chat?x" → "chat", "/chat" → "chat". */
function routeOf(pathOrUrl: string): string | null {
  const s = pathOrUrl.trim();
  if (!s) return null;
  // Strip the scheme ("lodnarb:" plus any number of slashes) or a leading slash.
  const m = /^(?:[a-z][a-z0-9+.-]*:)?\/*([^?#]*)/i.exec(s);
  if (!m) return null;
  return m[1].replace(/\/+$/, "").toLowerCase();
}

/** True for the widget's chat path in any of the forms the system or the router hands over. */
export function isWidgetChatPath(pathOrUrl: string): boolean {
  if (/^https?:\/\//i.test(pathOrUrl.trim())) return false;
  return routeOf(pathOrUrl) === "chat";
}

/**
 * Expo Router's system-path rewrite (app/+native-intent.tsx). The widget's chat path becomes the
 * chat screen, `/`, with no query: the payload is read from `Linking`, never from a route param.
 * Every other path is returned unchanged.
 */
export function redirectWidgetSystemPath(path: string): string {
  return isWidgetChatPath(path) ? "/" : path;
}

/**
 * The query parameters of a URL or path: `+` is a space and `%XX` is decoded, as a form-encoded
 * query reads. Parsed here rather than through the platform's URL classes, whose React Native
 * implementations have varied by release. Null when a value is not valid percent-encoding.
 */
function queryOf(url: string): Map<string, string> | null {
  const out = new Map<string, string>();
  const q = url.indexOf("?");
  if (q < 0) return out;
  const hash = url.indexOf("#", q);
  const query = url.slice(q + 1, hash < 0 ? undefined : hash);
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    const rawValue = eq < 0 ? "" : part.slice(eq + 1);
    try {
      const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      // First occurrence wins: a second `voice_text` cannot replace the first.
      if (!out.has(key)) out.set(key, decodeURIComponent(rawValue.replace(/\+/g, " ")));
    } catch {
      return null;
    }
  }
  return out;
}

/**
 * The widget payload of a URL, or null when the URL is not the widget's chat link or carries
 * nothing usable. Voice text is trimmed and capped; blank text is not a prompt.
 */
export function parseWidgetLink(url: string | null | undefined): WidgetLink | null {
  if (!url || !isWidgetChatPath(url)) return null;
  const params = queryOf(url);
  if (!params) return null;
  const voice = params.get("voice_text") ?? null;
  if (voice !== null) {
    const text = voice.trim().slice(0, WIDGET_PREFILL_MAX_CHARS);
    if (!text) return null;
    const req = params.get("req");
    return req && REQUEST_ID.test(req) ? { kind: "voice", text, requestId: req } : { kind: "voice", text };
  }
  if (params.has("focus")) return { kind: "focus" };
  return null;
}

// ── Delivery ─────────────────────────────────────────────────────────────────
//
// Two ways the same request can arrive more than once, and one way a NEW request can look old:
//
//   * `Linking.getInitialURL()` reads the CURRENT activity's intent, live, every call — and
//     MainActivity's onNewIntent never replaces that intent. So a remount of the chat screen, or
//     the activity being recreated by the system with its original intent (a configuration
//     change it does not handle, such as font scale), hands back a request already delivered.
//   * An activity created by a request, then recreated with that same intent, re-reads a request
//     that may first have been delivered either way; both paths record into one ledger.
//   * While the JS process survives, MainActivity itself can be destroyed and created afresh by
//     a new widget request. That NEW request arrives through getInitialURL, not as an event.
//
// So delivery is deduplicated per REQUEST, never per process: the widget's voice links carry a
// one-time `req` id (LodnarbVoiceActivity), and a request is delivered once per id however many
// times or ways it is read. The same words spoken twice are two ids, and both are delivered.
//
// A link without an id (a third-party caller, `adb shell am start`, the widget's static focus
// link) has nothing but its text to be known by. An event is always its own delivery; a launch
// URL is skipped only when that exact URL was already delivered in this process — the
// conservative reading for a re-read, at the cost of not prefilling an identical id-less request
// that recreated the activity. Prefill only ever replaces the composer text, so nothing is
// appended twice, and nothing is ever sent.

/** How many delivered requests are remembered; old ones age out first. */
const DELIVERED_LIMIT = 64;
const delivered: string[] = [];

function deliveryKey(url: string, link: WidgetLink): string {
  return link.kind === "voice" && link.requestId ? `req:${link.requestId}` : `url:${url.trim()}`;
}

function remember(key: string): void {
  if (delivered.includes(key)) return;
  delivered.push(key);
  if (delivered.length > DELIVERED_LIMIT) delivered.shift();
}

/** The launch URL's payload, unless this exact request was already delivered. */
export function takeInitialWidgetLink(url: string | null | undefined): WidgetLink | null {
  const link = parseWidgetLink(url);
  if (!link || !url) return null;
  const key = deliveryKey(url, link);
  if (delivered.includes(key)) return null;
  remember(key);
  return link;
}

/**
 * A `url` event's payload (warm launch, backgrounded app). Every event is its own delivery,
 * except a request id seen before, which is the same request arriving again.
 */
export function takeWidgetLink(url: string | null | undefined): WidgetLink | null {
  const link = parseWidgetLink(url);
  if (!link || !url) return null;
  const key = deliveryKey(url, link);
  if (key.startsWith("req:") && delivered.includes(key)) return null;
  remember(key);
  return link;
}

/** Test seam. */
export function __resetWidgetLinkForTests(): void {
  delivered.length = 0;
}

/**
 * Whether a widget prompt may be prefilled into the conversation on screen, or needs a fresh one.
 *
 * The widget was invoked from outside any conversation, so its prompt is a new request. It goes
 * into the visible conversation only when that is already an empty draft on default routing;
 * otherwise a new conversation (default routing) is started. A prompt never lands in a thread
 * whose own model choice — a different local model, or a remote ChatGPT-plan profile — the user
 * made for something else.
 */
export function widgetPromptNeedsFreshConversation(visible: {
  messageCount: number;
  routingKind: "default" | "override" | "chatgpt_plan" | "unreadable";
  /** A story chat runs no actions, so a widget request does not belong in it. */
  writing?: boolean;
}): boolean {
  return visible.messageCount > 0 || visible.routingKind !== "default" || visible.writing === true;
}
