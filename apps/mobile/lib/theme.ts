/**
 * LODNARB design tokens.
 *
 * `colors` is the static light alias over the semantic tokens (lib/theme/tokens.ts, presets.ts),
 * kept so every existing screen takes the approved palette without being rewritten. It does not
 * react to anything: a theme store, dark mode and user overrides are G21
 * (docs/theme-architecture.md).
 */

import { LODNARB_LIGHT as t } from "./theme/presets";

export const colors = {
  bg: t.surface.background,
  surface: t.surface.raised,
  surfaceMuted: t.surface.muted,
  surfaceHover: t.surface.pressed,

  userBubble: t.chat.userBubble,
  userBubbleLight: t.chat.userBubbleAlt,
  userText: t.chat.userText,
  assistantBubble: t.chat.assistantBubble,
  assistantText: t.chat.assistantText,

  accent: t.accent.default,
  onAccent: t.accent.onAccent,
  accentSoft: t.accent.soft,
  accentMuted: t.accent.muted,

  success: t.status.success,
  successBg: t.status.successBg,
  error: t.status.error,
  errorBg: t.status.errorBg,
  // Existing screens use this one key for text as well as borders, so it is the text amber.
  warning: t.status.warningText,
  warningBg: t.status.warningBg,
  info: t.status.info,

  textPrimary: t.text.primary,
  textSecondary: t.text.secondary,
  textMuted: t.text.muted,
  textPlaceholder: t.text.placeholder,

  border: t.border.default,
  borderLight: t.border.subtle,
  divider: t.border.divider,

  disabled: t.control.disabled,
  overlay: t.overlay.scrim,
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
} as const;

export const radii = {
  sm: 8,
  md: 12,
  lg: 18,
  xl: 22,
  full: 999,
} as const;

export const typography = {
  body: {
    fontSize: 15.5,
    lineHeight: 23,
  },
  bodySmall: {
    fontSize: 13,
    lineHeight: 19,
  },
  caption: {
    fontSize: 12,
    lineHeight: 16,
  },
  heading: {
    fontSize: 28,
    fontWeight: "700" as const,
    letterSpacing: 0.5,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600" as const,
    letterSpacing: 1.2,
    textTransform: "uppercase" as const,
  },
  button: {
    fontSize: 14,
    fontWeight: "600" as const,
  },
} as const;
