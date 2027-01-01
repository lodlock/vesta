// Failing-first regression tests for brief 086 W3 to W7.

const mockConfig: Record<string, string> = {};
const mockGetConfig = jest.fn(async (key: string) => mockConfig[key] ?? null);
const mockSetConfig = jest.fn(async (key: string, value: string) => {
  mockConfig[key] = value;
});
const mockDeleteConfig = jest.fn(async (key: string) => {
  delete mockConfig[key];
});

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: () => {},
}));

jest.mock("../../lib/storage/database", () => ({
  getConfig: (key: string) => mockGetConfig(key),
  setConfig: (key: string, value: string) => mockSetConfig(key, value),
  deleteConfig: (key: string) => mockDeleteConfig(key),
}));

jest.mock("../../lib/diagnostics/event-log", () => {
  const actual = jest.requireActual("../../lib/diagnostics/event-log");
  return { ...actual, emit: jest.fn() };
});

jest.mock("../../lib/models/model-registry", () => ({
  getActiveModel: jest.fn(async () => ({ id: "model-a" })),
  getModelById: jest.fn(async () => null),
}));

jest.mock("../../lib/bigmoe/settings", () => ({
  currentCompute: jest.fn(async () => ({ compute: "npu_reads", automatic: false })),
}));

jest.mock("../../lib/native/bigmoe", () => ({
  bigMoeNative: jest.fn(() => null),
}));

jest.mock("../../lib/llm/llm-engine", () => ({
  isLoaded: jest.fn(() => false),
}));

import { FakeMusicFilePicker } from "../../lib/music/audio-and-share";
import type { ChatEngineSuspender, ChatSuspendToken } from "../../lib/music/chat-suspender";
import type { MusicJobResult, MusicUnfinishedSong } from "../../lib/music/engine";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  MUSIC_JOB_TEXT_PREFS_KEY,
  MUSIC_UNSAVED_SONGS_KEY,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_BACKBONE_IDS, MUSIC_MODELS, type MusicJobRequest, type MusicSongRecord } from "../../lib/music/types";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-w",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-w",
    model: {
      id: "model-a",
      filePath: "file:///models/model-a.gguf",
      artifact: "gguf",
      backend: "bigmoe",
      contextSize: 4096,
      displayName: "Model A",
    },
    compute: "npu_reads",
    contextSize: 4096,
    expectedTokens: 42,
    llamaCommit: "s".repeat(64),
    dspLibSha256: "d".repeat(64),
    modelSha256: "m".repeat(64),
  },
};

function makeSuspender(): ChatEngineSuspender {
  return {
    isFake: true,
    suspend: jest.fn(async () => SAVED_TOKEN),
    restore: jest.fn(async () => {}),
  };
}

function makeSong(overrides?: Partial<MusicSongRecord>): MusicSongRecord {
  return {
    id: "song-w",
    title: "Song W",
    filePath: "file:///outputs/song-w/song.mp3",
    format: "mp3",
    durationSeconds: 95,
    sizeBytes: 2048,
    createdAt: 1000,
    updatedAt: 1000,
    deviceUsed: "npu",
    modelId: MUSIC_BACKBONE_IDS[0],
    seed: 123,
    steps: 32,
    score: "full",
    guidance: null,
    faultCount: 0,
    styleBytes: 10,
    lyricsBytes: 20,
    abcBytes: 0,
    ...overrides,
  };
}

async function flushAsync(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

let engine: FakeMusicEngine;
let songStore: InMemoryMusicSongStore;
let songTextStore: InMemoryMusicSongTextStore;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockGetConfig.mockImplementation(async (key: string) => mockConfig[key] ?? null);
  mockSetConfig.mockImplementation(async (key: string, value: string) => {
    mockConfig[key] = value;
  });
  resetMusicDependenciesForTests();
  engine = new FakeMusicEngine({ installedModels: MUSIC_MODELS.map((m) => m.id), autoStepDelayMs: 5 });
  songStore = new InMemoryMusicSongStore();
  songTextStore = new InMemoryMusicSongTextStore();
  configureMusicDependencies({
    engine,
    suspender: makeSuspender(),
    songStore,
    songTextStore,
    filePicker: new FakeMusicFilePicker(),
  });
  await useMusicAddonStore.getState().hydrate();
  await useMusicAddonStore.getState().setEnabled(true);
});

afterEach(() => {
  engine.dispose();
});

describe("Brief 086 W3-W7", () => {
  it("W3: queued song whose result cannot be read warns and keeps a retry entry", async () => {
    useMusicAddonStore.getState().updateField("style", "Folk");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne");
    await useMusicAddonStore.getState().addToQueue();
    const qId = useMusicAddonStore.getState().queue.items[0]?.id;
    expect(qId).toBeTruthy();

    // First result read fails -> must warn and keep retry entry.
    const realResult: MusicJobResult = {
      jobId: qId!,
      libraryId: qId!,
      filePath: `file:///outputs/${qId}/song.mp3`,
      format: "mp3",
      durationSeconds: 80,
      sizeBytes: 4096,
      deviceUsed: "npu",
      faults: [],
    };
    const resultSpy = jest.spyOn(engine, "result").mockResolvedValueOnce(null);
    await useMusicAddonStore.getState().admitQueueIfReady(qId!);
    engine.completeActiveJob();
    await flushAsync();

    expect(useMusicAddonStore.getState().unsavedSongs.length).toBeGreaterThanOrEqual(1);
    expect(useMusicAddonStore.getState().statusText).not.toMatch(/^Completed/i);
    expect(useMusicAddonStore.getState().statusText).toMatch(/could not|not saved|retry|try again/i);

    // Later retry succeeds once engine.result works again.
    resultSpy.mockResolvedValue(realResult);
    await useMusicAddonStore.getState().retryUnsavedSongs();
    expect(useMusicAddonStore.getState().unsavedSongs).toHaveLength(0);
    expect((await songStore.list()).length).toBeGreaterThanOrEqual(1);
  });

  it("W4: single song, Fix, and Continue add an entry to unsavedSongs when songStore.save fails", async () => {
    jest.spyOn(songStore, "save").mockRejectedValue(new Error("SQLITE_FULL"));

    useMusicAddonStore.getState().updateField("style", "Pop");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nOne");
    const single = await useMusicAddonStore.getState().generate();
    expect(single.kind).toBe("completed");
    expect(useMusicAddonStore.getState().unsavedSongs.length).toBe(1);

    const parent = makeSong({ id: "parent-w4" });
    jest.spyOn(engine, "checkFix").mockResolvedValue({
      canFix: true,
      canNewEnding: true,
      fixReason: null,
      newEndingReason: null,
      faults: [],
    });
    const origStartFix = engine.startFix.bind(engine);
    const origResume = engine.resume.bind(engine);
    const fixTimers: ReturnType<typeof setTimeout>[] = [];
    jest.spyOn(engine, "startFix").mockImplementation(async (...args) => {
      const res = await origStartFix(...args);
      if (res.ok) fixTimers.push(setTimeout(() => engine.completeActiveJob(), 10));
      return res;
    });
    jest.spyOn(engine, "resume").mockImplementation(async (...args) => {
      const res = await origResume(...args);
      if (res.ok) fixTimers.push(setTimeout(() => engine.completeActiveJob(), 10));
      return res;
    });
    try {
      const fixOut = await useMusicAddonStore.getState().fixSong(parent, false);
      expect(fixOut.kind).toBe("completed");
      expect(useMusicAddonStore.getState().unsavedSongs.length).toBe(2);

      engine.addUnfinishedForTest("unfin-w4");
      const resumeOut = await useMusicAddonStore.getState().resumeUnfinished("unfin-w4");
      expect(resumeOut.kind).toBe("completed");
      expect(useMusicAddonStore.getState().unsavedSongs.length).toBe(3);
    } finally {
      for (const timer of fixTimers) clearTimeout(timer);
    }
  });

  it("W5: unsavedSongs warns when persisting the retry list itself fails and never overwrites after a failed read", async () => {
    // Seed existing retry entry on disk.
    const existing = [
      {
        jobId: "existing-w5",
        libraryId: "existing-w5",
        filePath: "file:///outputs/existing-w5/song.mp3",
        format: "mp3",
        durationSeconds: 60,
        sizeBytes: 1000,
        deviceUsed: "npu",
        faults: [],
        createdAt: 100,
        modelId: MUSIC_BACKBONE_IDS[0],
        seed: 1,
        steps: 32,
        score: "full",
        guidance: null,
        styleBytes: 5,
        lyricsBytes: 5,
        abcBytes: 0,
        keepSongTexts: true,
        scrubOnDisk: false,
        saveError: "disk full",
      },
    ];
    mockConfig[MUSIC_UNSAVED_SONGS_KEY] = JSON.stringify(existing);

    // Fail read during hydrate -> must NOT overwrite existing entry on next write.
    mockGetConfig.mockImplementation(async (key: string) => {
      if (key === MUSIC_UNSAVED_SONGS_KEY) throw new Error("read failed");
      return mockConfig[key] ?? null;
    });
    resetMusicDependenciesForTests();
    configureMusicDependencies({
      engine,
      suspender: makeSuspender(),
      songStore,
      songTextStore,
      filePicker: new FakeMusicFilePicker(),
    });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    jest.spyOn(songStore, "save").mockRejectedValueOnce(new Error("SQLITE_FULL"));
    useMusicAddonStore.getState().updateField("style", "Rock");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nTwo");
    await useMusicAddonStore.getState().generate();

    // Existing on-disk retry list must NOT have been wiped/overwritten.
    expect(mockConfig[MUSIC_UNSAVED_SONGS_KEY]).toBe(JSON.stringify(existing));
    // Warning must explicitly mention the retry entry is not saved yet.
    expect(useMusicAddonStore.getState().statusText).toMatch(/not saved|try again/i);
  });

  it("W6: failed read of job text prefs changes nothing and never wipes other songs' do-not-keep choices", async () => {
    mockConfig[MUSIC_JOB_TEXT_PREFS_KEY] = JSON.stringify({ "older-job": false });
    mockGetConfig.mockImplementation(async (key: string) => {
      if (key === MUSIC_JOB_TEXT_PREFS_KEY) throw new Error("db locked");
      return mockConfig[key] ?? null;
    });

    await useMusicAddonStore.getState().updateSetting("keepSongTexts", true);
    useMusicAddonStore.getState().updateField("style", "Jazz");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nThree");
    await useMusicAddonStore.getState().addToQueue();

    // Existing "older-job": false MUST remain intact.
    expect(JSON.parse(mockConfig[MUSIC_JOB_TEXT_PREFS_KEY])).toEqual({ "older-job": false });
  });

  it("W7: after Cancel, mentions Unfinished ONLY when the cancelled song is actually in Unfinished", async () => {
    // Case A: checkpoint exists -> unfinished list contains the cancelled song.
    const timers: ReturnType<typeof setTimeout>[] = [];
    const unfinishedList: MusicUnfinishedSong[] = [];
    let keepCheckpoint = true;
    const origStart = engine.start.bind(engine);
    jest.spyOn(engine, "start").mockImplementation(async (req: MusicJobRequest) => {
      const res = await origStart(req);
      const timer = setTimeout(() => {
        if (keepCheckpoint) {
          unfinishedList.push({
            id: req.jobId,
            seconds: 60,
            musicSeconds: 12,
            musicDone: false,
            soundSteps: 0,
            steps: 32,
            score: "full",
            modelId: req.model,
            hasCheckpoint: true,
            format: "mp3",
            isFix: false,
            newEnding: false,
            progressText: "12s / 60s",
          });
        }
        void engine.cancel(req.jobId);
      }, 15);
      timers.push(timer);
      return res;
    });
    jest.spyOn(engine, "listUnfinished").mockImplementation(async () => [...unfinishedList]);

    try {
      useMusicAddonStore.getState().updateField("style", "Ambient");
      useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nFour");
      const c1 = await useMusicAddonStore.getState().generate();
      expect(c1.kind).toBe("cancelled");
      expect(useMusicAddonStore.getState().statusText).toMatch(/unfinished/i);

      // Case B: no checkpoint -> unfinished list has NO new entry -> say nothing about Unfinished.
      keepCheckpoint = false;
      unfinishedList.length = 0;
      const c2 = await useMusicAddonStore.getState().generate();
      expect(c2.kind).toBe("cancelled");
      expect(useMusicAddonStore.getState().statusText).not.toMatch(/unfinished/i);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  });
});
