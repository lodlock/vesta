import React from "react";
import { act, create } from "react-test-renderer";
import { ModelLoadingText } from "../ModelLoadingText";
import { beginModelLoad, endModelLoad, noteModelLoadPercent } from "../../lib/llm/load-progress";

it("shows seconds, a real percentage once there is one, and the idle text without a load", () => {
  jest.useFakeTimers();
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(<ModelLoadingText idle="Asking the model…" />); });
  const text = () => (tree.toJSON() as unknown as { children: string[] }).children.join("");
  expect(text()).toBe("Asking the model…");
  act(() => beginModelLoad());
  expect(text()).toBe("The model is loading…");
  act(() => { noteModelLoadPercent(0); jest.advanceTimersByTime(7_000); });
  expect(text()).toBe("The model is loading… 7 s");
  act(() => noteModelLoadPercent(42.7));
  expect(text()).toBe("The model is loading… 42%");
  act(() => endModelLoad());
  act(() => noteModelLoadPercent(50)); // a late callback starts nothing
  expect(text()).toBe("Asking the model…");
  act(() => tree.unmount());
  jest.useRealTimers();
});
