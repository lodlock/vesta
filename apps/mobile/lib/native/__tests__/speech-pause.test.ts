jest.mock("react-native", () => ({
  Platform: { OS: "android" },
  NativeModules: {
    SystemActionsModule: {
      speak: jest.fn(),
      stopSpeaking: jest.fn(),
      pauseSpeaking: jest.fn(),
      setSpeechPowerButtonSilences: jest.fn(),
    },
  },
}));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => null), setConfig: jest.fn() }));

import { NativeModules } from "react-native";
import { speak, stopSpeaking, pauseSpeaking, resumeSpeaking } from "../speech";
import { useSpeechState } from "../speech-state";
import { playableText, toggleAnswer } from "../../assist/answer-playback";

const mockNative = NativeModules.SystemActionsModule as Record<string, jest.Mock>;
const TEXT = "One sentence. Another sentence.";
let settle: Array<(r: string) => void>;
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const state = () => useSpeechState.getState();

beforeEach(() => {
  jest.clearAllMocks();
  settle = [];
  useSpeechState.setState({ status: "idle", text: "", offset: 0 });
  mockNative.speak.mockImplementation(() => new Promise((r) => settle.push(r)));
  // As on the device: the stop ends the running utterance before the position is returned.
  mockNative.pauseSpeaking.mockImplementation(async () => { settle[settle.length - 1]("stopped"); return 14; });
});

it("pauses, and continues with the rest", async () => {
  const first = speak(TEXT, "en");
  await pauseSpeaking();
  expect(await first).toBe("stopped"); // the assistant that waited is released
  expect(state()).toMatchObject({ status: "paused", offset: 14, text: TEXT });
  void resumeSpeaking();
  expect(mockNative.speak).toHaveBeenLastCalledWith("Another sentence.", "en");
  expect(state()).toMatchObject({ status: "playing", text: TEXT });
});

it("a second pause counts from the start of the whole text", async () => {
  void speak(TEXT, "en");
  await pauseSpeaking();
  void resumeSpeaking();
  mockNative.pauseSpeaking.mockResolvedValueOnce(8);
  await pauseSpeaking();
  void resumeSpeaking();
  expect(mockNative.speak).toHaveBeenLastCalledWith("sentence.", "en");
});

it("ends idle, and an older utterance does not end a newer one", async () => {
  void speak("old", "en");
  const second = speak(TEXT, "en");
  settle[0]("stopped");
  await flush();
  expect(state()).toMatchObject({ status: "playing", text: TEXT });
  settle[1]("done");
  await second;
  expect(state().status).toBe("idle");
});

it("a stop or a new answer during a pause wins", async () => {
  let position!: (n: number) => void;
  mockNative.pauseSpeaking.mockImplementation(() => new Promise((r) => { position = r; }));
  void speak(TEXT, "en");
  const paused = pauseSpeaking();
  stopSpeaking();
  position(14);
  await paused;
  expect(state().status).toBe("idle");
});

it("one button plays, pauses, continues and plays again", async () => {
  const text = playableText("<think>hidden</think>**One** sentence. Another sentence.");
  expect(text).toBe(TEXT);
  void toggleAnswer(text, "en");
  await flush();
  expect(state().status).toBe("playing");
  await toggleAnswer(text, "en");
  expect(state().status).toBe("paused");
  void toggleAnswer(text, "en");
  await flush();
  settle[1]("done");
  await flush();
  expect(state().status).toBe("idle");
  void toggleAnswer(text, "en");
  await flush();
  expect(mockNative.speak).toHaveBeenLastCalledWith(TEXT, "en");
});
