import React from "react";
import { act, create } from "react-test-renderer";

jest.mock("../../lib/native/speech", () => ({
  canSpeak: () => true,
  speak: jest.fn(),
  stopSpeaking: jest.fn(),
  pauseSpeaking: jest.fn(),
  resumeSpeaking: jest.fn(),
  setSpeechPowerButtonSilences: jest.fn(),
}));
jest.mock("../../lib/storage/database", () => ({ getConfig: jest.fn(async () => null), setConfig: jest.fn() }));

import { pauseSpeaking, stopSpeaking } from "../../lib/native/speech";
import { useSpeechState } from "../../lib/native/speech-state";
import { PlayAnswerButton, SpeechBar } from "../SpeechControls";

const both = (
  <>
    <SpeechBar />
    <PlayAnswerButton content="One." language="en" />
    <PlayAnswerButton content="Two." language="en" />
  </>
);

it("offers Play on each answer, and a bar with Pause and Stop only while one is read", async () => {
  let tree!: ReturnType<typeof create>;
  await act(async () => { tree = create(both); });
  const text = () => JSON.stringify(tree.toJSON());
  expect(text()).not.toContain("speech-bar");
  expect(text().match(/"Play"/g)).toHaveLength(2);

  await act(async () => { useSpeechState.setState({ status: "playing", text: "One." }); });
  expect(text().match(/"Play"/g)).toHaveLength(1);
  await act(async () => { tree.root.findAllByProps({ testID: "speech-toggle" })[0].props.onPress(); });
  expect(pauseSpeaking).toHaveBeenCalledTimes(1);
  await act(async () => { tree.root.findAllByProps({ testID: "speech-stop" })[0].props.onPress(); });
  expect(stopSpeaking).toHaveBeenCalledTimes(1);

  await act(async () => { useSpeechState.setState({ status: "paused" }); });
  expect(text().match(/"Continue"/g)).toHaveLength(2);
  await act(async () => { useSpeechState.setState({ status: "idle" }); });
  expect(text()).not.toContain("speech-bar");
  await act(async () => { tree.unmount(); });
});
