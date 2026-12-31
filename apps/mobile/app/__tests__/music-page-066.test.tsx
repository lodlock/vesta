// Real-PTE page tests for Brief 066:
// D.1 Press every button on all three tabs in every state it appears in.
// D.2 Type into / change every field and assert text arrives, secureTextEntry is off, and long fields are multiline.
// D.4 Fail when a component dispatches an action with a sourceNodeId not declared in MUSIC_UI_TEMPLATE.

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

const dispatchedCalls: {
  actionId: string;
  sourceNodeId: string;
  diagnosticCodes: string[];
}[] = [];
jest.mock("@postcog/core", () => {
  const actual = jest.requireActual("@postcog/core");
  return {
    ...actual,
    dispatchDeclarativeAction: async (opts: {
      binding: { actionId: string };
      sourceNodeId: string;
      [k: string]: unknown;
    }) => {
      const outcome = await actual.dispatchDeclarativeAction(opts);
      dispatchedCalls.push({
        actionId: opts.binding.actionId,
        sourceNodeId: opts.sourceNodeId,
        diagnosticCodes: (outcome.diagnostics ?? []).map((d: { code: string }) => d.code),
      });
      return outcome;
    },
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
  getMusicDiagnosticFacts,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { t } from "../../lib/strings";
import { HostedPage } from "../../components/music/HostedPage";
import { MUSIC_UI_TEMPLATE } from "../../lib/music/template";
import { MUSIC_MODELS, type MusicSongRecord } from "../../lib/music/types";

function collectDeclaredNodeIds(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectDeclaredNodeIds(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.id === "string") out.add(obj.id);
  for (const val of Object.values(obj)) {
    collectDeclaredNodeIds(val, out);
  }
}

const DECLARED_NODE_IDS = new Set<string>();
collectDeclaredNodeIds(MUSIC_UI_TEMPLATE, DECLARED_NODE_IDS);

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

let tree: ReactTestRenderer | null = null;
let engine: FakeMusicEngine;
let player: FakeMusicAudioPlayer;
let sharer: FakeMusicSharer;
let filePicker: FakeMusicFilePicker;
let songStore: InMemoryMusicSongStore;
let songTextStore: InMemoryMusicSongTextStore;

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockNavigate.mockClear();
  emittedEvents.length = 0;
  dispatchedCalls.length = 0;
  resetMusicDependenciesForTests();
  engine = new FakeMusicEngine({
    installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
    autoStepDelayMs: 1,
  });
  player = new FakeMusicAudioPlayer();
  sharer = new FakeMusicSharer();
  filePicker = new FakeMusicFilePicker();
  filePicker.nextFile = {
    uri: "content://models/YuE2-3B-Q5_K_M.gguf",
    name: "YuE2-3B-Q5_K_M.gguf",
    sizeBytes: MUSIC_MODELS[0].sizeBytes,
  };
  songStore = new InMemoryMusicSongStore();
  songTextStore = new InMemoryMusicSongTextStore();
  configureMusicDependencies({
    engine,
    suspender: new FakeChatEngineSuspender({ hadLoadedModel: true }),
    songStore,
    songTextStore,
    player,
    sharer,
    filePicker,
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

describe("Brief 066: real-PTE music page tests", () => {
  it("D.1: presses every button on Compose, Models, and Songs in every state", async () => {
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => {
      const confirm = buttons?.find((b) => b.style === "destructive");
      confirm?.onPress?.();
    });

    const downloadSpy = jest.spyOn(engine.models, "download").mockResolvedValue({ ok: true, modelId: "yue2-3b-q6_k" });
    const resumeSpy = jest.spyOn(engine.models, "resume").mockResolvedValue({ ok: true, modelId: "yue2-3b-q8_0" });
    const cancelTransferSpy = jest.spyOn(engine.models, "cancelTransfer").mockResolvedValue();
    const verifySpy = jest.spyOn(engine.models, "verify").mockResolvedValue({ ok: true, modelId: "yue2-3b-q5_k_m" });
    const deleteModelSpy = jest.spyOn(engine.models, "delete").mockResolvedValue({ ok: true, modelId: "yue2-3b-q5_k_m" });
    const importSpy = jest.spyOn(engine.models, "importFile").mockResolvedValue({ ok: true, modelId: "yue2-3b-q5_k_m" });
    const playSpy = jest.spyOn(player, "play");
    const pauseSpy = jest.spyOn(player, "pause");
    const seekSpy = jest.spyOn(player, "seek");
    const stopSpy = jest.spyOn(player, "stop");
    const shareSpy = jest.spyOn(sharer, "share");
    const saveSpy = jest.spyOn(sharer, "save");
    const deleteSongSpy = jest.spyOn(songStore, "remove");
    const clearTextsSpy = jest.spyOn(songTextStore, "clearAll");
    const generateSpy = jest.spyOn(useMusicAddonStore.getState(), "generate");
    const cancelSpy = jest.spyOn(useMusicAddonStore.getState(), "cancel");
    const restoreSpy = jest.spyOn(useMusicAddonStore.getState(), "restoreDefaults");

    const song1 = makeSong("s1", "First Song");
    const song2 = makeSong("s2", "Second Song");
    await songStore.save(song1);
    await songStore.save(song2);
    await songTextStore.save("s2", { style: "Jazz", lyrics: "Late night brass", abc: "" });

    await mountEnabledPage();

    // --- Tab 1: Compose ---
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.compose.generateBtn" }).props.onPress();
    });
    await flush();
    expect(generateSpy).toHaveBeenCalledTimes(1);

    // Cancel button (enabled while running)
    act(() => {
      useMusicAddonStore.setState({ isRunning: true });
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.compose.cancelBtn" }).props.onPress();
    });
    await flush();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    act(() => {
      useMusicAddonStore.setState({ isRunning: false });
    });

    // Expand Options panel -> Delete saved song texts + Restore defaults
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-panel-toggle-music.compose.optionsPanel" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.compose.deleteTextsBtn" }).props.onPress();
    });
    await flush();
    expect(alertSpy).toHaveBeenCalled();
    expect(clearTextsSpy).toHaveBeenCalledTimes(1);

    const alertsBeforeRestore = alertSpy.mock.calls.length;
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.compose.restoreBtn" }).props.onPress();
    });
    await flush();
    expect(alertSpy.mock.calls.length).toBeGreaterThan(alertsBeforeRestore);
    expect(restoreSpy).toHaveBeenCalledTimes(1);

    // --- Tab 2: Models (all states visible at once across the 4 rows) ---
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.models" }).props.onPress();
    });
    let modelRows: MusicModelState[] = [
      {
        asset: MUSIC_MODELS.find((m) => m.id === "yue2-3b-q5_k_m")!,
        status: "installed",
        bytesDownloaded: MUSIC_MODELS[0].sizeBytes,
        verified: true,
        resumable: false,
        filePath: "fake://models/YuE2-3B-Q5_K_M.gguf",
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
    jest.spyOn(engine.models, "list").mockImplementation(async () => modelRows);
    act(() => {
      useMusicAddonStore.setState({
        models: { models: modelRows, freeBytes: 20_000_000_000, activeTransferId: "yue2-vae-f32" },
      });
    });

    // Import button (PTE native button)
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.models.importBtn" }).props.onPress();
    });
    await flush();
    expect(importSpy).toHaveBeenCalledTimes(1);

    // Cancel on downloading first (other Download/Resume buttons are disabled while one runs)
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-cancel-yue2-vae-f32" }).props.onPress();
    });
    await flush();
    expect(cancelTransferSpy).toHaveBeenCalledTimes(1);

    modelRows = modelRows.map((r) =>
      r.asset.id === "yue2-vae-f32"
        ? { ...r, status: "paused", resumable: true }
        : r,
    );
    act(() => {
      useMusicAddonStore.setState({
        models: { models: modelRows, freeBytes: 20_000_000_000, activeTransferId: null },
      });
    });

    // Download on not_installed
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-download-yue2-3b-q6_k" }).props.onPress();
    });
    await flush();
    expect(downloadSpy).toHaveBeenCalledWith("yue2-3b-q6_k");

    // Resume on paused + resumable
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-resume-yue2-3b-q8_0" }).props.onPress();
    });
    await flush();
    expect(resumeSpy).toHaveBeenCalledWith("yue2-3b-q8_0");

    // Verify & Delete (with Alert confirm) on installed
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-verify-yue2-3b-q5_k_m" }).props.onPress();
    });
    await flush();
    expect(verifySpy).toHaveBeenCalledWith("yue2-3b-q5_k_m");

    const alertsBeforeModelDelete = alertSpy.mock.calls.length;
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-delete-yue2-3b-q5_k_m" }).props.onPress();
    });
    await flush();
    expect(alertSpy.mock.calls.length).toBeGreaterThan(alertsBeforeModelDelete);
    expect(deleteModelSpy).toHaveBeenCalledWith("yue2-3b-q5_k_m");

    // Download button on failed state too
    modelRows = modelRows.map((r) =>
      r.asset.id === "yue2-3b-q6_k"
        ? { ...r, status: "failed", error: { code: "engine_failed" } }
        : r,
    );
    act(() => {
      useMusicAddonStore.setState({
        models: {
          models: modelRows,
          freeBytes: 20_000_000_000,
          activeTransferId: null,
        },
      });
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-download-yue2-3b-q6_k" }).props.onPress();
    });
    await flush();
    expect(downloadSpy).toHaveBeenCalledTimes(2);

    // --- Tab 3: Songs + Player ---
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await flush();

    // Play song 2 (verify exact row)
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-play-s2" }).props.onPress();
    });
    await flush();
    expect(playSpy).toHaveBeenCalledWith(expect.objectContaining({ id: "s2" }));

    // Player toggle while playing -> Pause
    await act(async () => {
      tree!.root.findByProps({ testID: "music-player-toggle" }).props.onPress();
    });
    await flush();
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    // Player toggle while paused -> Play exact song again
    await act(async () => {
      tree!.root.findByProps({ testID: "music-player-toggle" }).props.onPress();
    });
    await flush();
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(playSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "s2" }));

    // Player seek forward & back & stop
    await act(async () => {
      tree!.root.findByProps({ testID: "music-player-seek-forward" }).props.onPress();
    });
    await flush();
    expect(seekSpy).toHaveBeenCalledWith(10);

    await act(async () => {
      tree!.root.findByProps({ testID: "music-player-seek-back" }).props.onPress();
    });
    await flush();
    expect(seekSpy).toHaveBeenCalledWith(0);

    await act(async () => {
      tree!.root.findByProps({ testID: "music-player-stop" }).props.onPress();
    });
    await flush();
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // Share & Save exact song (via three-dot song menu, Part G)
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-s2" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-share-s2" }).props.onPress();
    });
    await flush();
    expect(shareSpy).toHaveBeenCalledWith(expect.objectContaining({ id: "s2" }));

    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-s2" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-save-s2" }).props.onPress();
    });
    await flush();
    expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({ id: "s2" }));

    // Rename exact song via menu + modal
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-s1" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-rename-s1" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-rename-input" }).props.onChangeText("Renamed One");
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-rename-save" }).props.onPress();
    });
    await flush();
    expect(useMusicAddonStore.getState().songs.find((s) => s.id === "s1")?.title).toBe("Renamed One");

    // Delete exact song via menu (with Alert confirmation)
    const alertsBeforeSongDelete = alertSpy.mock.calls.length;
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-s1" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-delete-s1" }).props.onPress();
    });
    await flush();
    expect(alertSpy.mock.calls.length).toBeGreaterThan(alertsBeforeSongDelete);
    expect(deleteSongSpy).toHaveBeenCalledWith("s1");

    // Restore texts for s2 after deleteTextsBtn intentionally cleared them above.
    await songTextStore.save("s2", { style: "Jazz", lyrics: "Late night brass", abc: "" });

    // Open again via menu switches back to Compose tab and loads texts (after confirm)
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-s2" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-open-again-s2" }).props.onPress();
    });
    await flush();
    expect(useMusicAddonStore.getState().draft.style).toBe("Jazz");
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("Late night brass");
    expect(tree!.root.findAllByProps({ testID: "pte-button-music.compose.generateBtn" }).length).toBeGreaterThan(0);
  });

  it("D.1b: guards against double presses on host component buttons", async () => {
    let resolveConfirm: (() => void) | null = null;
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => {
      resolveConfirm = () => {
        const confirm = buttons?.find((b) => b.style === "destructive");
        confirm?.onPress?.();
      };
    });
    const deleteSongSpy = jest.spyOn(songStore, "remove");
    await songStore.save(makeSong("dup1", "Double Tap Song"));
    await mountEnabledPage();

    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-dup1" }).props.onPress();
    });
    const deleteBtn = tree!.root.findByProps({ testID: "music-song-delete-dup1" });
    await act(async () => {
      deleteBtn.props.onPress();
      deleteBtn.props.onPress();
    });
    expect(alertSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveConfirm?.();
    });
    await flush();
    expect(deleteSongSpy).toHaveBeenCalledTimes(1);
    expect(deleteSongSpy).toHaveBeenCalledWith("dup1");
  });

  it("D.2: types into every field, long fields are multiline and not secureTextEntry", async () => {
    await mountEnabledPage();

    const styleInput = tree!.root.findByProps({ testID: "pte-input-music.field.style" });
    const lyricsInput = tree!.root.findByProps({ testID: "pte-input-music.field.lyrics" });
    const abcInput = tree!.root.findByProps({ testID: "pte-input-music.field.abc" });

    // Security/keyboard props check
    expect(styleInput.props.secureTextEntry).toBeFalsy();
    expect(styleInput.props.multiline).toBe(true);
    expect(lyricsInput.props.secureTextEntry).toBeFalsy();
    expect(lyricsInput.props.multiline).toBe(true);
    expect(abcInput.props.secureTextEntry).toBeFalsy();
    expect(abcInput.props.multiline).toBe(true);

    await act(async () => {
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.model-yue2-3b-q6_k" }).props.onPress();
      styleInput.props.onChangeText("Warm acoustic folk");
      lyricsInput.props.onChangeText("[Verse]\nSoft breeze tonight");
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.score-melody" }).props.onPress();
      abcInput.props.onChangeText("X:1\nK:C\nCDEF|");
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.lengthMode-fixed" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-input-music.field.seconds" }).props.onChangeText("90");
      tree!.root.findByProps({ testID: "pte-input-music.field.seed" }).props.onChangeText("1234");
    });

    // Expand Options panel and change every field inside it
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-panel-toggle-music.compose.optionsPanel" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-input-music.field.steps" }).props.onChangeText("48");
      tree!.root.findByProps({ testID: "pte-input-music.field.guidance" }).props.onChangeText("2.5");
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.format-flac16" }).props.onPress();
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.device-cpu" }).props.onPress();
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.power-balanced" }).props.onPress();
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.npuSessions-1" }).props.onPress();
      tree!.root.findByProps({ testID: "pte-input-music.field.cpuThreads" }).props.onChangeText("6");
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.heat-cool" }).props.onPress();
      tree!.root.findByProps({ testID: "pte-switch-music.field.endWithScore" }).props.onValueChange(true);
      tree!.root.findByProps({ testID: "pte-select-opt-music.field.faults-auto" }).props.onPress();
      tree!.root.findByProps({ testID: "pte-switch-music.field.keepSongTexts" }).props.onValueChange(false);
    });

    const state = useMusicAddonStore.getState();
    expect(state.draft.style).toBe("Warm acoustic folk");
    expect(state.draft.lyrics).toBe("[Verse]\nSoft breeze tonight");
    expect(state.draft.abc).toBe("X:1\nK:C\nCDEF|");
    expect(state.config.settings).toMatchObject({
      model: "yue2-3b-q6_k",
      score: "melody",
      seconds: 90,
      seed: 1234,
      steps: 48,
      guidance: 2.5,
      format: "flac16",
      device: "cpu",
      power: "balanced",
      npuSessions: "1",
      cpuThreads: 6,
      heat: "cool",
      endWithScore: true,
      faults: "auto",
      keepSongTexts: false,
    });
  });

  it("D.4: never dispatches a PTE action with a sourceNodeId missing from MUSIC_UI_TEMPLATE", async () => {
    const song = makeSong("s1", "Track One");
    await songStore.save(song);
    await mountEnabledPage();

    // Press Models button
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.models" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-download-yue2-3b-q6_k" }).props.onPress();
    });
    await flush();

    // Press Songs button
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-play-s1" }).props.onPress();
    });
    await flush();

    const undeclared = dispatchedCalls.filter((d) => !DECLARED_NODE_IDS.has(d.sourceNodeId));
    expect(undeclared).toEqual([]);
  });

  it("D.3: completes full flow from disabled -> download both models -> compose -> play/pause/save/share/open again/delete", async () => {
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => {
      const confirm = buttons?.find((b) => b.style === "destructive");
      confirm?.onPress?.();
    });

    // Start with NO installed models and music switched OFF.
    const freshEngine = new FakeMusicEngine({
      installedModels: [],
      autoStepDelayMs: 1,
    });
    const freshPlayer = new FakeMusicAudioPlayer();
    const freshSharer = new FakeMusicSharer();
    freshSharer.nextResult = { ok: true };
    freshSharer.nextSaveResult = { ok: true };
    const freshSongs = new InMemoryMusicSongStore();
    const freshTexts = new InMemoryMusicSongTextStore();
    configureMusicDependencies({
      engine: freshEngine,
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: true }),
      songStore: freshSongs,
      songTextStore: freshTexts,
      player: freshPlayer,
      sharer: freshSharer,
      filePicker,
    });

    await act(async () => {
      await useMusicAddonStore.getState().hydrate();
      tree = renderer.create(<MusicScreen />);
    });
    expect(tree!.root.findAllByProps({ testID: "music-disabled" }).length).toBeGreaterThan(0);

    // Enable Music
    await act(async () => {
      await useMusicAddonStore.getState().setEnabled(true);
    });
    await flush();

    // Missing models message names both required files and shows Open Models button
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-3B-Q5_K_M.gguf");
    expect(useMusicAddonStore.getState().statusText).toContain("YuE2-Vae-F32.gguf");
    const openModelsBtn = tree!.root.findByProps({ testID: "pte-button-music.compose.openModelsBtn" });
    await act(async () => {
      openModelsBtn.props.onPress();
    });
    await flush();
    expect(tree!.root.findAllByProps({ testID: "music-models-list" }).length).toBeGreaterThan(0);

    // Download both needed files via real model card buttons
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-download-yue2-3b-q5_k_m" }).props.onPress();
    });
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      const row = useMusicAddonStore.getState().models.models.find((m) => m.asset.id === "yue2-3b-q5_k_m");
      if (row?.status === "installed" && row.verified) break;
    }
    await act(async () => {
      tree!.root.findByProps({ testID: "music-model-download-yue2-vae-f32" }).props.onPress();
    });
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      const row = useMusicAddonStore.getState().models.models.find((m) => m.asset.id === "yue2-vae-f32");
      if (row?.status === "installed" && row.verified) break;
    }

    // Back to Compose: Open Models button hidden and status ready
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.compose" }).props.onPress();
    });
    await flush();
    expect(tree!.root.findAllByProps({ testID: "pte-button-music.compose.openModelsBtn" })).toHaveLength(0);
    expect(useMusicAddonStore.getState().statusText).toBe(t("music.status.idle"));

    // Write style and lyrics, then generate
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-input-music.field.style" }).props.onChangeText("Warm lo-fi synth");
      tree!.root.findByProps({ testID: "pte-input-music.field.lyrics" }).props.onChangeText("[Verse]\nNight drive home");
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.compose.generateBtn" }).props.onPress();
    });
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      if (!useMusicAddonStore.getState().isRunning && useMusicAddonStore.getState().songs.length > 0) break;
    }
    expect(useMusicAddonStore.getState().songs).toHaveLength(1);
    const songId = useMusicAddonStore.getState().songs[0].id;

    // Switch to Songs: play, pause, save, share, open again, delete
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await flush();
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-play-" + songId }).props.onPress();
    });
    await flush();
    expect(useMusicAddonStore.getState().playback).toMatchObject({ songId, playing: true });

    await act(async () => {
      tree!.root.findByProps({ testID: "music-player-toggle" }).props.onPress();
    });
    await flush();
    expect(useMusicAddonStore.getState().playback).toMatchObject({ songId, playing: false });

    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-" + songId }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-save-" + songId }).props.onPress();
    });
    await flush();
    expect(freshSharer.savedSongIds).toEqual([songId]);

    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-" + songId }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-share-" + songId }).props.onPress();
    });
    await flush();
    expect(freshSharer.sharedSongIds).toEqual([songId]);

    // Open again via menu switches back to Compose with texts restored
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-" + songId }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-open-again-" + songId }).props.onPress();
    });
    await flush();
    expect(tree!.root.findAllByProps({ testID: "pte-button-music.compose.generateBtn" }).length).toBeGreaterThan(0);
    expect(useMusicAddonStore.getState().draft.style).toBe("Warm lo-fi synth");
    expect(useMusicAddonStore.getState().draft.lyrics).toBe("[Verse]\nNight drive home");

    // Back to Songs and delete via menu with Alert confirmation
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-menu-" + songId }).props.onPress();
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-song-delete-" + songId }).props.onPress();
    });
    await flush();
    expect(alertSpy).toHaveBeenCalled();
    expect(useMusicAddonStore.getState().songs).toHaveLength(0);
  });

  it("B privacy & C onProblem: marker texts never leak into logs, errors, or diagnostics; PTE refusals show plain notice and log code/actionId/sourceId", async () => {
    const STYLE_MARKER = "MARKER_STYLE_066_PRIVATE";
    const LYRICS_MARKER = "MARKER_LYRICS_066_PRIVATE";
    const ABC_MARKER = "MARKER_ABC_066_PRIVATE";

    const failingEngine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      failRunWith: {
        code: "engine_failed",
        detail: `crash with ${STYLE_MARKER} ${LYRICS_MARKER} ${ABC_MARKER}`,
      },
      autoStepDelayMs: 1,
    });
    configureMusicDependencies({
      engine: failingEngine,
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: true }),
      songStore,
      songTextStore,
      player,
      sharer,
      filePicker,
    });

    await mountEnabledPage();
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-input-music.field.style" }).props.onChangeText(STYLE_MARKER);
      tree!.root.findByProps({ testID: "pte-input-music.field.lyrics" }).props.onChangeText(LYRICS_MARKER);
      tree!.root.findByProps({ testID: "pte-input-music.field.abc" }).props.onChangeText(ABC_MARKER);
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "pte-button-music.compose.generateBtn" }).props.onPress();
    });
    for (let i = 0; i < 30; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      if (!useMusicAddonStore.getState().isRunning) break;
    }

    // Trigger onProblem directly via HostedPage prop to simulate a PTE refusal
    const hosted = tree!.root.findByType(HostedPage);
    act(() => {
      hosted.props.onProblem(
        [
          {
            code: "ACTION_SOURCE_NOT_FOUND",
            severity: "error",
            path: "$.node(music.fake.btn)",
            message: `should never log ${STYLE_MARKER} ${LYRICS_MARKER} ${ABC_MARKER}`,
          },
        ],
        { actionId: "music.fake.action", sourceNodeId: "music.fake.btn" },
      );
    });

    // C: user sees plain localized message and event log records ONLY code, actionId, sourceId
    expect(useMusicAddonStore.getState().statusText).toBe(t("music.error.actionRefused"));
    const refusal = emittedEvents.find((e) => e.event === "music.pte_refused");
    expect(refusal).toEqual({
      category: "action",
      event: "music.pte_refused",
      outcome: "refused",
      actionId: "music.fake.action",
      fields: {
        code: "ACTION_SOURCE_NOT_FOUND",
        actionId: "music.fake.action",
        sourceId: "music.fake.btn",
      },
    });

    // B: zero marker text anywhere in logs, errors, status text, or bug-report facts
    const combined = JSON.stringify({
      emittedEvents,
      statusText: useMusicAddonStore.getState().statusText,
      modelsStatusText: useMusicAddonStore.getState().modelsStatusText,
      songsStatusText: useMusicAddonStore.getState().songsStatusText,
      facts: getMusicDiagnosticFacts(),
    });
    expect(combined).not.toContain(STYLE_MARKER);
    expect(combined).not.toContain(LYRICS_MARKER);
    expect(combined).not.toContain(ABC_MARKER);
  });

  it("E: shows Delete for paused resumable model and Verify+Delete for unverified file with filePath", async () => {
    const rows: MusicModelState[] = [
      {
        asset: MUSIC_MODELS.find((m) => m.id === "yue2-3b-q5_k_m")!,
        status: "paused",
        bytesDownloaded: 1024,
        verified: false,
        resumable: true,
        filePath: null,
        error: null,
      },
      {
        asset: MUSIC_MODELS.find((m) => m.id === "yue2-3b-q6_k")!,
        status: "paused",
        bytesDownloaded: MUSIC_MODELS[1].sizeBytes,
        verified: false,
        resumable: false,
        filePath: "fake://models/YuE2-3B-Q6_K.gguf",
        error: null,
      },
    ];
    await mountEnabledPage();
    act(() => {
      useMusicAddonStore.setState({
        models: { models: rows, freeBytes: 20_000_000_000, activeTransferId: null },
      });
    });
    await act(async () => {
      tree!.root.findByProps({ testID: "music-tab-music.models" }).props.onPress();
    });
    expect(tree!.root.findByProps({ testID: "music-model-resume-yue2-3b-q5_k_m" })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: "music-model-delete-yue2-3b-q5_k_m" })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: "music-model-verify-yue2-3b-q6_k" })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: "music-model-delete-yue2-3b-q6_k" })).toBeTruthy();
  });
});
