// Shared clipboard helper using the app's existing React Native Clipboard API.
// Enforces CLIPBOARD_MAX_BYTES (Android Binder safety) and never logs copied text.

import { Clipboard } from "react-native";
import { CLIPBOARD_MAX_BYTES, utf8ByteLength } from "../diagnostics/clipboard-safe";

export type CopyResult =
  | { ok: true }
  | { ok: false; reason: "empty" | "too_large" | "failed" };

export function copyTextToClipboard(text: string): CopyResult {
  if (!text) return { ok: false, reason: "empty" };
  try {
    if (utf8ByteLength(text) > CLIPBOARD_MAX_BYTES) {
      return { ok: false, reason: "too_large" };
    }
    Clipboard.setString(text);
    return { ok: true };
  } catch {
    return { ok: false, reason: "failed" };
  }
}
