/**
 * The home-screen widget's links into the app: `vesta://chat?voice_text=…` (the mic button, via
 * VestaVoiceActivity) and `vesta://chat?focus=true` (the header and the chat bar).
 *
 * Two consumers, kept apart on purpose:
 *
 *   Expo Router   sees the URL first, as a PATH. `vesta://chat` is the path `/chat`, and there
 *                 is no `chat` route — the chat screen is `/` (app/index.tsx). Without a rewrite
 *                 that is the Unmatched Route screen (build 1206). `app/+native-intent.tsx` uses
 *                 {@link redirectWidgetSystemPath} to send it to `/`. The payload never travels
 *                 through the router: it is not a route parameter.
 *   index.tsx     reads the payload from React Native `Linking` (the raw URL, unchanged by the
 *                 router rewrite) through {@link parseWidgetLink} and {@link takeWidgetLink}.
 *
 * Posture, unchanged: the scheme is BROWSABLE, so any app or web page can fire this link. It only
 * ever PRE-FILLS the composer; nothing is sent, run or dispatched without the user pressing send.
 */

/** Longest prefill accepted. Longer text is cut, as before. */
export const WIDGET_PREFILL_MAX_CHARS = 1000;

export type WidgetLink =
  | { kind: "voice"; text: string }
  | { kind: "focus" };

/** The route part of a system path or URL: "vesta://chat?x" → "chat", "/chat" → "chat". */
function routeOf(pathOrUrl: string): string | null {
  const s = pathOrUrl.trim();
  if (!s) return null;
  // Strip the scheme ("vesta:" plus any number of slashes) or a leading slash.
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
    return text ? { kind: "voice", text } : null;
  }
  if (params.has("focus")) return { kind: "focus" };
  return null;
}

// ── Delivery ─────────────────────────────────────────────────────────────────
//
// A launch URL is ONE delivery for the life of the process: `Linking.getInitialURL()` keeps
// returning the intent that started the app, so re-reading it (a remount, an effect re-run) must
// not prefill it again. The old guard compared against the LAST handled URL, so a warm link in
// between made the launch URL "new" again. Each `url` event, by contrast, is its own delivery:
// the same words spoken twice are two requests, and both are delivered.

let initialConsumed = false;

/** The launch URL's payload, once per process; null on every later read. */
export function takeInitialWidgetLink(url: string | null | undefined): WidgetLink | null {
  if (initialConsumed) return null;
  initialConsumed = true;
  return parseWidgetLink(url);
}

/** A `url` event's payload (warm launch, backgrounded app). Every event is its own delivery. */
export function takeWidgetLink(url: string | null | undefined): WidgetLink | null {
  return parseWidgetLink(url);
}

/** Test seam. */
export function __resetWidgetLinkForTests(): void {
  initialConsumed = false;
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
}): boolean {
  return visible.messageCount > 0 || visible.routingKind !== "default";
}
