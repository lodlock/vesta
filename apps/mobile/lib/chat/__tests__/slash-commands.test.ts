// The composer's slash-command picker rule.
//
// Two properties matter more than the completions themselves. The picker must
// never offer a row the recognizer would then reject — so the command name and
// the case list come from the recognizer's own module, and the tests below
// check the two agree. And tapping a row must only rewrite the composer: the
// picker is not a second way into `submitUserInput`, because that function's
// `"user-typed-input"` claim holds at exactly one call site.

import {
  SLASH_COMMANDS,
  availableSlashCommands,
  completeSlashParameter,
  insertSlashCommand,
  slashPickerState,
} from "../slash-commands";
import {
  parseFallbackInjectCommand,
  FALLBACK_INJECT_COMMAND,
} from "../../llm/fallback-inject-command";
import { FALLBACK_INJECTION_CASES } from "../../llm/fallback-failure-injection";
import { FALLBACK_RETRY_PRIMARY_COMMAND } from "../../llm/fallback-retry-primary";

const inject = SLASH_COMMANDS.find((c) => c.name === FALLBACK_INJECT_COMMAND)!;

describe("the catalog", () => {
  it("offers /fallback-inject in every build, with every case and off", () => {
    expect(availableSlashCommands(false).map((c) => c.name)).toContain(
      FALLBACK_INJECT_COMMAND,
    );
    expect(inject.devOnly).toBe(false);
    expect(inject.parameters.map((p) => p.value)).toEqual([
      ...FALLBACK_INJECTION_CASES,
      "off",
    ]);
    // The three the brief named explicitly.
    for (const value of ["fail-before-output", "cleanup-unconfirmed", "off"]) {
      expect(inject.parameters.some((p) => p.value === value)).toBe(true);
    }
  });

  it("hides the commands a release bundle does not honour, and only those", () => {
    const release = availableSlashCommands(false).map((c) => c.name);
    expect(release).not.toContain("/benchmark-prefill");
    expect(release).not.toContain("/session-clear");
    const dev = availableSlashCommands(true).map((c) => c.name);
    expect(dev).toContain("/benchmark-prefill");
    expect(dev).toContain("/session-clear");
  });

  it("offers the two stall cases in a dev bundle and hides them from a release picker", () => {
    // A hidden release test seam: advertised only under __DEV__, and still
    // recognized when typed exactly in a release build (the recognizer takes
    // no build flag at all — see fallback-inject-command.test.ts).
    const stall = ["stall-fallback-before-output", "stall-fallback-never-settles"];
    const values = (dev: boolean) =>
      availableSlashCommands(dev)
        .find((c) => c.name === FALLBACK_INJECT_COMMAND)!
        .parameters.map((p) => p.value);

    expect(values(true)).toEqual(expect.arrayContaining(stall));
    for (const value of stall) expect(values(false)).not.toContain(value);
    // Every established case keeps its release row, in the same order.
    expect(values(false)).toEqual([
      ...FALLBACK_INJECTION_CASES.filter((c) => !stall.includes(c)),
      "off",
    ]);
    expect(values(true)).toEqual([...FALLBACK_INJECTION_CASES, "off"]);
    for (const value of stall) {
      expect(parseFallbackInjectCommand(`${FALLBACK_INJECT_COMMAND} ${value}`)).toEqual({
        kind: "arm",
        case: value,
      });
    }
  });

  it("never offers a stall row while composing in a release bundle", () => {
    const rows = (text: string, dev: boolean) => {
      const state = slashPickerState(text, dev);
      return state.kind === "parameters" ? state.matches.map((p) => p.value) : [];
    };
    expect(rows(`${FALLBACK_INJECT_COMMAND} `, false).some((v) => v.startsWith("stall-"))).toBe(
      false,
    );
    expect(rows(`${FALLBACK_INJECT_COMMAND} stall`, false)).toEqual([]);
    expect(rows(`${FALLBACK_INJECT_COMMAND} stall`, true)).toEqual([
      "stall-fallback-before-output",
      "stall-fallback-never-settles",
    ]);
  });

  it("offers nothing the recognizer rejects", () => {
    // The one invariant that cannot be allowed to drift: every row this picker
    // can produce must parse as the command it claims to be.
    for (const parameter of inject.parameters) {
      const text = completeSlashParameter(inject, parameter);
      const parsed = parseFallbackInjectCommand(text);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe(parameter.value === "off" ? "disarm" : "arm");
    }
    expect(parseFallbackInjectCommand(insertSlashCommand(inject))).toEqual({
      kind: "disarm",
    });
  });

  it("describes every injection case, so no row is an unexplained token", () => {
    for (const parameter of inject.parameters) {
      expect(parameter.description.length).toBeGreaterThan(10);
    }
  });
});

describe("when the picker opens", () => {
  it("is hidden for ordinary text", () => {
    for (const text of ["", "hello", " /fallback-inject", "set an alarm for 7/8"]) {
      expect(slashPickerState(text, true).kind).toBe("hidden");
    }
  });

  it("offers every command on the first slash", () => {
    const state = slashPickerState("/", true);
    expect(state.kind).toBe("commands");
    if (state.kind !== "commands") throw new Error("unreachable");
    expect(state.matches).toHaveLength(SLASH_COMMANDS.length);
  });

  it("narrows by prefix as the name is typed", () => {
    const state = slashPickerState("/fallback-i", true);
    if (state.kind !== "commands") throw new Error("expected commands");
    expect(state.matches.map((c) => c.name)).toEqual([FALLBACK_INJECT_COMMAND]);
  });

  // Two commands share `/fallback-`, which is why the narrowing test above
  // uses a longer prefix. A shared prefix must offer BOTH rather than guess:
  // the two do opposite things, and one of them loads a multi-gigabyte model.
  it("offers every command a shared prefix could still become", () => {
    const state = slashPickerState("/fallback-", true);
    if (state.kind !== "commands") throw new Error("expected commands");
    expect(state.matches.map((c) => c.name)).toEqual([
      FALLBACK_INJECT_COMMAND,
      FALLBACK_RETRY_PRIMARY_COMMAND,
    ]);
  });

  it("is case-insensitive, because the keyboard capitalizes the first letter", () => {
    const state = slashPickerState("/Fallback-R", true);
    if (state.kind !== "commands") throw new Error("expected commands");
    expect(state.matches.map((c) => c.name)).toEqual([FALLBACK_RETRY_PRIMARY_COMMAND]);
  });

  // A complete name with nothing after it stays shown as its one matching row,
  // confirming the choice — the same behaviour as a fully typed argument. It
  // closes once a space says the user has moved past the name, because this
  // command has no arguments to offer there.
  it("confirms the retry command's name, then closes past it", () => {
    const typed = slashPickerState(FALLBACK_RETRY_PRIMARY_COMMAND, true);
    if (typed.kind !== "commands") throw new Error("expected commands");
    expect(typed.matches.map((c) => c.name)).toEqual([FALLBACK_RETRY_PRIMARY_COMMAND]);
    expect(slashPickerState(`${FALLBACK_RETRY_PRIMARY_COMMAND} `, true).kind).toBe("hidden");
  });

  it("offers the retry command in a release bundle", () => {
    expect(availableSlashCommands(false).map((c) => c.name)).toContain(
      FALLBACK_RETRY_PRIMARY_COMMAND,
    );
  });

  it("closes for a prefix no command can become", () => {
    expect(slashPickerState("/zzz", true).kind).toBe("hidden");
  });

  it("closes for a dev-only command in a release bundle", () => {
    expect(slashPickerState("/session-clear ", false).kind).toBe("hidden");
  });

  it("is hidden for a composer holding more than one line", () => {
    // A slash at the start of a paragraph is punctuation, not a command.
    expect(slashPickerState("/fall\nback", true).kind).toBe("hidden");
  });
});

describe("the parameter rows", () => {
  it("appear once the command name is complete", () => {
    const state = slashPickerState(`${FALLBACK_INJECT_COMMAND} `, true);
    if (state.kind !== "parameters") throw new Error("expected parameters");
    expect(state.command.name).toBe(FALLBACK_INJECT_COMMAND);
    expect(state.matches).toHaveLength(inject.parameters.length);
  });

  it("narrow by prefix, and still show the one match for a complete argument", () => {
    const narrowed = slashPickerState(`${FALLBACK_INJECT_COMMAND} fail-b`, true);
    if (narrowed.kind !== "parameters") throw new Error("expected parameters");
    expect(narrowed.matches.map((p) => p.value)).toEqual(["fail-before-output"]);

    const complete = slashPickerState(`${FALLBACK_INJECT_COMMAND} off`, true);
    if (complete.kind !== "parameters") throw new Error("expected parameters");
    expect(complete.matches.map((p) => p.value)).toEqual(["off"]);
  });

  it("close for an argument no case can become, and for a second argument", () => {
    expect(slashPickerState(`${FALLBACK_INJECT_COMMAND} zzz`, true).kind).toBe("hidden");
    // Two arguments is not a shape any command has, and the recognizer rejects
    // it too — so there is nothing to complete.
    expect(slashPickerState(`${FALLBACK_INJECT_COMMAND} off now`, true).kind).toBe(
      "hidden",
    );
  });

  it("never open for a command that takes no argument", () => {
    expect(slashPickerState("/session-clear ", true).kind).toBe("hidden");
  });
});

describe("what a tap inserts", () => {
  it("leaves a trailing space after a command that has arguments, so the rows follow", () => {
    const text = insertSlashCommand(inject);
    expect(text).toBe(`${FALLBACK_INJECT_COMMAND} `);
    // The insertion and the next picker state are the same string: one rule.
    expect(slashPickerState(text, true).kind).toBe("parameters");
  });

  it("inserts an argument-free command exactly, with no trailing space", () => {
    const clear = SLASH_COMMANDS.find((c) => c.name === "/session-clear")!;
    expect(insertSlashCommand(clear)).toBe("/session-clear");
  });

  it("completes the whole line, which is still not sent", () => {
    const parameter = inject.parameters.find((p) => p.value === "cleanup-unconfirmed")!;
    expect(completeSlashParameter(inject, parameter)).toBe(
      `${FALLBACK_INJECT_COMMAND} cleanup-unconfirmed`,
    );
  });
});
