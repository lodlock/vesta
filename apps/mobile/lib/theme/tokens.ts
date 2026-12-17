// Semantic colour tokens (G21-T1, docs/theme-architecture.md §2.1 and §3). One key per ROLE,
// never per screen and never per hue.
//
// This is the light foundation only. The dark preset, the resolver, overrides and the reactive
// store are the rest of G21 and do not exist yet.

export interface SemanticTokens {
  surface: { background: string; raised: string; muted: string; pressed: string };
  chat: { userBubble: string; userBubbleAlt: string; userText: string; assistantBubble: string; assistantText: string };
  accent: { default: string; onAccent: string; soft: string; muted: string };
  /** `muted` is small text on many screens: 4.5:1 on background, raised, surface.muted and
   *  accent.muted. Not for accent.soft or surface.pressed; use `secondary` there. */
  text: { primary: string; secondary: string; muted: string; placeholder: string };
  status: {
    success: string; successBg: string;
    error: string; errorBg: string;
    /** Amber as a fill. As text it fails contrast; use `warningText`. */
    warning: string; warningText: string; warningBg: string;
    info: string;
  };
  border: { default: string; subtle: string; divider: string };
  control: { disabled: string };
  overlay: { scrim: string };
}
