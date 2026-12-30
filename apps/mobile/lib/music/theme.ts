// Maps LODNARB's semantic palette to a PTE host theme (docs/HOST_QUICKSTART.md §4).
// Always sets textOnAccent whenever accent is set so button text remains readable.

import type { PostCogThemeDefinition, ThemeColorTokens } from "@postcog/schemas";
import { LODNARB_LIGHT } from "../theme/presets";
import type { SemanticTokens } from "../theme/tokens";

export function mapSemanticTokensToPteColors(tokens: SemanticTokens): Partial<ThemeColorTokens> {
  return {
    canvas: tokens.surface.background,
    surface: tokens.surface.raised,
    surfaceElevated: tokens.surface.raised,
    surfaceMuted: tokens.surface.muted,
    textPrimary: tokens.text.primary,
    textSecondary: tokens.text.secondary,
    textMuted: tokens.text.muted,
    accent: tokens.accent.default,
    accentMuted: tokens.accent.muted,
    accentPressed: tokens.surface.pressed,
    textOnAccent: tokens.accent.onAccent,
    border: tokens.border.default,
    borderStrong: tokens.border.default,
    divider: tokens.border.divider,
    focus: tokens.accent.default,
    success: tokens.status.success,
    successSurface: tokens.status.successBg,
    warning: tokens.status.warningText,
    warningSurface: tokens.status.warningBg,
    danger: tokens.status.error,
    dangerSurface: tokens.status.errorBg,
    disabledSurface: tokens.control.disabled,
    disabledText: tokens.text.primary,
    disabledBorder: tokens.border.default,
  };
}

export const LODNARB_PTE_THEME: PostCogThemeDefinition = {
  schemaVersion: "1.1.0",
  id: "lodnarb.theme",
  name: "LODNARB",
  version: "1.0.0",
  appearances: {
    light: { colors: mapSemanticTokensToPteColors(LODNARB_LIGHT) },
  },
};
