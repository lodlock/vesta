// UI tests for the Music add-on page, Settings/Discover switch, and Create/Home visibility.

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
}));

jest.mock("../../lib/mcp/mcp-lifecycle", () => ({
  isMcpEnabled: async () => false,
  isMcpLanBindEnabled: async () => false,
}));

jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: (selector: (s: unknown) => unknown) =>
    selector({
      language: "en",
      conversationId: "c1",
      conversationTitle: "Chat",
      modelLoaded: false,
      modelLoading: false,
      updateModelStatus: () => {},
    }),
}));

jest.mock("../../lib/store/thread-routing-store", () => ({
  useThreadRoutingStore: (selector: (s: unknown) => unknown) => selector({ byConversation: {} }),
}));

jest.mock("../../lib/navigation/shell-store", () => ({
  useShellStore: (selector: (s: unknown) => unknown) => selector({ layout: "assistant" }),
}));

import MusicScreen from "../music";
import CreateScreen from "../(shell)/create";
import HomeScreen from "../(shell)/home";
import { MusicAddonSwitch } from "../../components/music/MusicAddonSwitch";
import { FakeMusicAudioPlayer, FakeMusicFilePicker, FakeMusicSharer } from "../../lib/music/audio-and-share";
import { FakeChatEngineSuspender } from "../../lib/music/chat-suspender";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";

let tree: ReactTestRenderer;

beforeEach(() => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  mockNavigate.mockClear();
  resetMusicDependenciesForTests();
  configureMusicDependencies({
    engine: new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      autoStepDelayMs: 1,
    }),
    suspender: new FakeChatEngineSuspender({ hadLoadedModel: true }),
    songStore: new InMemoryMusicSongStore(),
    player: new FakeMusicAudioPlayer(),
    sharer: new FakeMusicSharer(),
    filePicker: new FakeMusicFilePicker(),
  });
});

afterEach(() => {
  if (tree) act(() => tree.unmount());
});

it("hides Music from Create and Home until switched on in settings", async () => {
  await act(async () => {
    await useMusicAddonStore.getState().hydrate();
  });

  await act(async () => {
    tree = renderer.create(<CreateScreen />);
  });
  expect(JSON.stringify(tree.toJSON())).not.toContain("Music");
  act(() => tree.unmount());

  await act(async () => {
    tree = renderer.create(<HomeScreen />);
  });
  expect(JSON.stringify(tree.toJSON())).not.toContain("Music");
  act(() => tree.unmount());

  await act(async () => {
    tree = renderer.create(<MusicAddonSwitch />);
  });
  await act(async () => {
    const sw = tree.root.findByProps({ testID: "music-addon-toggle" });
    sw.props.onValueChange(true);
  });
  expect(JSON.parse(mockConfig.music_addon).enabled).toBe(true);
  act(() => tree.unmount());

  await act(async () => {
    tree = renderer.create(<CreateScreen />);
  });
  expect(JSON.stringify(tree.toJSON())).toContain("Music");
  act(() => tree.unmount());

  await act(async () => {
    tree = renderer.create(<HomeScreen />);
  });
  expect(JSON.stringify(tree.toJSON())).toContain("Music");
});

it("shows disabled notice when Music is off, and renders PTE page when switched on", async () => {
  await act(async () => {
    await useMusicAddonStore.getState().hydrate();
    tree = renderer.create(<MusicScreen />);
  });
  expect(tree.root.findAllByProps({ testID: "music-disabled" }).length).toBeGreaterThan(0);

  await act(async () => {
    await useMusicAddonStore.getState().setEnabled(true);
  });
  expect(tree.root.findAllByProps({ testID: "music-page" }).length).toBeGreaterThan(0);
  const text = JSON.stringify(tree.toJSON());
  expect(text).toContain("Make song");
  expect(text).toContain("Preview mode");
  expect(text).toContain("Models");
  expect(text).toContain("Songs");

  // Switch to Models tab and verify custom music:models renders.
  await act(async () => {
    tree.root.findByProps({ testID: "music-tab-music.models" }).props.onPress();
  });
  expect(tree.root.findAllByProps({ testID: "music-models-list" }).length).toBeGreaterThan(0);

  // Switch to Songs tab and verify custom music:player renders.
  await act(async () => {
    tree.root.findByProps({ testID: "music-tab-music.songs" }).props.onPress();
  });
  expect(tree.root.findAllByProps({ testID: "music-player" }).length).toBeGreaterThan(0);
});

it("generates a song, plays, renames, shares, and confirms delete via host Alert", async () => {
  const alertSpy = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => {
    const confirm = buttons?.find((b) => b.style === "destructive");
    confirm?.onPress?.();
  });

  await act(async () => {
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);
    useMusicAddonStore.getState().updateField("style", "Lo-fi piano");
    useMusicAddonStore.getState().updateField("lyrics", "Quiet rain outside");
    await useMusicAddonStore.getState().generate();
  });

  expect(useMusicAddonStore.getState().songs).toHaveLength(1);
  const song = useMusicAddonStore.getState().songs[0];

  await act(async () => {
    await useMusicAddonStore.getState().playSong(song);
  });
  expect(useMusicAddonStore.getState().playback).toMatchObject({ songId: song.id, playing: true });

  await act(async () => {
    await useMusicAddonStore.getState().renameSong(song.id, "Rainy Piano");
  });
  expect(useMusicAddonStore.getState().songs[0].title).toBe("Rainy Piano");

  await act(async () => {
    await useMusicAddonStore.getState().shareSong(useMusicAddonStore.getState().songs[0]);
  });
  expect(useMusicAddonStore.getState().songsStatusText).toContain("not available");

  await act(async () => {
    await useMusicAddonStore.getState().deleteSong(song.id);
  });
  expect(useMusicAddonStore.getState().songs).toHaveLength(0);
  expect(useMusicAddonStore.getState().playback.songId).toBeNull();

  // Verify settings restore defaults
  await act(async () => {
    await useMusicAddonStore.getState().updateSetting("steps", 64);
    await useMusicAddonStore.getState().restoreDefaults();
  });
  expect(useMusicAddonStore.getState().config.settings.steps).toBe(32);

  alertSpy.mockRestore();
});
