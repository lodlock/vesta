// Immutable theme presets. Values: docs/theme-architecture.md §3, approved by the owner
// (mist background, T-2 white assistant bubble with a thin border, T-4 success).

import type { SemanticTokens } from "./tokens";

export const LODNARB_LIGHT: SemanticTokens = {
  surface: { background: "#EAF1EF", raised: "#FFFFFF", muted: "#DCE8E5", pressed: "#CFDFDB" },
  chat: {
    userBubble: "#0F5C66",
    userBubbleAlt: "#2E7973",
    userText: "#FFFFFF",
    assistantBubble: "#FFFFFF",
    assistantText: "#0F2A33",
  },
  accent: { default: "#017279", onAccent: "#FFFFFF", soft: "#BFE3DF", muted: "#E3F2F0" },
  text: { primary: "#0F2A33", secondary: "#4E636B", muted: "#586970", placeholder: "#A7B4B8" },
  status: {
    success: "#36704F",
    successBg: "rgba(54,112,79,0.12)",
    error: "#B4493D",
    errorBg: "rgba(180,73,61,0.10)",
    warning: "#C9851E",
    warningText: "#9A5F0E",
    warningBg: "rgba(201,133,30,0.12)",
    info: "#3C7A9E",
  },
  border: { default: "#D9E3E1", subtle: "#EAF0EE", divider: "rgba(15,42,51,0.08)" },
  control: { disabled: "#C9D4D2" },
  overlay: { scrim: "rgba(1,39,47,0.40)" },
};
