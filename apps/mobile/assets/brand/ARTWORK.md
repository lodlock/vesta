# LODNARB artwork

Source: owner-supplied **LODNARB Production Artwork v1**
(`LODNARB_Production_Artwork_v1.zip`, SHA-256
`64ca232b5b738d1df03f2fa6cf8389b1a0d9e810f354e81cfd135e92d29fdc2a`). Its `SHA256SUMS`
verified 30/30 before integration, and every file below is a byte-identical copy of the
package's `assets/` output. The dragon and wordmark were extracted from the approved originals,
not regenerated. Do not redraw, recolour, crop or re-pad them here. If a mark needs to change,
take it back to the owner. The package's `references/` originals and `PREVIEW.png` are
owner-held design evidence, and they are not app resources.

The graphics carry no text besides the name. Rotating backronyms are separate, accessible text
(PLANNED; the catalog is supplied separately) and are never baked into an image.

## Where each file is used

| Package file | Repository location | Used by |
|---|---|---|
| `lodnarb-app-icon-1024x1024.png` | `assets/brand/` | `app.json` `expo.icon`: legacy `mipmap-*/ic_launcher{,_round}.webp` |
| `lodnarb-adaptive-foreground.png` | `assets/brand/` | `android.adaptiveIcon.foregroundImage` |
| `lodnarb-adaptive-background.png` | `assets/brand/` | `android.adaptiveIcon.backgroundImage` (circuit halo, the recommended default) |
| `lodnarb-adaptive-background-solid.png` | `assets/brand/` | not used; the plain ivory fallback background |
| `lodnarb-adaptive-monochrome.png` | `assets/brand/` | `android.adaptiveIcon.monochromeImage` (Android 13+ themed icon) |
| `lodnarb-splash-icon.png` | `assets/brand/` | `expo-splash-screen` `image`, `imageWidth` 240; continued by `components/StartupSplash.tsx` while init runs |
| `lodnarb-dragon-logo.png` | `assets/brand/` | first-token indicator (`components/FlameIndicator.tsx`) |
| `lodnarb-wordmark-light-surface.png` | `assets/brand/` | chat empty-state title (`app/index.tsx`); the app is light-only |
| `lodnarb-wordmark-dark-surface.png` | `assets/brand/` | not used yet (no dark UI) |
| `lodnarb-lockup-{light,dark}-surface.png` | `assets/brand/` | repository `README.md` header (`<picture>`, follows the GitHub colour scheme) |
| `lodnarb-dragon-master.png` | `assets/brand/` | chat empty state (`app/index.tsx`): the transparent emblem at its own 848×1087 aspect, 112 dp tall, no background circle (owner correction after build 1210); also the source master for future vector/animation work |
| `lodnarb-widget-logo.png` | `assets/brand/` | not used; the 512 px source of the widget logo |
| `lodnarb-notification-master.png` | `assets/brand/` | not used; the 512 px source of the notification mask |
| `lodnarb-widget-logo-192.png` | `native/android/src/main/res/drawable-nodpi/ic_lodnarb_logo.png` | home-screen widget (`layout/lodnarb_widget_layout.xml`), Quick Chat (`LodnarbQuickChatActivity`) |
| `ic_lodnarb_notification-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}.png` | `native/android/src/main/res/drawable-<density>/ic_lodnarb_notification.png` | foreground-service small icon (`LodnarbService`) |
| `ic_lodnarb_notification-xxxhdpi.png` (same file) | as above | `expo-notifications` `icon` → generated `drawable-*/notification_icon.png` for reminders |

The `native/android/src/main/res` files reach the generated tree through
`plugins/with-system-actions.js`. The launcher, splash and notification densities are generated
at prebuild by Expo's own plugins from `app.json`. Nothing is hand-placed in `android/`, so all
of this survives `expo prebuild --clean`.

Placement and scaling notes:

- **Adaptive icon.** Expo SDK 58 (`@expo/prebuild-config` `withAndroidIcons`) resizes each
  full 1024 px layer to 108 dp (`cover`) and adds no inset. The package's 66/108 safe-zone
  padding is therefore applied once, not twice. The adaptive background colour is `#F8F5F0`
  (`iconBackground`), used wherever a background image is absent.
- **Splash.** `expo-splash-screen` 58 draws the image at `imageWidth` dp, centred on a 288 dp
  transparent canvas. Android 12+ masks the result to a 192 dp circle. At 240 dp, the mark's
  furthest opaque pixel is 76.6 dp from the centre, so it is not cropped. The background is
  `#F8F5F0`.
- **Widget logo.** The widget logo sits in `drawable-nodpi`: one 192 px bitmap, enough for the
  32 dp widget and the 26 dp Quick Chat icon at xxxhdpi, and never upscaled per density.

## Generated output (clean `full` prebuild, Expo SDK 58.1.0)

| Resource | mdpi | hdpi | xhdpi | xxhdpi | xxxhdpi |
|---|---|---|---|---|---|
| `mipmap/ic_launcher.webp`, `ic_launcher_round.webp` | 48 | 72 | 96 | 144 | 192 |
| `mipmap/ic_launcher_{foreground,background,monochrome}.webp` | 108 | 162 | 216 | 324 | 432 |
| `drawable/splashscreen_logo.png` | 288 | 432 | 576 | 864 | 1152 |
| `drawable/notification_icon.png` | 24 | 36 | 48 | 72 | 96 |
| `drawable/ic_lodnarb_notification.png` | 24 | 36 | 48 | 72 | 96 |

(Square, in pixels. `ic_lodnarb_logo.png` is 192 × 192 in `drawable-nodpi`.)
`mipmap-anydpi-v26/ic_launcher.xml` declares background, foreground and monochrome layers. The
foreground's and the monochrome's furthest opaque pixel is 32.3 dp from the centre, inside the
33 dp safe-zone radius. Both notification icons are white wherever alpha is non-zero.

These are offline checks. Launcher masks, the native splash, notification tint and the widget
still need a physical device.

## SHA-256

```text
d1f3f14fd1206ab700b83163d223cfd6d96e56971df4507b45c2cf04ad23610f  assets/brand/lodnarb-adaptive-background-solid.png
0dc55bafa439aae778fa9964063efcd6e47c268c626a43a4e92a6d1ff3a1a8b6  assets/brand/lodnarb-adaptive-background.png
e24b5bccf259fc6f7d3a6e3355dc54d4ca6f7af055b337fa1dff590b06131335  assets/brand/lodnarb-adaptive-foreground.png
0c99710eaff7595faac105b053f558f730c16b5c58b0844dab5b68451a6f623a  assets/brand/lodnarb-adaptive-monochrome.png
9456c6973f536b0d399a1a514f1341652a3574e27dfa2368b487d5d12685c825  assets/brand/lodnarb-app-icon-1024x1024.png
2804e90a90193364d5548da398eb3baf2b8a27ef46b0c1cf7ad59dbf9117bbd9  assets/brand/lodnarb-dragon-logo.png
01e7e22a42486f9d585ca6e07988f2c0a5c012c84adabeb11e536a80a14c09e7  assets/brand/lodnarb-dragon-master.png
985f2a576e6b1586f5e0227d7fbd09eeb4662d857fedd11be51a9476deb1132f  assets/brand/lodnarb-lockup-dark-surface.png
d44fed1ff27c9f344fc6346206be45fd6fbe8cb13228f016bc900f15b233bbb4  assets/brand/lodnarb-lockup-light-surface.png
c508a56175d5ecde5348d1a1be1ee66757617139a848dd777f204ad8dd281a0c  assets/brand/lodnarb-notification-master.png
8c2e44035c99560d9d506b34f6b65c3fc681b5534bcbf9a4c5b7fab28e6cdd54  assets/brand/lodnarb-splash-icon.png
4dbb64d58059a26a101fa17810063d25da622e761834afda12d69c0e9f762772  assets/brand/lodnarb-widget-logo.png
8587e107e24b9ee30a36537134512978c975fb9b26028eeef799cefa2bebf106  assets/brand/lodnarb-wordmark-dark-surface.png
2798594aac36744dc694e8455eae8e627b8ba803948ba6896708cc2d2e061766  assets/brand/lodnarb-wordmark-light-surface.png
bbf62634c0a44ea3278d9a6b2d7b1eb8f94c892fe71689dae306875c930da70d  native/android/src/main/res/drawable-nodpi/ic_lodnarb_logo.png
f90d5f735c22b7318821b717fbba7070974b021a3a33aee58e4d2741e33d6fed  native/android/src/main/res/drawable-mdpi/ic_lodnarb_notification.png
5515b7312a1bfd53c63c224ef3f5b84e4695c8f468b7bc7a41fcfb8b7f97f390  native/android/src/main/res/drawable-hdpi/ic_lodnarb_notification.png
7f4c2c2dc86d7fe738897469c03c25d1f8fe03e981fea247325cab23d0e76ee6  native/android/src/main/res/drawable-xhdpi/ic_lodnarb_notification.png
bda347266f1266a19c719972675230e7963600c55925ea24ec5c387455f0b068  native/android/src/main/res/drawable-xxhdpi/ic_lodnarb_notification.png
174faf642daf294dea9ec8a8c2267f2913275c0c2d8b71a2e2e6b71528d273c6  native/android/src/main/res/drawable-xxxhdpi/ic_lodnarb_notification.png
```

Paths are relative to `apps/mobile/`.

## Upstream artwork

`vesta-app-icon-1024x1024.png`, `vesta-flame-logo-1024x1024.png`, `vesta-wordmark.png` and
`flame-192.png` in this directory are upstream Vesta's artwork. They are kept as upstream's
work and nothing in the app references them. The flame drawable `ic_lodnarb_flame.png` was
removed from the native resources, because anything in that directory ships in the APK. It
remains in git history.
