// The launch gate of a newly mounted root (app/_layout.tsx): a read invocation wins; otherwise
// the native launch state is adopted, and a `pending` Activity reads its own invocation instead
// of falling through to the app. Bounded reads; native is mocked (not physical acceptance).

import { resolveAssistLaunch } from "../launch-gate";
import type { AssistLaunch, AssistRequest } from "../../native/assist";
import type { LaunchAdoption } from "../../store/assist-store";

const req = (token: string): AssistRequest => ({ text: "set a timer", invocationId: 1, token });
const launch = (state: AssistLaunch["state"], token: string | null = null): AssistLaunch => ({
  state,
  token,
  awaiting: null,
});

function deps(reads: (AssistRequest | null)[], launches: (AssistLaunch | null)[], adopt: (l: AssistLaunch | null) => LaunchAdoption) {
  const consume = jest.fn(async () => reads.shift() ?? null);
  const getLaunch = jest.fn(async () => launches.shift() ?? null);
  const adoptFn = jest.fn(adopt);
  return { consume, getLaunch, adopt: adoptFn };
}

const byState = (l: AssistLaunch | null): LaunchAdoption =>
  l === null ? "app" : l.state === "assistant" ? "kept" : l.state === "none" ? "app" : (l.state as LaunchAdoption);

describe("resolveAssistLaunch", () => {
  it("a read invocation is handled, and the launch state is not consulted", async () => {
    const d = deps([req("t1")], [], byState);
    await expect(resolveAssistLaunch(d)).resolves.toEqual({ assist: req("t1"), adopted: null });
    expect(d.getLaunch).not.toHaveBeenCalled();
  });

  it.each(["app", "ended", "unknown"] as const)("'%s' is adopted as is", async (state) => {
    const d = deps([], [launch(state)], byState);
    await expect(resolveAssistLaunch(d)).resolves.toEqual({ assist: null, adopted: state });
    expect(d.consume).toHaveBeenCalledTimes(1);
  });

  it("'pending' reads the invocation bound to this Activity", async () => {
    const d = deps([null, req("t2")], [launch("pending", "t2")], byState);
    await expect(resolveAssistLaunch(d)).resolves.toEqual({ assist: req("t2"), adopted: null });
  });

  it("'pending' read first by the event path: the launch is asked once more and adopted", async () => {
    const d = deps([null, null], [launch("pending", "t3"), launch("assistant", "t3")], byState);
    await expect(resolveAssistLaunch(d)).resolves.toEqual({ assist: null, adopted: "kept" });
    expect(d.consume).toHaveBeenCalledTimes(2);
    expect(d.getLaunch).toHaveBeenCalledTimes(2);
  });

  it("is bounded: a second 'pending' is left to the event path", async () => {
    const d = deps([null, null, req("never")], [launch("pending", "t4"), launch("pending", "t5")], byState);
    await expect(resolveAssistLaunch(d)).resolves.toEqual({ assist: null, adopted: "pending" });
    expect(d.consume).toHaveBeenCalledTimes(2);
    expect(d.getLaunch).toHaveBeenCalledTimes(2);
  });
});
