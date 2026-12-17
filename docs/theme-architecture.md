# LODNARB theme architecture: proposal for owner review

**Status:** ARCHITECTURE FOR REVIEW (2026-12-06; owner decisions T-1…T-4 recorded the same
day, §6). Nothing in this document is implemented. No colour, token or screen has changed. It
brings the foundation of **G21** forward for G01's approved palette, and plans the future
live-preview editor without building it. Implementation of T1 waits for the owner's review of
this document.

**Decisions recorded from the owner (2026-12-06):**

- The palette in `docs/lodnarb-palette-proposal.md` is approved.
- The owner prefers the cooler mist background `#EAF1EF`.
- The owner likes the dark palette.
- Bring G21's foundation forward:
  - typed semantic tokens;
  - light and dark presets;
  - validated persistent overrides;
  - reactive resolution;
  - native access before JS initializes;
  - individual and full reset.
- Coverage: every app surface.
- Preserve the dragon artwork, the wordmark, the halo and the icon geometry.
- Review contrast, and document the surfaces Android controls.
- Plan for a future live-preview editor, with a draft theme kept separate from the active one
  and static demo content. Do not build the advanced editor yet.
- G21's broader requirements (index → G21, M1–M8) stay in force. This document is their
  architecture, not a replacement scope.

**Theme decisions (owner, 2026-12-06; §6):**

- **T-1:** follow the Android system appearance by default, with explicit Light and Dark
  overrides.
- **T-2:** white assistant bubbles with a thin border in the light mist theme.
- **T-3:** mist `#EAF1EF` splash background, provided it integrates cleanly with the existing
  artwork (checked offline in §4.2; confirmed physically at T4).
- **T-4:** the revised success colour `#36704F`.
- The user-overridable architecture (§2.3) and the future live **miniature interface
  preview** (§2.6) remain requirements.

---

## 1. Current state

| Fact | Where |
|---|---|
| One static light palette: `colors` (34 tokens), plus `spacing`, `radii`, `typography` | `apps/mobile/lib/theme.ts` (99 lines) |
| Read at module load by `StyleSheet.create` in about 34 screens and components | `app/`, `components/` |
| Inline colour literals outside the theme: white text on accent (×3), dialog scrims `rgba(0,0,0,0.6)` (×3), the splash field `#F8F5F0` | `app/documents.tsx`, `app/memories.tsx`, `components/FallbackConsentDialog.tsx`, `StallRecoveryDialog.tsx`, `ThreadModelPicker.tsx`, `StartupSplash.tsx` |
| Native copies of the Vesta palette | `native/android/src/main/res/values/widget_colors.xml`, `LodnarbQuickChatActivity.kt`, `ic_lodnarb_mic_white.xml` |
| Build-time-only colours | `app.json`: `userInterfaceStyle: "light"`, the adaptive-icon and splash `backgroundColor`, the `expo-notifications` icon |

Because styles are created at module load, nothing can change colour at runtime. A reactive
theme is therefore a migration of how styles are built, not only a change of values.

---

## 2. Architecture

```text
primitives (immutable source)   palette ramps sampled from the artwork: teal, navy, mist, ivory, amber …
        │
presets (immutable source)      ThemePreset { id, mode: light|dark, tokens: SemanticTokens }   — "lodnarb-light", "lodnarb-dark"
        │
overrides (user data)           ThemeOverrides: Partial<SemanticTokens>, validated; absent key = inherit
        │
resolveTheme()  (pure)          (preset for the effective mode) ⊕ overrides → ResolvedTheme + contrast report
        │
        ├── JS: theme store (zustand) → useTheme() / useThemedStyles(makeStyles)
        └── native mirror: the few colours native surfaces need, written to SharedPreferences
```

### 2.1 Typed semantic tokens

`SemanticTokens` is a TypeScript interface with one key per role, never per screen. Components
ask for a role (`text.secondary`, `chat.userBubble`), never for a hue. The names follow the
inventory in §3. A component token, where one is needed (for example the confirmation card),
is derived from semantic tokens inside `resolveTheme`. It is never a separate user setting
unless G21-M4 promotes it.

Values are `#RRGGBB` or `#RRGGBBAA`. `rgba()` strings are normalized on input. Opacity is part
of the value, so the scrims and tints are ordinary tokens.

### 2.2 Presets

Presets are immutable typed source (`lib/theme/presets.ts`), as frontier catalog records are:

- `lodnarb-light`: the approved palette with the mist background (§3);
- `lodnarb-dark`: the approved dark palette (§3).

A high-contrast preset (G21-M2) is a later addition. The **mode** is a user choice:
`light | dark | system`, with `system` read from React Native's `Appearance` (and, natively,
the configuration's night mode). **The default is `system` (T-1)**, and Light and Dark are
explicit overrides in Settings → Appearance.

The default cannot take effect before the app can draw dark everywhere. While screens are
still migrating (T1–T3), an unmigrated screen renders only the frozen light alias, so a
`system` default would produce half-dark screens. The rule is therefore:

- until T4 ships, `app.json` keeps `userInterfaceStyle: "light"` and the effective mode is
  light whatever the stored setting says, and the mode control is not shown;
- T4 switches `userInterfaceStyle` to `automatic`, exposes the control, and the stored
  default `system` becomes effective;
- a user who never touched the control follows the system from that release on; an explicit
  Light or Dark choice is kept across releases.

### 2.3 Validated, persistent overrides

- An override set holds one patch per preset (`light`, `dark`). Each patch is a partial map
  from token to value. An absent key means "inherit from the preset", the same tri-state idea
  as `lib/frontier/` overlays.
- **Validation happens at the boundary.** An unknown token key, a malformed value or a
  document from a newer schema version is refused whole, with a reason. It is never applied
  in part.
- **Contrast is advisory** (G21-M7). `resolveTheme` returns a contrast report for the declared
  text/background pairs. The UI shows the warnings, and saving is never blocked.
- **Persistence:** one JSON value under the config key `theme_settings_v1`
  (`{ schema: 1, mode, overrides: { light: {…}, dark: {…} } }`). No new table is needed; if one
  is ever introduced, it goes through a numbered migration (CLAUDE.md §15).
- **Reset:**
  - an individual reset deletes one key from one patch;
  - a full reset deletes the patch (or all patches) and keeps the mode.

  Neither touches a preset.
- Overrides hold colours only. No secrets, no device data, no conversation content, so a later
  export (G21-M5) is safe by construction.

### 2.4 Reactive resolution

- `lib/theme/store.ts` holds `{ mode, overrides, resolved, version }`. Changing the mode,
  an override or the system appearance re-runs the pure `resolveTheme` and bumps `version`.
- `useThemedStyles(makeStyles)` memoizes `StyleSheet.create(makeStyles(theme))` per `version`.
  A screen migrates by turning its module-level `StyleSheet.create({...colors.x...})` into a
  `makeStyles(t)` function.
- **Compatibility during migration:** `colors` keeps being exported, frozen to the resolved
  **light** preset with no overrides. Unmigrated screens look exactly as the light preset
  defines. They do not react, and the guard test (§5) lists them until none remain.
- The startup splash, the assistant overlay and the first chat frame read the persisted
  settings **synchronously** from the native mirror (§2.5) before the async SQLite read. A
  dark-mode user therefore never sees a light first frame from JS.

### 2.5 Native access before JS initializes

Some surfaces draw before, or without, JavaScript:

- the Android 12+ system splash;
- the activity window background;
- the status and navigation bars on the first frame;
- the home-screen widget (RemoteViews);
- the Quick Chat activity;
- the foreground-service and reminder notifications (accent colour only).

Two mechanisms, one source:

1. **Build-time resources, generated from the preset source.** A config plugin
   (`plugins/with-theme-colors.js`) writes `values/lodnarb_theme.xml` and
   `values-night/lodnarb_theme.xml` from the same typed presets at prebuild. The widget, Quick
   Chat, notifications and the window background reference those resources instead of
   hardcoded copies. `app.json` changes `userInterfaceStyle` to `automatic` once the dark
   preset is wired.
2. **A runtime mirror for user choices.** When the resolved theme changes, JS writes the
   native-relevant subset (mode plus about 10 colours) to SharedPreferences (`lodnarb_theme`)
   through one small method on an existing native module.
   - `MainApplication.onCreate` applies the saved mode with
     `AppCompatDelegate.setDefaultNightMode` before the first activity draws.
   - The widget, Quick Chat and notification builders read the mirror, falling back to the
     generated resources.
   - Changing the theme refreshes the widget (G21-M4).

The mirror is a cache of the resolved theme, never a second source of truth. If it is absent
or invalid, native surfaces use the resources.

### 2.6 Draft theme for the future live-preview editor (PLANNED, not built)

The owner's requirement is a **live miniature interface preview**: a scaled-down rendering of
real LODNARB components (not a screenshot or a colour swatch list) that updates as each token
is edited.

- The editor edits a **draft**: a copy of the active overrides held in editor state, never in
  the persisted setting.
- The preview renders inside a scoped `ThemeProvider` bound to the draft, at miniature scale
  (a `transform: scale` container around the ordinary components, so what is previewed is the
  same code that ships, not a mock).
- The preview shows **static demo content** only:
  - a fixed sample conversation;
  - a confirmation card;
  - a clarification;
  - an error card;
  - a code block;
  - the assistant card.

  It never shows the user's real conversations, memories or documents.
- **Apply** validates the draft and replaces the active overrides atomically. **Cancel**
  discards it. Nothing outside the preview reacts until Apply.
- Contrast warnings in the editor come from the same `resolveTheme` report.

The token, preset, override and resolver layers in §2.1–§2.4 are exactly what the editor
needs, so building it later requires no new architecture.

---

## 3. Token inventory

Light values are the approved palette with the owner's mist background. Contrast ratios were
computed with the WCAG 2.x relative-luminance formula for this document. Stage T1 turns them
into a test table rather than prose.

| Semantic token | Today's `colors` key | Light (`lodnarb-light`) | Dark (`lodnarb-dark`) | Contrast notes |
|---|---|---|---|---|
| `surface.background` | `bg` | **`#EAF1EF`** (mist, owner preference) | `#0B1E25` | |
| `surface.raised` | `surface` | `#FFFFFF` | `#122A33` | cards, header, input |
| `surface.muted` | `surfaceMuted` | `#DCE8E5` | `#163440` | see T-2 |
| `surface.pressed` | `surfaceHover` | `#CFDFDB` | `#1C3E4B` | |
| `chat.userBubble` | `userBubble` | `#0F5C66` | `#0F5C66` | white text 7.66:1 |
| `chat.userBubbleAlt` | `userBubbleLight` | `#2E7973` | `#2E7973` | |
| `chat.userText` | `userText` | `#FFFFFF` | `#FFFFFF` | |
| `chat.assistantBubble` | `assistantBubble` | **`#FFFFFF`** (T-2, decided) | `#163440` | ink text 15.0:1 (on white), 11.2:1 (dark) |
| `chat.assistantBubbleBorder` | *(new)* | `border.default` `#D9E3E1`, 1 dp (T-2) | none (the dark bubble already separates from the background) | component token derived in `resolveTheme` |
| `chat.assistantText` | `assistantText` | `#0F2A33` | `#E6EFEE` | |
| `accent.default` | `accent` | `#017279` | `#4ECAC0` | as text on mist 4.97:1; white on it 5.70:1; dark: navy text on it 8.59:1 |
| `accent.onAccent` | *(inline `#FFFFFF` ×3)* | `#FFFFFF` | `#0B1E25` | new token, replacing the literals |
| `accent.soft` | `accentSoft` | `#BFE3DF` | `#1F4F57` | |
| `accent.muted` | `accentMuted` | `#E3F2F0` | `#14313A` | |
| `text.primary` | `textPrimary` | `#0F2A33` | `#E6EFEE` | 13.10:1 on mist; 14.63:1 dark |
| `text.secondary` | `textSecondary` | `#4E636B` | `#A9BCC0` | 5.52:1 on mist; 8.68:1 dark |
| `text.muted` | `textMuted` | `#586970` | `#7F959B` | 4.99:1 on mist, 5.72:1 on white. Was `#7A8B91` (3.09:1); darkened 2026-12-17 at the owner's request because screens use it for small text. Dark value not reviewed |
| `text.placeholder` | `textPlaceholder` | `#A7B4B8` | `#5F767D` | placeholder only (2.13:1 on white, as platform placeholders are) |
| `status.success` | `success` | **`#36704F`** (T-4, decided; was `#3E7D5A`) | `#7FC59B` | `#3E7D5A` is 4.28:1 on mist, below 4.5; `#36704F` is 5.11:1 |
| `status.successBg` | `successBg` | success @ 12% | success @ 16% | |
| `status.error` | `error` | `#B4493D` | `#F08A7E` | 4.63:1 on mist |
| `status.errorBg` | `errorBg` | error @ 10% | error @ 16% | |
| `status.warning` (fill) / `status.warningText` | `warning` | `#C9851E` / `#9A5F0E` | `#F0A040` | amber text 4.56:1 on mist; dark amber 8.00:1 |
| `status.warningBg` | `warningBg` | warning @ 12% | warning @ 16% | |
| `status.info` | `info` | `#3C7A9E` | `#8CC3E0` | |
| `border.default` | `border` | `#D9E3E1` | `#24434F` | |
| `border.subtle` | `borderLight` | `#EAF0EE` | `#1A3640` | |
| `border.divider` | `divider` | `rgba(15,42,51,0.08)` | `rgba(230,239,238,0.08)` | |
| `control.disabled` | `disabled` | `#C9D4D2` | `#2E4A54` | |
| `overlay.scrim` | `overlay` | `rgba(1,39,47,0.40)` | `rgba(0,0,0,0.55)` | |
| `overlay.dialogScrim` | *(inline `rgba(0,0,0,0.6)` ×3)* | `rgba(1,39,47,0.60)` | `rgba(0,0,0,0.65)` | new token, replacing the literals |
| `splash.background` | *(StartupSplash, `app.json`)* | **`#EAF1EF`** mist (T-3, conditional; §4.2) | `#0B1E25` | the launcher's adaptive-icon background stays ivory `#F8F5F0`: it is artwork configuration, not the splash |
| `native.widget.*`, `native.quickChat.*` | *(XML/Kotlin copies)* | generated from the tokens above | generated | §2.5 |

The dark values of `accent.soft`, `accent.muted`, `surface.pressed`, the borders, the disabled
colour and the status colours are **derived proposals** for review. The owner approved the dark
direction; these fill the roles the proposal did not list. One measured caveat: in dark mode
the user bubble `#0F5C66` on the background `#0B1E25` is 2.24:1 as a shape edge. Its text is
fine (7.66:1). T1 decides whether the bubble needs a 1 px `border.default` in dark mode.

---

## 4. Surface coverage

**JS surfaces:** every screen under `app/` and every component under `components/`. This
includes:

- chat: bubbles, Markdown, code, confirmation, clarification and error cards, producer/debug
  details;
- the composer, headers and navigation;
- Settings, Models, Diagnostics (with the event-log controls), Memories and Documents;
- the assistant overlay and its result card;
- the fallback-consent, stall-recovery and thread-model dialogs;
- the startup splash;
- the empty state, which uses `lodnarb-wordmark-dark-surface.png` in dark mode.

**Native surfaces we control:**

- the window background on the first frame;
- the status and navigation bar icon style;
- the widget (the colours RemoteViews can apply);
- the Quick Chat activity;
- the notification accent colour.

**Artwork is never altered.** The dragon, the wordmark, the halo (adaptive-icon background)
and the icon geometry stay as supplied (`assets/brand/ARTWORK.md`). Dark mode only chooses
between the existing light-surface and dark-surface wordmark files.

### 4.1 Surfaces Android controls (G21-M8)

| Surface | What LODNARB controls | What it cannot control |
|---|---|---|
| Android 12+ system splash | background colour and icon, from resources (the light or night variant follows the **system** setting) | the animation; any in-app mode choice on a cold start, because the splash draws before app code runs. An in-app "dark" with a system "light" shows a light system splash, then dark from the first app frame |
| Launcher and adaptive icon | the supplied layers | the OEM mask shape; Android 13 themed (monochrome) icons; launcher label colour |
| Notifications and channels | small-icon mask, accent colour, content | shade chrome, background and typography (system and OEM); the channel settings UI |
| Status and navigation bars | light or dark icon style; edge-to-edge drawing | gesture-bar rendering; OEM overlays |
| System dialogs | none | runtime permissions, the default-assistant role picker, the share sheet, the keyboard, notification-permission prompts |
| Lock screen and default-assistant system UI | LODNARB's own activity content | keyguard chrome; the system assistant invocation animation |
| Widget host | colours RemoteViews accepts | the launcher's widget corners, padding and background treatment on some OEMs |
| Dynamic colour (Material You) | not adopted (decision D-T3) | |

### 4.2 Mist splash: offline integration check (T-3)

The owner chose mist for the splash on condition that it integrates cleanly with the existing
artwork. Measured offline from `assets/brand/lodnarb-splash-icon.png` (1024×1024, unchanged;
hash in `ARTWORK.md`):

- the image has **no background field**: about 84 % of it is fully transparent, including all
  four edges, so the splash colour shows directly around the mark and no ivory square or
  circle appears on mist;
- about 9 % of the mark's opaque pixels are ivory-coloured (`#F8F5F0` ± 8). They are
  highlights inside the artwork, drawn on top of whatever field is behind, and they stay
  ivory on mist;
- the anti-aliased edge (about 2,500 semi-transparent sample pixels) composites onto the field,
  so it blends with mist exactly as it does with ivory.

Only `backgroundColor` changes (in `app.json`'s `expo-splash-screen` entry and the
`StartupSplash` continuation, which must match it so the hand-over shows no seam). The image,
its scale and its mask are untouched. The remaining question, whether the ivory highlights
read well on mist, is visual and is checked on the device in T4's physical check, in both the
system splash and the `StartupSplash` continuation. If they do not, the splash stays ivory
and nothing else in the theme changes.

---

## 5. Staged implementation plan

Each stage is its own goal-scoped commit set with targeted tests. None changes behaviour
outside its scope.

| Stage | Content | Acceptance |
|---|---|---|
| **T0** | This document; owner review | decisions T-1…T-4 settled (2026-12-06); the document itself awaits review |
| **T1. Token foundation and approved palette** | `lib/theme/tokens.ts` (`SemanticTokens`), `presets.ts` (light and dark), pure `resolveTheme` with a contrast report; `colors` kept as the frozen light alias with the approved values (mist background, success `#36704F`, white bordered assistant bubbles); `accent.onAccent` and `overlay.dialogScrim` replace the six inline literals; native XML/Kotlin copies changed to the light values | a contrast test table for every declared text/background pair in both presets; a type test that every preset defines every token; the existing UI tests pass; the artwork hashes in `ARTWORK.md` unchanged |
| **T2. Reactive resolution and mode** | theme store, `useTheme`/`useThemedStyles`, mode `light`/`dark`/`system` with stored default `system` (not yet effective, §2.2); screens migrated in batches; a guard test failing on new colour literals or new static `colors` imports outside an allowlist that shrinks to zero | every migrated screen re-renders on a mode change (component tests); the guard catches a seeded violation; nothing visible changes while the mode is light |
| **T3. Persistent overrides and reset** | `theme_settings_v1`, boundary validation, individual and full reset, Settings → Appearance (mode and reset only, no editor) | real-SQLite round-trip across restart; invalid or newer documents refused whole; reset deletes exactly the key or the patch |
| **T4. Native access** | `plugins/with-theme-colors.js` (generated `values`/`values-night`), SharedPreferences mirror, `AppCompatDelegate` mode at start, widget, Quick Chat, notification accent, `userInterfaceStyle: automatic`, mist splash background (T-3), the Settings → Appearance mode control; the `system` default becomes effective | plugin unit tests on the generated XML; mirror round-trip and fallback tests; a physical check of first frame, widget, Quick Chat and the mist splash (§4.2) with the system in light and in dark, and with each explicit override (APK authorized by the owner) |
| **T5. Live-preview editor and management (G21-M5–M7)** | draft theme, live miniature interface preview (§2.6) with static demo content, per-token editing with advisory contrast, import/export, per-profile themes after G11 | **PLANNED.** Not started until the owner asks |

T1 can ride with G01 as the palette application. T2–T4 are G21-M1–M4 under this architecture.
A Kotlin change in T4 needs a prebuild and an APK. Neither is run without the owner's
authorization.

---

## 6. Owner decisions (resolved 2026-12-06)

| ID | Question | Decision |
|---|---|---|
| T-1 | Default mode | **Follow the Android system appearance by default**, with explicit Light and Dark overrides. Effective from T4; light until then (§2.2) |
| T-2 | On the mist background, a mist-tinted assistant bubble (`#DCE8E5`) is only 1.10:1 as a shape against the background | **White assistant bubbles with a thin (1 dp) `border.default` border** in the light mist theme |
| T-3 | Splash field: ivory `#F8F5F0` or mist `#EAF1EF` | **Mist**, provided it integrates cleanly with the artwork: offline check passed (§4.2), physical check at T4; ivory is kept if it fails. The launcher's adaptive-icon background is unchanged |
| T-4 | `status.success` | **`#36704F`** (5.11:1 on mist) |

D-T1…D-T4 (index) remain as recorded: presets, per-profile themes, dynamic colour and export
format.
