// Brief 079 Part C tests: Fix / New ending (via Part G song menu, keeps old song, shows faults
// and clear disabled reasons), Pause / Continue (frees memory so chat returns, keeps checkpoints,
// lists unfinished songs with Continue and Delete, survives restart), and bridge forwarding.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Alert } from "react-native";

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: () => {},
}));

jest.mock("../../lib/storage/database", () => {
  const kv = new Map<string, string>();
  return {
    getConfig: jest.fn(async (key: string) => kv.get(key) ?? null),
    setConfig: jest.fn(async (key: string, value: string) => {
      kv.set(key, value);
    }),
    __resetKv: () => kv.clear(),
  };
});

jest.mock("../../lib/diagnostics/event-log", () => {
  const actual = jest.requireActual("../../lib/diagnostics/event-log");
  return { ...actual, emit: jest.fn() };
});

import MusicScreen from "../music";
import { FakeChatEngineSuspender } from "../../lib/music/chat-suspender";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { NativeMusicEngine } from "../../lib/music/native-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import type { MusicSongRecord } from "../../lib/music/types";
import type { LodnarbMusicNative } from "../../lib/native/music";

const dbMock = jest.requireMock("../../lib/storage/database") as { __resetKv: () => void };

const SAMPLE_SONG: MusicSongRecord = {
  id: "song-c1",
  title: "Original Song",
  filePath: "/data/user/0/com.postcog.lodnarb/no_backup/music/outputs/20261230-150000/song.mp3",
  format: "mp3",
  durationSeconds: 60,
  sizeBytes: 600_000,
  createdAt: Date.UTC(2026, 11, 30, 15, 0, 0),
  updatedAt: Date.UTC(2026, 11, 30, 15, 0, 0),
  deviceUsed: "npu",
  modelId: "yue2-3b-q5_k_m",
  seed: 4242,
  steps: 32,
  score: "full",
  guidance: null,
  faultCount: 1,
  styleBytes: 12,
  lyricsBytes: 20,
  abcBytes: 80,
};

describe("Brief 079 Part C: Fix / new ending and Pause / Continue", () => {
  let engine: FakeMusicEngine;
  let suspender: FakeChatEngineSuspender;
  let songStore: InMemoryMusicSongStore;
  let textStore: InMemoryMusicSongTextStore;

  beforeEach(async () => {
    dbMock.__resetKv();
    resetMusicDependenciesForTests();
    engine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      manualCompletion: true,
    });
    suspender = new FakeChatEngineSuspender({ hadLoadedModel: true });
    songStore = new InMemoryMusicSongStore();
    textStore = new InMemoryMusicSongTextStore();
    await songStore.save(SAMPLE_SONG);
    configureMusicDependencies({
      engine,
      suspender,
      songStore,
      songTextStore: textStore,
    });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);
  });

  afterEach(() => {
    engine.dispose();
    jest.restoreAllMocks();
  });

  it("C1: Fix and New ending sit in the three-dot menu, show clear disabled reasons, and keep the old song when creating a new version", async () => {
    const store = useMusicAddonStore.getState() as unknown as {
      fixSong: (song: MusicSongRecord, newEnding: boolean) => Promise<{ kind: string }>;
      loadFixInfo: (song: MusicSongRecord) => Promise<{
        canFix: boolean;
        fixReason: string | null;
        canNewEnding: boolean;
        newEndingReason: string | null;
        faults: Array<{ kind: string; seconds: number; description: string }>;
      }>;
    };

    // Without tokens/score: clear disabled reasons
    (engine as unknown as { setFixAvailability: (id: string, v: unknown) => void }).setFixAvailability?.(
      "20261230-150000",
      {
        canFix: false,
        fixReason: "This song's music tokens were not kept or were deleted.",
        canNewEnding: false,
        newEndingReason: "This song's score has no instrumental outro to play again.",
        faults: [{ kind: "outro", seconds: 42, description: "Started singing in the outro at 0:42" }],
      },
    );

    const disabledInfo = await store.loadFixInfo(SAMPLE_SONG);
    expect(disabledInfo.canFix).toBe(false);
    expect(disabledInfo.fixReason?.toLowerCase()).toContain("tokens");
    expect(disabledInfo.canNewEnding).toBe(false);
    expect(disabledInfo.newEndingReason?.toLowerCase()).toContain("outro");
    expect(disabledInfo.faults.length).toBe(1);

    // Open menu on song card -> Fix & New ending exist with disabled reasons
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    await act(async () => {
      tree.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
    });
    await act(async () => {
      tree.root.findByProps({ testID: `music-song-menu-${SAMPLE_SONG.id}` }).props.onPress();
      await new Promise((r) => setTimeout(r, 0));
    });
    const fixItem = tree.root.findByProps({ testID: `music-song-fix-${SAMPLE_SONG.id}` });
    const endItem = tree.root.findByProps({ testID: `music-song-new-ending-${SAMPLE_SONG.id}` });
    expect(fixItem.props.disabled).toBe(true);
    expect(fixItem.props.accessibilityLabel.toLowerCase()).toContain("tokens");
    expect(endItem.props.disabled).toBe(true);
    expect(endItem.props.accessibilityLabel.toLowerCase()).toContain("outro");
    await act(async () => {
      tree.unmount();
    });

    // When fixable: makes a NEW song and keeps the old one intact
    (engine as unknown as { setFixAvailability: (id: string, v: unknown) => void }).setFixAvailability?.(
      "20261230-150000",
      {
        canFix: true,
        fixReason: null,
        canNewEnding: true,
        newEndingReason: null,
        faults: [{ kind: "outro", seconds: 42, description: "Started singing in the outro at 0:42" }],
      },
    );
    const fixPromise = store.fixSong(SAMPLE_SONG, false);
    await new Promise((r) => setTimeout(r, 20));
    engine.completeActiveJob();
    const outcome = await fixPromise;
    expect(outcome.kind).toBe("completed");
    const songsAfter = await songStore.list();
    expect(songsAfter.length).toBe(2);
    expect(songsAfter.some((s) => s.id === SAMPLE_SONG.id)).toBe(true);
  });

  it("C2: Pause frees memory so chat comes back, keeps unfinished song, Continue suspends chat again, and Delete removes it", async () => {
    const cleanupSpy = jest.fn(async () => true);
    (engine as unknown as { cleanupCancelledJob: typeof cleanupSpy }).cleanupCancelledJob = cleanupSpy;
    const suspendSpy = jest.spyOn(suspender, "suspend");
    const restoreSpy = jest.spyOn(suspender, "restore");
    useMusicAddonStore.getState().updateField("style", "Lo-fi piano");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nkeep going");

    const runPromise = useMusicAddonStore.getState().generate();
    await new Promise((r) => setTimeout(r, 20));
    expect(suspendSpy).toHaveBeenCalledTimes(1);
    expect(restoreSpy).toHaveBeenCalledTimes(0);

    // Pause active generation
    const store = useMusicAddonStore.getState() as unknown as {
      pause: () => Promise<void>;
      resumeUnfinished: (id: string) => Promise<{ kind: string }>;
      deleteUnfinished: (id: string) => Promise<void>;
      unfinishedSongs: Array<{ id: string; musicSeconds: number; soundSteps: number; steps: number; musicDone: boolean; hasCheckpoint: boolean }>;
    };
    await store.pause();
    const pausedOutcome = await runPromise;
    expect(pausedOutcome.kind).toBe("paused");
    // Chat was restored immediately on pause!
    expect(restoreSpy).toHaveBeenCalledTimes(1);
    // Checkpoints were NOT cleaned up on pause!
    expect(cleanupSpy).not.toHaveBeenCalled();

    // Unfinished song appears in the list
    expect(useMusicAddonStore.getState().unfinishedSongs.length).toBe(1);
    const unfinishedId = useMusicAddonStore.getState().unfinishedSongs[0].id;

    // Continue suspends chat again and restores chat when done
    const resumePromise = store.resumeUnfinished(unfinishedId);
    await new Promise((r) => setTimeout(r, 20));
    expect(suspendSpy).toHaveBeenCalledTimes(2);
    engine.completeActiveJob();
    const resumedOutcome = await resumePromise;
    expect(resumedOutcome.kind).toBe("completed");
    expect(restoreSpy).toHaveBeenCalledTimes(2);
    expect(useMusicAddonStore.getState().unfinishedSongs.length).toBe(0);

    // Delete unfinished song removes it cleanly
    (engine as unknown as { addUnfinishedForTest: (id: string) => void }).addUnfinishedForTest?.("20261230-160000");
    await useMusicAddonStore.getState().hydrate();
    expect(useMusicAddonStore.getState().unfinishedSongs.some((u) => u.id === "20261230-160000")).toBe(true);
    await store.deleteUnfinished("20261230-160000");
    expect(useMusicAddonStore.getState().unfinishedSongs.some((u) => u.id === "20261230-160000")).toBe(false);
    expect(typeof Alert.alert).toBe("function");
  });

  it("C-bridge: NativeMusicEngine forwards checkFix, startFix, pause, listUnfinished, resume, and deleteUnfinished", async () => {
    const checkFix = jest.fn(async () => ({ canFix: true, fixReason: null, canNewEnding: false, newEndingReason: "no outro", faults: [] }));
    const startFix = jest.fn(async () => ({ ok: true, jobId: "fix-1" }));
    const pause = jest.fn(async () => {});
    const listUnfinished = jest.fn(async () => []);
    const resume = jest.fn(async () => ({ ok: true, jobId: "res-1" }));
    const deleteUnfinished = jest.fn(async () => true);

    const nativeFake = {
      setAdmitReason: jest.fn(),
      start: jest.fn(),
      state: jest.fn(),
      cancel: jest.fn(),
      result: jest.fn(),
      modelsList: jest.fn(async () => []),
      modelsFreeBytes: jest.fn(async () => null),
      modelDownload: jest.fn(),
      modelImport: jest.fn(),
      modelVerify: jest.fn(),
      modelCancelTransfer: jest.fn(),
      modelDelete: jest.fn(),
      checkFix,
      startFix,
      pause,
      listUnfinished,
      resume,
      deleteUnfinished,
    } as unknown as LodnarbMusicNative;

    const nativeEngine = new NativeMusicEngine(nativeFake);
    await nativeEngine.checkFix("20261230-150000");
    await nativeEngine.startFix("20261230-150000", true, "fix-1", "ease", "auto", "sustained_high_performance", "npu", 8);
    await nativeEngine.pause("job-1");
    await nativeEngine.listUnfinished();
    await nativeEngine.resume("20261230-150000", "res-1", "cool");
    await nativeEngine.deleteUnfinished("20261230-150000");

    expect(checkFix).toHaveBeenCalledWith("20261230-150000");
    expect(startFix).toHaveBeenCalledWith("20261230-150000", true, "fix-1", "ease", "auto", "sustained_high_performance", "npu", 8);
    expect(pause).toHaveBeenCalledWith("job-1");
    expect(listUnfinished).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith("20261230-150000", "res-1", "cool");
    expect(deleteUnfinished).toHaveBeenCalledWith("20261230-150000");
  });
});
