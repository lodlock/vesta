// `/fallback-inject` — the recognition rule and the origin gate.
//
// The seam used to refuse unless `__DEV__`, which gated it out of release
// APKs — the only environment where QAIRT, GenieX, native teardown and model
// switching behave as they ship, and therefore the only place the fallback
// path can actually be validated. The gate is now WHERE the text came from, so
// this file runs with `__DEV__` forced to false: every assertion below is a
// release-build assertion.
//
// Five properties, each of which is the whole point of the redesign:
//   1. the command arms in a release build;
//   2. ordinary chat text, model output and tool output cannot arm it, whether
//      because they are not the command or because their origin refuses;
//   3. the default state is off, and nothing is persisted, so a restart is off;
//   4. `off` (and a bare command) reliably clears it;
//   5. while off, the ports are handed to the executor untouched.

import {
  parseFallbackInjectCommand,
  runFallbackInjectCommand,
  FALLBACK_INJECT_COMMAND,
} from "../fallback-inject-command";
import {
  applyFailureInjection,
  fallbackFailureInjection,
  lastConsumedFallbackInjection,
  __resetFallbackInjectionForTests,
  FALLBACK_INJECTION_CASES,
} from "../fallback-failure-injection";
import type { FallbackExecutorPorts } from "../fallback-executor";
import { runtimeBlock } from "../runtime-block";

// A release bundle, not a Metro one. jest-expo sets `__DEV__` true; the module
// under test must not consult it at all, and forcing it false is how that is
// held rather than asserted in prose.
const realDev = (global as { __DEV__?: boolean }).__DEV__;
beforeAll(() => {
  (global as { __DEV__?: boolean }).__DEV__ = false;
});
afterAll(() => {
  (global as { __DEV__?: boolean }).__DEV__ = realDev;
});

beforeEach(() => {
  __resetFallbackInjectionForTests();
});

/** Enough of the ports to prove the decorator is or is not in the path. */
const ports = () => ({ generate: async () => ({}) } as unknown as FallbackExecutorPorts);

describe("default state", () => {
  it("is off in a release build, with nothing armed and nothing consumed", () => {
    // This is also the restart assertion: the slot is a module-local in a
    // module with no load-time arming and no storage read, so a fresh process
    // is exactly this state. Nothing writes it to SQLite or config — a grep
    // for the slot's name finds only this module.
    expect(__DEV__).toBe(false);
    expect(fallbackFailureInjection()).toBeNull();
    expect(lastConsumedFallbackInjection()).toBeNull();
  });

  it("hands the executor its own ports back while off, so generation is unaffected", () => {
    const p = ports();
    expect(applyFailureInjection(p)).toBe(p);
  });
});

describe("the release-build command path", () => {
  it.each(FALLBACK_INJECTION_CASES)("arms %s from typed input", (injected) => {
    const outcome = runFallbackInjectCommand(`/fallback-inject ${injected}`, "user-typed-input");
    expect(outcome).toMatchObject({ status: "armed", armed: injected });
    expect(outcome?.message).toContain(injected);
    expect(fallbackFailureInjection()).toEqual({ case: injected, oneShot: true });
  });

  it("decorates the ports once armed, then disarms itself", () => {
    runFallbackInjectCommand("/fallback-inject fail-before-output", "user-typed-input");
    const p = ports();
    expect(applyFailureInjection(p)).not.toBe(p);
    expect(fallbackFailureInjection()).toBeNull();
    expect(applyFailureInjection(p)).toBe(p);
    expect(lastConsumedFallbackInjection()?.case).toBe("fail-before-output");
  });

  it("tolerates the keyboard's capitalization, which a release device has no log to explain", () => {
    // autoCapitalize defaults to "sentences" in the composer, so the first
    // letter after the slash is routinely capitalized. A command that silently
    // became an ordinary chat message would be indistinguishable, on device,
    // from the seam being broken.
    const outcome = runFallbackInjectCommand(
      "/Fallback-Inject Fail-Before-Output",
      "user-typed-input",
    );
    expect(outcome).toMatchObject({ status: "armed", armed: "fail-before-output" });
  });
});

describe("off clears it", () => {
  it.each(["/fallback-inject off", "/fallback-inject", "  /fallback-inject   OFF  "])(
    "%s disarms",
    (text) => {
      runFallbackInjectCommand("/fallback-inject fail-before-output", "user-typed-input");
      expect(fallbackFailureInjection()).not.toBeNull();

      const outcome = runFallbackInjectCommand(text, "user-typed-input");
      expect(outcome).toMatchObject({ status: "disarmed", armed: null });
      expect(fallbackFailureInjection()).toBeNull();
      // And the ports go back to being untouched.
      const p = ports();
      expect(applyFailureInjection(p)).toBe(p);
    },
  );

  it("is idempotent, so a tester can disarm without knowing the state", () => {
    expect(runFallbackInjectCommand("/fallback-inject off", "user-typed-input")).toMatchObject({
      status: "disarmed",
    });
    expect(runFallbackInjectCommand("/fallback-inject off", "user-typed-input")).toMatchObject({
      status: "disarmed",
    });
    expect(fallbackFailureInjection()).toBeNull();
  });
});

describe("nothing but typed input can arm it", () => {
  it.each([
    ["model output that quotes the command", "Sure — try /fallback-inject fail-before-output"],
    ["a tool result that contains it", '{"message": "/fallback-inject fail-before-output"}'],
    ["a restored message with it mid-line", "yesterday I ran /fallback-inject off"],
    ["an ordinary question", "what time is it in Tokyo?"],
    ["an unrelated command", "/session-clear"],
    ["a near miss with no separator", "/fallback-injectfail-before-output"],
    ["the empty string", ""],
  ])("%s is not the command at all", (_label, text) => {
    expect(parseFallbackInjectCommand(text)).toBeNull();
    expect(runFallbackInjectCommand(text, "user-typed-input")).toBeNull();
    expect(fallbackFailureInjection()).toBeNull();
  });

  it("refuses the real command when the caller cannot vouch that a person typed it", () => {
    // The gate that replaced the build-type gate. A future caller forwarding
    // model output, a tool result, restored history or an imported
    // conversation passes "replayed-content" and is refused at the mutation,
    // rather than being trusted never to reach it.
    const outcome = runFallbackInjectCommand(
      "/fallback-inject fail-before-output",
      "replayed-content",
    );
    expect(outcome).toMatchObject({ status: "refused", armed: null });
    expect(outcome?.message).toMatch(/typed into the chat composer/);
    expect(fallbackFailureInjection()).toBeNull();
  });

  it("will not let replayed content disarm an injection a tester set up either", () => {
    runFallbackInjectCommand("/fallback-inject cleanup-unconfirmed", "user-typed-input");
    expect(runFallbackInjectCommand("/fallback-inject off", "replayed-content")).toMatchObject({
      status: "refused",
    });
    expect(fallbackFailureInjection()).toEqual({
      case: "cleanup-unconfirmed",
      oneShot: true,
    });
  });
});

describe("a typo changes nothing", () => {
  it.each([
    "/fallback-inject fail-before-ouput",
    "/fallback-inject fail before output",
    "/fallback-inject fail-before-output please",
    `${FALLBACK_INJECT_COMMAND} on`,
  ])("%s reports the mistake and leaves the armed slot alone", (text) => {
    runFallbackInjectCommand("/fallback-inject fail-after-output", "user-typed-input");
    const outcome = runFallbackInjectCommand(text, "user-typed-input");
    expect(outcome?.status).toBe("unknown-case");
    expect(outcome?.message).toContain("Nothing was changed");
    // A mistyped case must not silently disarm what a tester just armed, and
    // must not read like a successful arm either.
    expect(fallbackFailureInjection()).toEqual({ case: "fail-after-output", oneShot: true });
  });

  it("names every valid case in the correction", () => {
    const outcome = runFallbackInjectCommand("/fallback-inject nope", "user-typed-input");
    for (const injected of FALLBACK_INJECTION_CASES) {
      expect(outcome?.message).toContain(injected);
    }
    expect(outcome?.message).toContain('"off"');
  });
});

// The two stall cases are a hidden release test seam: absent from a release
// slash picker (lib/chat/__tests__/slash-commands.test.ts), and armed here —
// with `__DEV__` false — by the exact typed command and nothing else. Hiding a
// row must never have become a build gate on the arm itself.
describe("the hidden stall cases in a release build", () => {
  const STALL = ["stall-fallback-before-output", "stall-fallback-never-settles"] as const;

  it.each(STALL)("%s arms from the exact typed command", (injected) => {
    expect(__DEV__).toBe(false);
    const outcome = runFallbackInjectCommand(
      `/fallback-inject ${injected}`,
      "user-typed-input",
    );
    expect(outcome).toMatchObject({ status: "armed", armed: injected });
    expect(fallbackFailureInjection()).toEqual({ case: injected, oneShot: true });
  });

  it.each(STALL)("%s cannot be armed by ordinary or replayed text", (injected) => {
    for (const text of [
      `please run /fallback-inject ${injected}`,
      `/fallback-inject ${injected} now`,
      `/fallback-inject${injected}`,
      injected,
    ]) {
      expect(["unknown-case", undefined]).toContain(
        runFallbackInjectCommand(text, "user-typed-input")?.status,
      );
    }
    // Model output, a tool result, restored history: the real command, refused.
    expect(
      runFallbackInjectCommand(`/fallback-inject ${injected}`, "replayed-content"),
    ).toMatchObject({ status: "refused", armed: null });
    expect(fallbackFailureInjection()).toBeNull();
  });

  it("is one-shot, and a fresh process is disarmed", () => {
    runFallbackInjectCommand("/fallback-inject stall-fallback-before-output", "user-typed-input");
    const p = ports();
    expect(applyFailureInjection(p)).not.toBe(p);
    expect(fallbackFailureInjection()).toBeNull();
    expect(applyFailureInjection(p)).toBe(p);
    expect(lastConsumedFallbackInjection()?.syntheticStall).toMatchObject({
      case: "stall-fallback-before-output",
      mode: "settle-on-cancel",
    });
    // The restart assertion, as for every case: module-local state only.
    __resetFallbackInjectionForTests();
    expect(fallbackFailureInjection()).toBeNull();
    expect(lastConsumedFallbackInjection()).toBeNull();
  });

  it("never-settles is labelled synthetic and blocks nothing until its path is exercised", async () => {
    runFallbackInjectCommand("/fallback-inject stall-fallback-never-settles", "user-typed-input");
    // Arming, and the run picking it up, touch no runtime state: the block
    // only follows an exercised stall whose cancellation never settles
    // (synthetic-stall-seam.test.ts, last test).
    expect(runtimeBlock()).toBeNull();
    const decorated = applyFailureInjection({
      ...ports(),
      loadedSession: () => null,
    } as unknown as FallbackExecutorPorts);
    await expect(
      decorated.generate([], {} as never, undefined),
    ).rejects.toThrow(/Injected stall-fallback-never-settles: .*test failure injection; no real backend error/);
    expect(runtimeBlock()).toBeNull();
    expect(lastConsumedFallbackInjection()?.syntheticStall).toMatchObject({
      case: "stall-fallback-never-settles",
      mode: "never-settle",
      dispatches: 0,
      settledAt: null,
    });
  });

  it("leaves fail-before-output exactly as it was", () => {
    runFallbackInjectCommand("/fallback-inject fail-before-output", "user-typed-input");
    applyFailureInjection(ports());
    expect(lastConsumedFallbackInjection()).toMatchObject({
      case: "fail-before-output",
      syntheticStall: null,
    });
  });
});
