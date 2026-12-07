# LODNARB default palette: proposal for owner review

**Status:** PROPOSAL, not implemented (G01 round-2 item 5, 2026-12-06). No colour in the app
has changed. The owner picks or adjusts the values below. The values then go into the existing
central tokens (`apps/mobile/lib/theme.ts` `colors`, plus the few native and config values
listed under "Affected surfaces"), in a later G01 commit. Runtime theming, user palettes and dark
mode switching remain **G21** (PLANNED). This proposal only replaces the inherited Vesta
defaults. The artwork is not redrawn or recoloured.

## Why

The tokens are still upstream Vesta's warm "hearth" palette: terracotta accent `#C07A56`, tan
user bubble `#C4916E` and cream/brown text. The LODNARB dragon, the wordmark and the icon are
teal and navy on ivory, with small amber highlights, so the chrome and the mark now disagree.

## Colours sampled from the approved artwork

These come from a median-cut sample of the package files in `apps/mobile/assets/brand/`. The
files were only read.

| Source | Dominant colours |
|---|---|
| `lodnarb-dragon-master.png` | teal `#017279` (21%), deep teal-navy `#024558` (20%), navy `#00384B` (19%), ivory `#FEEDD7` (17%), bright teal highlight `#4ECAC0` (7%) |
| `lodnarb-wordmark-light-surface.png` | ink navy `#01272F` … `#011F28` |
| `lodnarb-app-icon-1024x1024.png` | ivory field `#F8F5F0` (69%), navy `#054254`, sage-teal `#62A49C` |
| `lodnarb-adaptive-background.png` (circuit halo) | pale cream and mint, `#FCF5E5`, `#E4F2E3`, `#D3F0E1` |
| dragon amber details (hue 10–55°, saturated) | `#F0A040` … `#F0B050` (small areas only) |

## Proposed light palette (the default; the app is light-only today)

The token names are the existing ones. Only the values change.

| Token | Now (Vesta) | Proposed | Note |
|---|---|---|---|
| `bg` | `#F8F5F1` | `#F8F5F0` | the icon's own ivory field; equals the splash and icon `backgroundColor` |
| `surface` | `#FFFFFF` | `#FFFFFF` | unchanged |
| `surfaceMuted` | `#F0EBE3` | `#EAF1EF` | mist with a trace of the halo's mint, replacing the warm sand |
| `surfaceHover` | `#EAE4DA` | `#DCE8E5` | |
| `userBubble` | `#C4916E` | `#0F5C66` | deep teal, between the dragon's `#017279` and `#024558` |
| `userBubbleLight` | `#D4A889` | `#2E7973` | sampled from the dragon |
| `userText` | `#FFFFFF` | `#FFFFFF` | 7.7:1 on `userBubble` |
| `assistantBubble` | `#F0EBE3` | `#EAF1EF` | same as `surfaceMuted` |
| `assistantText` | `#3D3529` | `#0F2A33` | ink navy from the wordmark; 13.1:1 |
| `accent` | `#C07A56` | `#017279` | the dragon's teal; white text on it 5.7:1, as text on white 5.7:1 |
| `accentSoft` | `#E8CEBE` | `#BFE3DF` | |
| `accentMuted` | `#F3E5DA` | `#E3F2F0` | |
| `warning` | `#C79A54` | `#C9851E` (fill) / `#9A5F0E` (text, 4.8:1) | **amber lives here**, restrained: warnings, plus the first-token and recording highlights if the owner wants them |
| `success` | `#8DAE92` | `#3E7D5A` | 4.5:1 as text |
| `error` | `#C9736A` | `#B4493D` | 4.9:1 as text |
| `info` | `#8BA7BE` | `#3C7A9E` | |
| `textPrimary` | `#2C2620` | `#0F2A33` | 13.8:1 on `bg` |
| `textSecondary` | `#7A7168` | `#4E636B` | 5.8:1 |
| `textMuted` | `#A89E94` | `#7A8B91` | 3.3:1; large or italic secondary text only (the backronym line) |
| `textPlaceholder` | `#C4BAB0` | `#A7B4B8` | |
| `border` / `borderLight` | `#E5DED5` / `#F0EBE3` | `#D9E3E1` / `#EAF0EE` | |
| `disabled` | `#D5CEC5` | `#C9D4D2` | |
| `overlay` | `rgba(44,38,32,0.4)` | `rgba(1,39,47,0.4)` | ink navy scrim |

The `…Bg` semantic tints keep their current alpha, recomputed from the new base colours.

## Proposed dark values (for G21, or for a later dark mode; not wired now)

| Role | Value | Check |
|---|---|---|
| bg | `#0B1E25` | the navy of the wordmark's dark-surface variant |
| surface / surfaceMuted | `#122A33` / `#163440` | |
| textPrimary / textSecondary | `#E6EFEE` / `#A9BCC0` | 14.6:1 / 8.7:1 |
| accent | `#4ECAC0` (dragon highlight teal) | 7.5:1 on surface; navy text on it 8.6:1 |
| userBubble | `#0F5C66` with white text | 7.7:1 |
| warning (amber) | `#F0A040` | 8.0:1 on bg |

`lodnarb-wordmark-dark-surface.png` already exists for a dark empty state.

## Affected surfaces (when the owner settles the values)

- **`apps/mobile/lib/theme.ts` `colors`**: every screen that already uses the tokens (chat,
  composer, Settings, Models, Diagnostics, the assistant overlay).
- **Launcher and splash background `#F8F5F0`** (`app.json` `android.adaptiveIcon.backgroundColor`,
  the `expo-splash-screen` `backgroundColor`, `components/StartupSplash.tsx` `SPLASH`):
  - this ivory is already the icon's own field colour, so the proposal **keeps** it;
  - what reads as "tan" today is the Vesta UI around the mark, not this field;
  - the adaptive icon's visible layer is the owner's circuit-halo artwork, and it stays.
  - Alternative for the owner: a mist splash/launcher field `#EAF1EF`. That changes the
    splash only, needs `SPLASH` and the `StartupSplash` test kept in step, and leaves the
    images untouched.
- **Native widget and Quick Chat colours**, hardcoded copies of the Vesta palette:
  - `native/android/src/main/res/values/widget_colors.xml`;
  - `LodnarbQuickChatActivity.kt`, which hardcodes `#C07A56`, `#2C2620`, `#F8F5F1` and others;
  - `ic_lodnarb_mic_white.xml`.
  Their values change to the matching tokens. The widget's layout redesign stays G09.
- **Screens with hardcoded colours**: only `#FFFFFF` literals in `app/documents.tsx` and
  `app/memories.tsx` (white text on accent buttons). They stay valid on the proposed teal
  (5.7:1); moving them onto tokens is G21's scope.

## Not in this proposal

- No change to any image, including the dragon, the wordmark, the icons, the halo background
  or the notification masks.
- No dark-mode switching, per-profile themes, user-chosen colours or new token
  architecture (G21).
- No widget layout or interaction changes (G09).
