// Readability (contrast) check for imported PTE themes.
// Warnings only — low contrast never refuses a theme import.

import type { PostCogThemeDefinition } from "@postcog/schemas";

export interface ThemeContrastWarning {
  appearance: "light" | "dark";
  pair: "textPrimary" | "textOnAccent";
  ratio: number;
  foreground: string;
  background: string;
}

export const MIN_TEXT_CONTRAST_RATIO = 4.5;

function parseHexColor(input: string): [number, number, number] | null {
  const s = input.trim();
  if (!s.startsWith("#")) return null;
  const hex = s.slice(1);
  if (/^[0-9a-fA-F]{3}$/.test(hex) || /^[0-9a-fA-F]{4}$/.test(hex)) {
    return [
      parseInt(hex[0] + hex[0], 16),
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
    ];
  }
  if (/^[0-9a-fA-F]{6}$/.test(hex) || /^[0-9a-fA-F]{8}$/.test(hex)) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  return null;
}

function relativeLuminance(rgb: [number, number, number]): number {
  const channel = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

export function contrastRatioHex(fg: string, bg: string): number | null {
  const f = parseHexColor(fg);
  const b = parseHexColor(bg);
  if (!f || !b) return null;
  const l1 = relativeLuminance(f);
  const l2 = relativeLuminance(b);
  const light = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (light + 0.05) / (dark + 0.05);
}

/**
 * Checks text-on-surface and text-on-accent contrast for every appearance defined
 * in the theme. Unparseable colors are skipped cleanly without rejecting the theme.
 */
export function checkThemeContrast(theme: PostCogThemeDefinition): ThemeContrastWarning[] {
  const warnings: ThemeContrastWarning[] = [];
  const appearances: ("light" | "dark")[] = ["light", "dark"];
  for (const appearance of appearances) {
    const colors = theme.appearances?.[appearance]?.colors;
    if (!colors) continue;
    const textPrimary = colors.textPrimary;
    const surface = colors.surface ?? colors.canvas;
    if (typeof textPrimary === "string" && typeof surface === "string") {
      const ratio = contrastRatioHex(textPrimary, surface);
      if (ratio !== null && ratio < MIN_TEXT_CONTRAST_RATIO) {
        warnings.push({
          appearance,
          pair: "textPrimary",
          ratio,
          foreground: textPrimary,
          background: surface,
        });
      }
    }
    const textOnAccent = colors.textOnAccent;
    const accent = colors.accent;
    if (typeof textOnAccent === "string" && typeof accent === "string") {
      const ratio = contrastRatioHex(textOnAccent, accent);
      if (ratio !== null && ratio < MIN_TEXT_CONTRAST_RATIO) {
        warnings.push({
          appearance,
          pair: "textOnAccent",
          ratio,
          foreground: textOnAccent,
          background: accent,
        });
      }
    }
  }
  return warnings;
}
