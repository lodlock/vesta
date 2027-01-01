// Failing-first regression tests for brief 086 W8:
// Changed music settings look saved when the write fails, and "sampling reset" reports success before the write.

const mockConfig: Record<string, string> = {};
const mockGetConfig = jest.fn(async (key: string) => mockConfig[key] ?? null);
const mockSetConfig = jest.fn(async (key: string, value: string) => {
  mockConfig[key] = value;
});

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: () => {},
}));

jest.mock("../../lib/storage/database", () => ({
  getConfig: (key: string) => mockGetConfig(key),
  setConfig: (key: string, value: string) => mockSetConfig(key, value),
  deleteConfig: jest.fn(async (key: string) => {
    delete mockConfig[key];
  }),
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
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  MUSIC_ADDON_CONFIG_KEY,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_MODELS } from "../../lib/music/types";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-w8",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-w8",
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

let engine: FakeMusicEngine;

beforeEach(async () => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockGetConfig.mockImplementation(async (key: string) => mockConfig[key] ?? null);
  mockSetConfig.mockImplementation(async (key: string, value: string) => {
    mockConfig[key] = value;
  });
  resetMusicDependenciesForTests();
  engine = new FakeMusicEngine({ installedModels: MUSIC_MODELS.map((m) => m.id) });
  configureMusicDependencies({
    engine,
    suspender: makeSuspender(),
    songStore: new InMemoryMusicSongStore(),
    songTextStore: new InMemoryMusicSongTextStore(),
    filePicker: new FakeMusicFilePicker(),
  });
  await useMusicAddonStore.getState().hydrate();
  await useMusicAddonStore.getState().setEnabled(true);
});

afterEach(() => {
  engine.dispose();
});

describe("Brief 086 W8: music settings write failures", () => {
  it("updateField keeps the value shown and warns when writing fails", async () => {
    mockSetConfig.mockImplementation(async (key: string) => {
      if (key === MUSIC_ADDON_CONFIG_KEY) throw new Error("SQLITE_FULL");
    });

    useMusicAddonStore.getState().updateField("seconds", 120);
    await new Promise((r) => setTimeout(r, 10));

    expect(useMusicAddonStore.getState().config.settings.seconds).toBe(120);
    expect(useMusicAddonStore.getState().statusTone).toBe("warning");
    expect(useMusicAddonStore.getState().statusText).toMatch(/not saved|could not be saved/i);
  });

  it("resetSamplingDefaults waits for the write before reporting success and warns on failure", async () => {
    let resolveWrite!: () => void;
    mockSetConfig.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveWrite = r;
        }),
    );

    const p = useMusicAddonStore.getState().resetSamplingDefaults();
    // Before write finishes, MUST NOT claim success.
    expect(useMusicAddonStore.getState().statusTone).not.toBe("success");
    resolveWrite();
    await p;
    expect(useMusicAddonStore.getState().statusTone).toBe("success");

    // Now fail the write -> keep reset value shown and warn it is not saved.
    mockSetConfig.mockImplementationOnce(async () => {
      throw new Error("SQLITE_FULL");
    });
    await useMusicAddonStore.getState().resetSamplingDefaults();
    expect(useMusicAddonStore.getState().statusTone).toBe("warning");
    expect(useMusicAddonStore.getState().statusText).toMatch(/not saved|could not be saved/i);
  });

  it("restoreDefaults waits for the write before reporting success and warns on failure", async () => {
    let resolveWrite!: () => void;
    mockSetConfig.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveWrite = r;
        }),
    );

    const p = useMusicAddonStore.getState().restoreDefaults();
    expect(useMusicAddonStore.getState().statusTone).not.toBe("success");
    resolveWrite();
    await p;
    expect(useMusicAddonStore.getState().statusTone).toBe("success");

    mockSetConfig.mockImplementationOnce(async () => {
      throw new Error("SQLITE_FULL");
    });
    await useMusicAddonStore.getState().restoreDefaults();
    expect(useMusicAddonStore.getState().statusTone).toBe("warning");
    expect(useMusicAddonStore.getState().statusText).toMatch(/not saved|could not be saved/i);
  });
});
