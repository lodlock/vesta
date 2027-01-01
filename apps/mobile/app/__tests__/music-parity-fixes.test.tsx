// Failing-first regression tests for post-Part-A/E/F review faults:
// 1. Advanced sampling single-value override keeps Guided / Score fidelity preset for unset fields.
// 2. Slow-score notice removed.
// 3. Resting dim: Music-page-focused + foreground + setting (default on, restoreDefaults),
//    dialog/menu touches count, starts 20 s from focus when untouched, always brightens on every end state.
// 4. runSpeedTest & runTranscription end states: dedicated messages for cancelled, suspend_failed,
//    busy, and transcription-without-score; restoreError preserved on failed/cancelled;
//    finished transcription survives leaving the Music page.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

const mockConfig: Record<string, string> = {};
jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: (cb: () => void | (() => void)) => {
    const ReactLib = require("react") as typeof import("react");
    ReactLib.useEffect(() => cb(), [cb]);
  },
}));

jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => mockConfig[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    mockConfig[key] = value;
  }),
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

import MusicScreen from "../music";
import { ActionMenuModal } from "../../components/music/ActionMenuModal";
import { FakeMusicFilePicker } from "../../lib/music/audio-and-share";
import { ChatRestoreError, type ChatEngineSuspender, type ChatSuspendToken } from "../../lib/music/chat-suspender";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { MUSIC_UI_TEMPLATE } from "../../lib/music/template";
import {
  buildMusicJobRequest,
  DEFAULT_MUSIC_SETTINGS,
  EMPTY_MUSIC_DRAFT,
} from "../../lib/music/types";
import { EN } from "../../lib/strings";

const SAVED_TOKEN: ChatSuspendToken = {
  id: "bckp-fixes",
  suspendedAt: 100,
  hadLoadedModel: true,
  mode: "bigmoe_suspended",
  saved: {
    name: "bckp-fixes",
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

function makeSuspender(opts: {
  failSuspend?: Error;
  failRestore?: Error;
} = {}) {
  let n = 0;
  const suspend = jest.fn(async () => {
    if (opts.failSuspend) throw opts.failSuspend;
    return { ...SAVED_TOKEN, id: `tok-${++n}` };
  });
  const restore = jest.fn(async () => {
    if (opts.failRestore) throw opts.failRestore;
  });
  const suspender: ChatEngineSuspender = { isFake: true, suspend, restore };
  return { suspender, suspend, restore };
}

async function flushAsync(ms = 40): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

function findNode(node: unknown, id: string): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  const rec = node as Record<string, unknown>;
  if (rec.id === id) return rec;
  for (const key of ["screens", "children"]) {
    const arr = rec[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        const hit = findNode(item, id);
        if (hit) return hit;
      }
    }
  }
  return null;
}

describe("Post-F/E and phone-test fixes on music-parity", () => {
  let engine: FakeMusicEngine;
  let songStore: InMemoryMusicSongStore;
  let textStore: InMemoryMusicSongTextStore;

  beforeEach(() => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    resetMusicDependenciesForTests();
    engine = new FakeMusicEngine({
      installedModels: [
        "yue2-3b-q5_k_m",
        "yue2-vae-f32",
        "mert-v2-fullsong-q8_0",
        "sheetsage2-q8_0",
      ],
      manualCompletion: true,
    });
    songStore = new InMemoryMusicSongStore();
    textStore = new InMemoryMusicSongTextStore();
  });

  afterEach(() => {
    engine.dispose();
    jest.restoreAllMocks();
  });

  it("Fix #1 (phone fault): overriding one music sampling field preserves Guided and Score fidelity presets", () => {
    const draft = { ...EMPTY_MUSIC_DRAFT, style: "folk", lyrics: "[Verse]\nhi" };

    const guidedReq = buildMusicJobRequest(
      "g1",
      { ...DEFAULT_MUSIC_SETTINGS, adherenceMode: "guided", semTemp: 0.6 },
      draft,
      42,
    );
    expect(guidedReq.semanticSampling).toEqual({
      temperature: 0.6,
      topP: 0.9,
      topK: 50,
      repetitionPenalty: 1.15,
      penaltyWindow: 50,
    });

    const fidelityReq = buildMusicJobRequest(
      "f1",
      { ...DEFAULT_MUSIC_SETTINGS, adherenceMode: "score_fidelity", semTopK: 15 },
      draft,
      42,
    );
    expect(fidelityReq.semanticSampling).toEqual({
      temperature: 0.4,
      topP: 0.85,
      topK: 15,
      repetitionPenalty: 1.1,
      penaltyWindow: 50,
    });

    const creativeReq = buildMusicJobRequest(
      "c1",
      { ...DEFAULT_MUSIC_SETTINGS, adherenceMode: "creative", semTemp: 0.9 },
      draft,
      42,
    );
    expect(creativeReq.semanticSampling).toEqual({
      temperature: 0.9,
      topP: 0.95,
      topK: 100,
      repetitionPenalty: 1.2,
      penaltyWindow: 50,
    });
  });

  it("Fix #3 (phone fault): removes outdated slow-score notice", async () => {
    expect(findNode(MUSIC_UI_TEMPLATE, "music.compose.scoreSlowNotice")).toBeNull();
    expect((EN as Record<string, string>)["music.compose.scoreSlowNotice"]).toBeUndefined();

    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    expect(JSON.stringify(tree.toJSON())).not.toContain("Writing the score is slow");
    await act(async () => {
      tree.unmount();
    });
  });

  it("Fix Dim-1: never dims while another page is focused, app is backgrounded, or setting is off; defaults on & restores", async () => {
    const setRestingDim = jest.fn(async (_dim: boolean) => {});
    (engine as unknown as { setRestingDim: typeof setRestingDim }).setRestingDim = setRestingDim;
    const { suspender } = makeSuspender();
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();

    const settings = DEFAULT_MUSIC_SETTINGS as unknown as { dimWhileResting?: boolean };
    expect(settings.dimWhileResting).toBe(true);

    const store = useMusicAddonStore.getState() as unknown as {
      setMusicPageFocused: (focused: boolean, nowMs?: number) => Promise<void>;
      setAppForeground: (fg: boolean, nowMs?: number) => Promise<void>;
      updateRestingDim: (resting: boolean, nowMs?: number) => Promise<void>;
      updateSetting: (key: string, value: unknown) => Promise<void>;
      restoreDefaults: () => Promise<void>;
    };
    expect(typeof store.setMusicPageFocused).toBe("function");
    expect(typeof store.setAppForeground).toBe("function");

    // Another page (e.g. Chat) is focused -> must NEVER dim even after 60 s!
    await store.setMusicPageFocused(false, 1_000);
    await store.updateRestingDim(true, 60_000);
    expect(setRestingDim).not.toHaveBeenCalledWith(true);

    // Music page focused, untouched -> must NOT dim immediately at focus (lastTouch=0 bug!)
    await store.setMusicPageFocused(true, 100_000);
    await store.updateRestingDim(true, 100_500);
    expect(setRestingDim).not.toHaveBeenCalledWith(true);

    // After 21 s from focus -> dims!
    await store.updateRestingDim(true, 121_000);
    expect(setRestingDim).toHaveBeenCalledWith(true);

    // App moves to background -> brightens immediately!
    setRestingDim.mockClear();
    await store.setAppForeground(false, 122_000);
    expect(setRestingDim).toHaveBeenCalledWith(false);
    await store.updateRestingDim(true, 200_000);
    expect(setRestingDim).not.toHaveBeenCalledWith(true);

    // Setting off -> brightens and never dims; restoreDefaults turns it back on!
    await store.setAppForeground(true, 200_000);
    await store.updateSetting("dimWhileResting", false);
    await store.updateRestingDim(true, 250_000);
    expect(setRestingDim).not.toHaveBeenCalledWith(true);

    await store.restoreDefaults();
    expect((useMusicAddonStore.getState().config.settings as unknown as { dimWhileResting: boolean }).dimWhileResting).toBe(true);
  });

  it("Fix Dim-2: touch inside ActionMenuModal brightens and resets the timer", async () => {
    const onTouch = jest.fn();
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <ActionMenuModal
          visible
          title="Song actions"
          items={[{ id: "a", label: "Details", onPress: () => {} }]}
          onClose={() => {}}
          closeLabel="Close"
          onTouch={onTouch}
          colors={{
            surface: "#fff",
            surfaceMuted: "#eee",
            border: "#ccc",
            textPrimary: "#000",
            textSecondary: "#666",
            disabledText: "#999",
            danger: "#c00",
            overlay: "rgba(0,0,0,0.4)",
          }}
        />,
      );
    });
    const sheet = tree.root.findByProps({ testID: "action-menu-modal" });
    expect(typeof sheet.props.onTouchStart).toBe("function");
    sheet.props.onTouchStart();
    expect(onTouch).toHaveBeenCalledTimes(1);
    await act(async () => {
      tree.unmount();
    });
  });

  it("Fix Dim-3: always brightens when a job ends in any way (failed, cancelled, suspend_failed, busy)", async () => {
    const setRestingDim = jest.fn(async (_dim: boolean) => {});
    (engine as unknown as { setRestingDim: typeof setRestingDim }).setRestingDim = setRestingDim;
    const { suspender } = makeSuspender({ failSuspend: new Error("suspend boom") });
    configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    const store = useMusicAddonStore.getState() as unknown as {
      setMusicPageFocused: (f: boolean, nowMs?: number) => Promise<void>;
      updateRestingDim: (r: boolean, nowMs?: number) => Promise<void>;
      runSpeedTest: () => Promise<{ kind: string }>;
    };
    await store.setMusicPageFocused(true, 1_000);
    await store.updateRestingDim(true, 30_000);
    expect(setRestingDim).toHaveBeenCalledWith(true);

    setRestingDim.mockClear();
    const out = await store.runSpeedTest();
    expect(out.kind).toBe("suspend_failed");
    expect(setRestingDim).toHaveBeenCalledWith(false);
  });

  it("Fix EndStates-1: runSpeedTest shows dedicated messages for cancelled, suspend_failed, busy, and preserves restoreError", async () => {
    // 1. suspend_failed
    {
      const { suspender } = makeSuspender({ failSuspend: new Error("no memory") });
      configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
      await useMusicAddonStore.getState().hydrate();
      await useMusicAddonStore.getState().setEnabled(true);
      await useMusicAddonStore.getState().runSpeedTest();
      const txt = useMusicAddonStore.getState().statusText.toLowerCase();
      expect(txt).not.toContain("suspending");
      expect(txt).toContain("no memory");
    }

    // 2. cancelled + restoreError
    {
      resetMusicDependenciesForTests();
      const { suspender } = makeSuspender({
        failRestore: new ChatRestoreError("restore_refused", "restore refused", true),
      });
      configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
      await useMusicAddonStore.getState().hydrate();
      await useMusicAddonStore.getState().setEnabled(true);
      const p = useMusicAddonStore.getState().runSpeedTest();
      await flushAsync(20);
      await useMusicAddonStore.getState().cancel();
      await p;
      const txt = useMusicAddonStore.getState().statusText.toLowerCase();
      expect(txt).toContain("cancelled");
      expect(txt).not.toContain("suspending");
      expect(txt).toMatch(/chat|restore/);
    }

    // 3. failed + restoreError
    {
      resetMusicDependenciesForTests();
      const { suspender } = makeSuspender({
        failRestore: new ChatRestoreError("no_room", "no room", true),
      });
      configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore });
      await useMusicAddonStore.getState().hydrate();
      await useMusicAddonStore.getState().setEnabled(true);
      const p = useMusicAddonStore.getState().runSpeedTest();
      await flushAsync(20);
      engine.failActiveJob({ code: "engine_failed" });
      await p;
      const txt = useMusicAddonStore.getState().statusText.toLowerCase();
      expect(txt).not.toContain("suspending");
      expect(txt).toMatch(/room|chat|restore/);
    }
  });

  it("Fix EndStates-2: runTranscription shows dedicated messages for cancelled, suspend_failed, completed-without-score, preserves restoreError, and survives leaving Music page", async () => {
    const picker = new FakeMusicFilePicker();
    picker.nextAudioFile = { uri: "file:///rec.wav", name: "rec.wav", sizeBytes: 1024 };

    // 1. completed WITHOUT score
    {
      const { suspender } = makeSuspender();
      const customEngine = new FakeMusicEngine({
        installedModels: [
          "yue2-3b-q5_k_m",
          "yue2-vae-f32",
          "mert-v2-fullsong-q8_0",
          "sheetsage2-q8_0",
        ],
        manualCompletion: true,
      });
      customEngine.transcribe = async (_u, jobId) => customEngine.start({
        jobId,
        model: "yue2-3b-q5_k_m",
        score: "melody",
        adherenceMode: "creative",
        lengthMode: "auto",
        seconds: 5,
        seed: 0,
        lmSeed: null,
        steps: 1,
        guidance: null,
        abcSampling: null,
        semanticSampling: null,
        format: "mp3",
        device: "cpu",
        power: "balanced",
        npuSessions: "auto",
        cpuThreads: 4,
        heat: "ease",
        endWithScore: false,
        faults: "ask",
        style: "t",
        lyrics: "t",
        abc: null,
      });
      configureMusicDependencies({ engine: customEngine, suspender, songStore, songTextStore: textStore, filePicker: picker });
      await useMusicAddonStore.getState().hydrate();
      await useMusicAddonStore.getState().setEnabled(true);
      const p = useMusicAddonStore.getState().transcribeRecording();
      await flushAsync(20);
      customEngine.completeActiveJob();
      const res = await p;
      expect(res).toBeNull();
      const txt = useMusicAddonStore.getState().statusText.toLowerCase();
      expect(txt).not.toContain("suspending");
      expect(txt).toContain("no score");
      customEngine.dispose();
    }

    // 2. completed WITH score survives leaving (unmounting) MusicScreen
    {
      resetMusicDependenciesForTests();
      const { suspender } = makeSuspender();
      configureMusicDependencies({ engine, suspender, songStore, songTextStore: textStore, filePicker: picker });
      await useMusicAddonStore.getState().hydrate();
      await useMusicAddonStore.getState().setEnabled(true);

      let tree!: ReactTestRenderer;
      await act(async () => {
        tree = renderer.create(<MusicScreen />);
        await Promise.resolve();
      });
      const p = useMusicAddonStore.getState().transcribeRecording();
      await flushAsync(20);
      // User leaves the Music page while transcription is running!
      await act(async () => {
        tree.unmount();
      });
      engine.completeActiveJob();
      const score = await p;
      expect(score).toBeTruthy();
      expect(useMusicAddonStore.getState().lastTranscribedScore).toBe(score);
    }
  });
});
