// Expo Router's hook for URLs the SYSTEM opens the app with (cold and warm). See
// lib/navigation/widget-link.ts: the home-screen widget's `lodnarb://chat?…` links are the chat
// screen (`/`), and their payload is read by app/_layout.tsx from React Native Linking — never
// from a route parameter. Every other path is left exactly as it arrived.

import { redirectWidgetSystemPath } from "../lib/navigation/widget-link";

export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  try {
    return redirectWidgetSystemPath(path);
  } catch {
    return path;
  }
}
