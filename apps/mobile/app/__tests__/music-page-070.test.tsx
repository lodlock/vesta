// Tests for Brief 070 Part B on branch music-page.
// 1. No silent failure in dispatchHostAction (shows tab notice, logs code + actionId only, no error text).
// 2. Missing model name updates when quality changes and after restore defaults.
// 3. Models tab states what is needed and disables other Download/Resume buttons during an active transfer.
// 4. formatMissingModelsStatus uses a string ID instead of hardcoded join(" and ").

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert } from "react-native";

const mockNavigate = jest.fn();
jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: mockNavigate }),
  useFocusEffect: () => {},
}));

const mockConfig: Record<string, string> = {};
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => {
    mockConfig[k] = v;
  }),
  getDatabase: jest.fn(async () => ({
    runAsync: async () => ({ changes: 0 }),
    getAllAsync: async () => [],
    getFirstAsync: async () => null,
    execAsync: async () => {},
  })),
}));

const emittedEvents: Record<string, unknown>[] = [];
jest.mock("../../lib/diagnostics/event-log", () => {
  const actual = jest.requireActual("../../lib/diagnostics/event-log");
  return {
    ...actual,
    emit: jest.fn((input: Record<string, unknown>) => {
      emittedEvents.push(input);
    }),
  };
});

import MusicScreen from "../music";
import {
  FakeMusicAudioPlayer,
  FakeMusicFilePicker,
  FakeMusicSharer,
} from "../../lib/music/audio-and-share";
import { FakeChatEngineSuspender } from "../../lib/music/chat-suspender";
import type { MusicModelState } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  formatMissingModelsStatus,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_MODELS, type MusicSongRecord } from "../../lib/music/types";
import { EN, t } from "../../lib/strings";

let tree: ReactTestRenderer | null = null;
let engine: FakeMusicEngine;
let player: FakeMusicAudioPlayer;
let sharer: FakeMusicSharer;
let songStore: InMemoryMusicSongStore;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function makeSong(id: string, title: string): MusicSongRecord {
  return {
    id,
    title,
    filePath: `fake://outputs/${id}.mp3`,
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
    faultCount: 0,
    styleBytes: 10,
    lyricsBytes: 20,
    abcBytes: 0,
  };
}

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockNavigate.mockClear();
  emittedEvents.length = 0;
  resetMusicDependenciesForTests();
  engine = new FakeMusicEngine({
    installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
    autoStepDelayMs: 1,
  });
  player = new FakeMusicAudioPlayer();
  sharer = new FakeMusicSharer();
  songStore = new InMemoryMusicSongStore();
  configureMusicDependencies({
    engine,
    suspender: new FakeChatEngineSuspender({ hadLoadedModel: true }),
    songStore,
    songTextStore: new InMemoryMusicSongTextStore(),
    player,
    sharer,
    filePicker: new FakeMusicFilePicker(),
  });
});

afterEach(() => {
  if (tree) {
    act(() => tree!.unmount());
    tree = null;
  }
  jest.restoreAllMocks();
});

async function mountEnabledPage() {
  await act(async () => {
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);
    tree = renderer.create(<MusicScreen />);
  });
  await flush();
}

describe("Brief 070 Part B", () => {
  it("B.1: catches thrown handler errors in dispatchHostAction, shows tab notice, logs code+actionId only, and releases guard", async () => {
    const SECRET_MARKER = "SECRET_SONG_TEXT_IN_ERROR_070";
    const downloadSpy = jest
      .spyOn(engine.models, "download")
      .mockRejectedValueOnce(new Error(`native failure with ${SECRET_MARKER}`))
      .mockResolvedValueOnce({ ok: true, modelId: "yue2-3b-q6_k" });

    const shareSpy = jest
      .spyOn(sharer, "share")
      .mockRejectedValueOnce(new Error(`share failure with ${SECRET_MARKER}`));

    await songStore.save(makeSong("s1", "Track One"));
    await mountEnabledPage();

    // Models tab: rejecting download handler
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.models" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-download-yue2-3b-q6_k" }).props.onPress();
    });
    await flush();

    expect(useMusicAddonStore.getState().modelsStatusText).toBe(t("music.error.actionRefused"));
    const dlLog = emittedEvents.find(
      (e) => e.event === "music.host_action_failed" && e.actionId === "music.models.download",
    );
    expect(dlLog).toEqual({
      category: "action",
      event: "music.host_action_failed",
      outcome: "failed",
      actionId: "music.models.download",
      fields: {
        code: "HANDLER_FAILED",
        actionId: "music.models.download",
      },
    });
    expect(JSON.stringify(emittedEvents)).not.toContain(SECRET_MARKER);
    expect(useMusicAddonStore.getState().modelsStatusText).not.toContain(SECRET_MARKER);

    // Guard was released so a second press works
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-download-yue2-3b-q6_k" }).props.onPress();
    });
    await flush();
    expect(downloadSpy).toHaveBeenCalledTimes(2);

    // Songs tab: rejecting share handler (via three-dot menu, Part G)
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-s1" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-share-s1" }).props.onPress();
    });
    await flush();

    expect(shareSpy).toHaveBeenCalledTimes(1);
    expect(useMusicAddonStore.getState().songsStatusText).toBe(t("music.error.actionRefused"));
    expect(JSON.stringify(emittedEvents)).not.toContain(SECRET_MARKER);
    expect(useMusicAddonStore.getState().songsStatusText).not.toContain(SECRET_MARKER);
  });

  it("B.2: updates missing model file name when quality changes and after restore defaults", async () => {
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => {
      const confirm = buttons?.find((b) => b.style === "destructive");
      confirm?.onPress?.();
    });

    // Only Q5 and VAE installed initially
    await mountEnabledPage();
    expect(useMusicAddonStore.getState().statusText).toBe(t("music.status.idle"));

    // Select Q6 -> must name Q6
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.model-yue2-3b-q6_k" }).props.onPress();
    });
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-3B-Q6_K.gguf");
    expect(useMusicAddonStore.getState().statusText).not.toContain("YuE2-3B-Q5_K_M.gguf");

    // Select Q8 -> must name Q8
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.model-yue2-3b-q8_0" }).props.onPress();
    });
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-3B-Q8_0.gguf");
    expect(useMusicAddonStore.getState().statusText).not.toContain("YuE2-3B-Q6_K.gguf");

    // Select Q5 -> back to Ready
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.model-yue2-3b-q5_k_m" }).props.onPress();
    });
    expect(useMusicAddonStore.getState().statusText).toBe(t("music.status.idle"));

    // Now with NO models installed: hydrate -> Q5+VAE, switch -> Q6+VAE, restoreDefaults -> Q5+VAE
    const emptyEngine = new FakeMusicEngine({ installedModels: [] });
    await act(async () => {
      configureMusicDependencies({
        engine: emptyEngine,
        suspender: new FakeChatEngineSuspender({ hadLoadedModel: true }),
        songStore,
        songTextStore: new InMemoryMusicSongTextStore(),
        player,
        sharer,
        filePicker: new FakeMusicFilePicker(),
      });
      await useMusicAddonStore.getState().hydrate();
    });
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-3B-Q5_K_M.gguf");
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-Vae-F32.gguf");

    await act(async () => {
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.model-yue2-3b-q6_k" }).props.onPress();
    });
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-3B-Q6_K.gguf");
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-Vae-F32.gguf");

    await act(async () => {
      tree!.root.findByProps({ testID: "pte-panel-toggle-music.compose.optionsPanel" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.compose.restoreBtn" }).props.onPress();
    });
    await flush();
    expect(alertSpy).toHaveBeenCalled();
    expect(useMusicAddonStore.getState().config.settings.model).toBe("yue2-3b-q5_k_m");
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-3B-Q5_K_M.gguf");
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-Vae-F32.gguf");
    expect(useMusicAddonStore.getState().statusText).not.toContain("YuE2-3B-Q6_K.gguf");
  });

  it("B.3: explains what is needed on Models tab and disables other Download/Resume buttons during an active transfer", async () => {
    const rows: MusicModelState[] = [
      {
        asset: MUSIC_MODELS.find((m) => m.id === "yue2-3b-q5_k_m")!,
        status: "not_installed",
        bytesDownloaded: 0,
        verified: false,
        resumable: false,
        filePath: null,
        error: null,
      },
      {
        asset: MUSIC_MODELS.find((m) => m.id === "yue2-3b-q6_k")!,
        status: "not_installed",
        bytesDownloaded: 0,
        verified: false,
        resumable: false,
        filePath: null,
        error: null,
      },
      {
        asset: MUSIC_MODELS.find((m) => m.id === "yue2-3b-q8_0")!,
        status: "paused",
        bytesDownloaded: 1024,
        verified: false,
        resumable: true,
        filePath: null,
        error: null,
      },
      {
        asset: MUSIC_MODELS.find((m) => m.id === "yue2-vae-f32")!,
        status: "downloading",
        bytesDownloaded: 512,
        verified: false,
        resumable: true,
        filePath: null,
        error: null,
      },
    ];
    await mountEnabledPage();
    act(() => {
      useMusicAddonStore.setState({
        models: { models: rows, freeBytes: 20_000_000_000, activeTransferId: "yue2-vae-f32" },
      });
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.models" }).props.onPress();
    });

    // Requirement note near the top of the Models tab
    expect(tree!.root.findByProps({ testID: "pte-text-music.models.neededNote" })).toBeTruthy();

    // Active row still has cancel enabled; other Download/Resume buttons are disabled with reason
    expect(tree!.root.findByProps({ testID: "music-model-cancel-yue2-vae-f32" }).props.disabled).toBeFalsy();
    expect(tree!.root.findByProps({ testID: "music-model-download-yue2-3b-q6_k" }).props.disabled).toBe(true);
    expect(tree!.root.findByProps({ testID: "music-model-resume-yue2-3b-q8_0" }).props.disabled).toBe(true);
    expect(JSON.stringify(tree!.toJSON())).toContain("Wait for YuE2-Vae-F32.gguf to finish.");
  });

  it("B.4: formats missing pair using a string id instead of hardcoded join", () => {
    expect(Object.prototype.hasOwnProperty.call(EN, "music.status.modelsMissingAnd")).toBe(true);
    const emptyRows: MusicModelState[] = MUSIC_MODELS.map((asset) => ({
      asset,
      status: "not_installed",
      bytesDownloaded: 0,
      verified: false,
      resumable: false,
      filePath: null,
      error: null,
    }));
    const expectedFiles = t("music.status.modelsMissingAnd", {
      first: "YuE2-3B-Q5_K_M.gguf",
      second: "YuE2-Vae-F32.gguf",
    });
    expect(formatMissingModelsStatus(emptyRows, "yue2-3b-q5_k_m")).toBe(
      t("music.status.modelsMissingFiles", { files: expectedFiles }),
    );
  });
});
