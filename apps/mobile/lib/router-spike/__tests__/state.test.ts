// The router state machine.
//
// These are the rules that would be most expensive to get wrong and cheapest to
// get wrong quietly. Needle's weights live in the :router process and cannot be
// unloaded from it, so every claim about what is loaded is really a claim about
// that process still being alive. A reducer that let `modelLoaded` survive a
// death would make the debug screen assert the opposite of the thing the spike
// is measuring — and it would do so while looking perfectly healthy.

import {
  INITIAL_STATE,
  canComplete,
  isProcessSeparated,
  reduce,
  type RouterState,
} from "../state";

/** A router that is bound, loaded, initialized and has answered twice. */
function readyState(): RouterState {
  let state = reduce(INITIAL_STATE, { type: "BIND_START" });
  state = reduce(state, { type: "BIND_OK", mainPid: 1000, routerPid: 1001, bindMs: 12 });
  state = reduce(state, { type: "LOAD_START" });
  state = reduce(state, { type: "LOAD_OK", loadMs: 800 });
  state = reduce(state, { type: "INIT_START" });
  state = reduce(state, { type: "INIT_OK", prefixTokens: 310, initMs: 40 });
  state = reduce(state, { type: "CALL_START" });
  state = reduce(state, { type: "CALL_OK", callMs: 90, serialized: false });
  state = reduce(state, { type: "CALL_START" });
  state = reduce(state, { type: "CALL_OK", callMs: 85, serialized: false });
  return state;
}

describe("the happy path", () => {
  it("reaches ready and allows completions", () => {
    const state = readyState();
    expect(state.phase).toBe("ready");
    expect(state.modelLoaded).toBe(true);
    expect(state.initialized).toBe(true);
    expect(state.prefixTokens).toBe(310);
    expect(state.requestCount).toBe(2);
    expect(canComplete(state)).toBe(true);
  });

  it("refuses completions before init", () => {
    let state = reduce(INITIAL_STATE, { type: "BIND_START" });
    state = reduce(state, { type: "BIND_OK", mainPid: 1000, routerPid: 1001, bindMs: 5 });
    state = reduce(state, { type: "LOAD_START" });
    state = reduce(state, { type: "LOAD_OK", loadMs: 700 });
    expect(state.phase).toBe("loaded");
    expect(canComplete(state)).toBe(false);
  });
});

describe("process death", () => {
  // The central invariant. The weights went with the process; anything that
  // still says otherwise is lying about the one property being tested.
  it("clears every model fact when the process dies", () => {
    const state = reduce(readyState(), { type: "DIED", reason: "binder died" });

    expect(state.phase).toBe("dead");
    expect(state.modelLoaded).toBe(false);
    expect(state.initialized).toBe(false);
    expect(state.prefixTokens).toBeNull();
    expect(state.requestCount).toBe(0);
    expect(state.routerPid).toBeNull();
    expect(canComplete(state)).toBe(false);
  });

  it("clears the same facts on a deliberate unbind", () => {
    const state = reduce(readyState(), { type: "UNBOUND" });
    expect(state.phase).toBe("unbound");
    expect(state.modelLoaded).toBe(false);
    expect(state.initialized).toBe(false);
    expect(state.prefixTokens).toBeNull();
  });

  it("keeps the reason so the screen can say what happened", () => {
    const state = reduce(readyState(), { type: "DIED", reason: "killed by main process" });
    expect(state.lastErrorCode).toBe("ERR_SERVICE_DIED");
    expect(state.lastErrorMessage).toBe("killed by main process");
  });

  // A rebind after a kill must not inherit the dead process's numbers. This is
  // the restart half of the crash/restart test, and the bug it guards against
  // would show up as a screen claiming a model is loaded in a process that has
  // not loaded one yet.
  it("does not carry stale model state into a rebind", () => {
    let state = reduce(readyState(), { type: "DIED", reason: "killed" });
    state = reduce(state, { type: "BIND_START" });
    state = reduce(state, { type: "BIND_OK", mainPid: 1000, routerPid: 2002, bindMs: 15 });

    expect(state.phase).toBe("bound");
    expect(state.routerPid).toBe(2002);
    expect(state.modelLoaded).toBe(false);
    expect(state.initialized).toBe(false);
    expect(state.requestCount).toBe(0);
  });
});

describe("failures that are not death", () => {
  it("keeps the weights loaded when init fails", () => {
    let state = reduce(INITIAL_STATE, { type: "BIND_START" });
    state = reduce(state, { type: "BIND_OK", mainPid: 1000, routerPid: 1001, bindMs: 5 });
    state = reduce(state, { type: "LOAD_START" });
    state = reduce(state, { type: "LOAD_OK", loadMs: 700 });
    state = reduce(state, { type: "INIT_START" });
    state = reduce(state, { type: "INIT_FAIL", code: "ERR_INIT", message: "prefix too long" });

    // needle_init failing does not unload anything, because nothing can.
    expect(state.phase).toBe("loaded");
    expect(state.modelLoaded).toBe(true);
    expect(state.initialized).toBe(false);
  });

  it("counts a failed completion as an attempt", () => {
    const state = reduce(reduce(readyState(), { type: "CALL_START" }), {
      type: "CALL_FAIL",
      code: "ERR_COMPLETE",
      message: "needle_complete failed",
    });

    // 20 successes out of 20 attempts when one failed is exactly the arithmetic
    // a feasibility report must not quietly do.
    expect(state.requestCount).toBe(3);
    expect(state.phase).toBe("ready");
    expect(state.lastErrorCode).toBe("ERR_COMPLETE");
  });

  it("returns a failed call to `loaded` when init never succeeded", () => {
    let state = reduce(INITIAL_STATE, { type: "BIND_START" });
    state = reduce(state, { type: "BIND_OK", mainPid: 1000, routerPid: 1001, bindMs: 5 });
    state = reduce(state, { type: "LOAD_START" });
    state = reduce(state, { type: "LOAD_OK", loadMs: 700 });
    state = reduce(state, { type: "CALL_START" });
    state = reduce(state, {
      type: "CALL_FAIL",
      code: "ERR_NOT_INITIALIZED",
      message: "call init first",
    });
    expect(state.phase).toBe("loaded");
  });
});

describe("reset", () => {
  it("clears turn state without claiming anything was unloaded", () => {
    const state = reduce(readyState(), { type: "RESET_OK" });
    expect(state.phase).toBe("ready");
    expect(state.modelLoaded).toBe(true);
    expect(state.initialized).toBe(true);
    expect(state.prefixTokens).toBe(310);
  });
});

describe("loading a second model", () => {
  it("invalidates the prefix built for the first", () => {
    let state = reduce(readyState(), { type: "LOAD_START" });
    state = reduce(state, { type: "LOAD_OK", loadMs: 900 });

    expect(state.modelLoaded).toBe(true);
    expect(state.initialized).toBe(false);
    expect(state.prefixTokens).toBeNull();
    expect(canComplete(state)).toBe(false);
  });
});

describe("serialization accounting", () => {
  it("counts only the calls that reported waiting", () => {
    let state = readyState();
    state = reduce(state, { type: "CALL_START" });
    state = reduce(state, { type: "CALL_OK", callMs: 100, serialized: true });
    state = reduce(state, { type: "CALL_START" });
    state = reduce(state, { type: "CALL_OK", callMs: 100, serialized: true });
    state = reduce(state, { type: "CALL_START" });
    state = reduce(state, { type: "CALL_OK", callMs: 100, serialized: false });

    expect(state.serializedCount).toBe(2);
    expect(state.requestCount).toBe(5);
  });
});

describe("process separation", () => {
  it("is true only when both pids are known and differ", () => {
    expect(isProcessSeparated(readyState())).toBe(true);
  });

  it("is false before a bind, when nothing is known", () => {
    expect(isProcessSeparated(INITIAL_STATE)).toBe(false);
  });

  // The failure this guards against is a manifest that lost its
  // android:process attribute: Needle would then run inside LODNARB's own
  // process and everything else would still look like it worked.
  it("is false when the router reports LODNARB's own pid", () => {
    let state = reduce(INITIAL_STATE, { type: "BIND_START" });
    state = reduce(state, { type: "BIND_OK", mainPid: 1000, routerPid: 1000, bindMs: 5 });
    expect(isProcessSeparated(state)).toBe(false);
  });
});

describe("a build without the router module", () => {
  it("is unavailable and stays that way", () => {
    const state = reduce(INITIAL_STATE, { type: "MODULE_ABSENT" });
    expect(state.phase).toBe("unavailable");
    expect(canComplete(state)).toBe(false);
  });
});
