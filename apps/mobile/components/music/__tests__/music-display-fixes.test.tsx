import React from "react";
import * as ReactNative from "react-native";
import { StyleSheet, Text } from "react-native";
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { createHostedContext, resolveTheme } from "@postcog/core";
import type { PteComponentProps } from "@postcog/components-react-native";
import {
  createMusicModelsComponent,
  createMusicPlayerComponent,
  createMusicSongsComponent,
} from "../MusicComponents";
import { HostedPage } from "../HostedPage";
import { useMusicAddonStore } from "../../../lib/music/store";
import { MUSIC_ACTION_PREFIX, MUSIC_SCREEN_COMPOSE, MUSIC_UI_TEMPLATE, translateMusicKey } from "../../../lib/music/template";
import { LODNARB_PTE_THEME } from "../../../lib/music/theme";
import { MUSIC_MODELS, type MusicSongRecord } from "../../../lib/music/types";

type Rgb = [number, number, number];

function parseColor(value: string, backdrop: Rgb): Rgb {
  const trimmed = value.trim();
  if (trimmed === "transparent") return backdrop;
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    const full = hex.length === 3 ? hex.split("").map((ch) => ch + ch).join("") : hex;
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(trimmed);
  if (!rgba) throw new Error(`Unsupported colour format: "${value}"`);
  const alpha = rgba[4] === undefined ? 1 : Number(rgba[4]);
  return [
    Number(rgba[1]) * alpha + backdrop[0] * (1 - alpha),
    Number(rgba[2]) * alpha + backdrop[1] * (1 - alpha),
    Number(rgba[3]) * alpha + backdrop[2] * (1 - alpha),
  ];
}

function blend(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function luminance([r, g, b]: Rgb): number {
  const srgb = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function collectButtonContrasts(tree: ReactTestRenderer, cardBg: Rgb): { testID: string; ratio: number }[] {
  const buttons = tree.root.findAll(
    (n: ReactTestInstance) =>
      n.props?.accessibilityRole === "button" &&
      typeof n.props?.testID === "string" &&
      typeof n.type === "string",
  );
  return buttons.map((btn) => {
    const btnStyle = StyleSheet.flatten(btn.props.style) as {
      backgroundColor?: string;
      opacity?: number;
    };
    const opacity = btnStyle.opacity ?? 1;
    const rawBg = parseColor(btnStyle.backgroundColor ?? "transparent", cardBg);
    const effectiveBg = blend(rawBg, cardBg, opacity);

    const textNode = btn.findByType(Text);
    const textStyle = StyleSheet.flatten(textNode.props.style) as { color?: string };
    const rawFg = parseColor(textStyle.color ?? "#000000", effectiveBg);
    const effectiveFg = blend(rawFg, cardBg, opacity);

    return { testID: btn.props.testID as string, ratio: contrastRatio(effectiveFg, effectiveBg) };
  });
}

function resolvedTheme() {
  return resolveTheme({
    hostContext: createHostedContext({
      hostId: "lodnarb",
      profileId: "default",
      appearance: "light",
    }),
    hostTheme: LODNARB_PTE_THEME,
  }).theme;
}

const dummyNode = {} as PteComponentProps["node"];
const dummyCallbacks: PteComponentProps["callbacks"] = {
  state: {},
  activeScreenId: MUSIC_SCREEN_COMPOSE,
  onStateChange: () => {},
  onDispatchAction: () => {},
  onSelectScreen: () => {},
  onTogglePanelCollapse: () => {},
  translate: translateMusicKey,
  fieldErrors: {},
};

const SONG: MusicSongRecord = {
  id: "s1",
  title: "Morning Rain",
  filePath: "fake://outputs/s1.mp3",
  format: "mp3",
  durationSeconds: 60,
  sizeBytes: 123_456,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  deviceUsed: "npu",
  modelId: "yue2-3b-q5_k_m",
  seed: 42,
  steps: 32,
  score: "full",
  guidance: 1.5,
  faultCount: 1,
  styleBytes: 10,
  lyricsBytes: 20,
  abcBytes: 0,
};

describe("music display fixes (brief 078)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("says what each model is for, and calls no transcriber a backbone", async () => {
    const ModelsView = createMusicModelsComponent(() => {});
    useMusicAddonStore.setState({
      models: {
        freeBytes: null,
        activeTransferId: null,
        models: MUSIC_MODELS.map((asset) => (
          { asset, status: "not_installed" as const, bytesDownloaded: 0, verified: false, resumable: false, filePath: null, error: null })),
      },
    });
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <ModelsView node={dummyNode} theme={resolvedTheme()} callbacks={dummyCallbacks} renderChildren={() => null} />,
      );
    });
    const shown = JSON.stringify(tree.toJSON());
    const count = (role: string, text: string) => {
      expect([role, shown.split(text).length - 1]).toEqual([role, MUSIC_MODELS.filter((m) => m.role === role).length]);
    };
    count("backbone", "Backbone (choose one)");
    count("vae", "Audio decoder (required)");
    count("transcriber", "For scores from recordings (optional)");
    act(() => tree.unmount());
  });

  it("every button in music models, player, and songs lists meets 4.5:1 contrast in normal, disabled, and danger states", async () => {
    const theme = resolvedTheme();
    const cardBg = parseColor(theme.colors.surface, [255, 255, 255]);
    const assets = MUSIC_MODELS;

    useMusicAddonStore.setState({
      models: {
        freeBytes: null,
        activeTransferId: assets[0].id,
        models: [
          { asset: assets[0], status: "downloading", bytesDownloaded: 100, verified: false, resumable: false, filePath: null, error: null },
          { asset: assets[1], status: "not_installed", bytesDownloaded: 0, verified: false, resumable: false, filePath: null, error: null },
          { asset: assets[2], status: "paused", bytesDownloaded: 50, verified: false, resumable: true, filePath: "/p", error: null },
          { asset: assets[3], status: "installed", bytesDownloaded: assets[3].sizeBytes, verified: true, resumable: false, filePath: "/v", error: null },
        ],
      },
      songs: [SONG],
      playback: { songId: SONG.id, playing: false, positionSeconds: 10, durationSeconds: 60 },
      isFakePlayer: false,
    });

    const ModelsView = createMusicModelsComponent(() => {});
    const PlayerView = createMusicPlayerComponent(() => {});
    const SongsView = createMusicSongsComponent(() => {}, () => {});

    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <>
          <ModelsView node={dummyNode} theme={theme} callbacks={dummyCallbacks} renderChildren={() => null} />
          <PlayerView node={dummyNode} theme={theme} callbacks={dummyCallbacks} renderChildren={() => null} />
          <SongsView node={dummyNode} theme={theme} callbacks={dummyCallbacks} renderChildren={() => null} />
        </>,
      );
    });

    const checked = collectButtonContrasts(tree, cardBg);
    expect(checked.length).toBeGreaterThanOrEqual(13);
    for (const item of checked) {
      expect({ testID: item.testID, passes: item.ratio >= 4.5, ratio: Number(item.ratio.toFixed(2)) }).toEqual({
        testID: item.testID,
        passes: true,
        ratio: Number(item.ratio.toFixed(2)),
      });
    }

    // Confirm the blocked Download and Resume buttons really rendered disabled.
    const downloadBlocked = tree.root.findByProps({ testID: `music-model-download-${assets[1].id}` });
    expect(downloadBlocked.props.disabled).toBe(true);
    const resumeBlocked = tree.root.findByProps({ testID: `music-model-resume-${assets[2].id}` });
    expect(resumeBlocked.props.disabled).toBe(true);

    await act(async () => { tree.unmount(); });
  });

  it("wraps compose action buttons and stacks Length/Seed in one column at 320 dp and fontScale 1.3", async () => {
    const mockWindow = { width: 320, height: 640, scale: 2, fontScale: 1.3 };
    jest.spyOn(ReactNative.Dimensions, "get").mockReturnValue(mockWindow);
    jest.spyOn(ReactNative, "useWindowDimensions").mockReturnValue(mockWindow);

    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <HostedPage
          definition={MUSIC_UI_TEMPLATE}
          hostId="lodnarb"
          profileId="default"
          appearance="light"
          theme={LODNARB_PTE_THEME}
          actionPrefixes={[MUSIC_ACTION_PREFIX]}
          handlers={{}}
          hostState={{
            statusText: "Models missing",
            statusTone: "warning",
            progressText: "",
            isFakeEngine: false,
            engineAvailable: true,
            isRunning: false,
            modelsMissing: true,
            freeSpaceText: "Free: 10 GB",
            modelsStatusText: "",
            songsStatusText: "",
          }}
          controlledState={{ lengthMode: "fixed" }}
          activeScreenId={MUSIC_SCREEN_COMPOSE}
          localization={{ translate: translateMusicKey }}
          confirm={async () => true}
          onProblem={() => {}}
        />,
      );
    });

    const actions = tree.root.findByProps({ testID: "pte-hstack-music.compose.actions" });
    expect(StyleSheet.flatten(actions.props.style)).toMatchObject({
      flexDirection: "row",
      flexWrap: "wrap",
    });
    expect(tree.root.findAllByProps({ testID: "pte-button-music.compose.openModelsBtn" }).length).toBeGreaterThan(0);

    const lengthSeedGrid = tree.root.findAll(
      (n: ReactTestInstance) => n.props?.testID === "pte-grid-music.compose.lengthSeedRow" && typeof n.type === "string",
    )[0];
    expect(StyleSheet.flatten(lengthSeedGrid.props.style)).toMatchObject({
      flexDirection: "row",
      flexWrap: "wrap",
    });
    const columnCells = lengthSeedGrid.children.filter((c) => typeof c !== "string") as ReactTestInstance[];
    expect(columnCells).toHaveLength(2);
    for (const cell of columnCells) {
      expect(StyleSheet.flatten(cell.props.style)).toMatchObject({ width: "100%" });
    }

    await act(async () => { tree.unmount(); });
  });
});
