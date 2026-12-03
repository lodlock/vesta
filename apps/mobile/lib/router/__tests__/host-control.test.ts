// Reading and comparing a host-control v1 identity. Pure: no host, no device.

import {
  ROUTER_HOST_CONTROL_VERSION,
  executionField,
  executionIdentityMismatch,
  hostControlProblem,
  readHostControl,
  type RouterHostControlIdentity,
} from "../host-control";

const IDENTITY: RouterHostControlIdentity = {
  version: 1,
  evidence: "service-observed",
  instanceId: "0f2c-instance",
  pid: 4100,
  initGeneration: 3,
  engine: "functiongemma",
  modelPath: "/data/user/0/com.postcog.lodnarb/files/router/functiongemma/models/0.1.0-exp.1/vesta-router-0.1.0-exp.1.litertlm",
  modelLoaded: true,
  artifact: { sha256: "a".repeat(64), sizeBytes: 285577392 },
  initialized: true,
  systemPromptSha256: "b".repeat(64),
  toolSurfaceSha256: "c".repeat(64),
  sessionPrepared: true,
  retired: false,
};

/** The identity as Kotlin's `toJson()` writes it. */
const wire = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...IDENTITY, ...over });

describe("readHostControl", () => {
  it("reads a v1 identity exactly", () => {
    expect(readHostControl(wire())).toEqual({ kind: "ok", identity: IDENTITY });
  });

  it("reads an unverified, uninitialized host as such", () => {
    const read = readHostControl(
      wire({ artifact: null, initialized: false, systemPromptSha256: null, toolSurfaceSha256: null, sessionPrepared: false }),
    );
    expect(read).toMatchObject({ kind: "ok", identity: { artifact: null, initialized: false } });
  });

  it("tells absent, unsupported and malformed apart", () => {
    expect(readHostControl(undefined)).toEqual({ kind: "absent" });
    expect(readHostControl(null)).toEqual({ kind: "absent" });
    expect(readHostControl(wire({ version: 2 }))).toEqual({ kind: "unsupported", version: 2 });
    expect(readHostControl(wire({ version: "1" }))).toEqual({ kind: "unsupported", version: "1" });
    expect(readHostControl("nope")).toMatchObject({ kind: "malformed" });
  });

  it.each([
    ["no instance", { instanceId: "" }],
    ["no pid", { pid: 0 }],
    ["a fractional generation", { initGeneration: 1.5 }],
    ["a negative generation", { initGeneration: -1 }],
    ["a caller-asserted evidence class", { evidence: "caller-declared" }],
    ["an uppercase digest", { systemPromptSha256: "B".repeat(64) }],
    ["a short digest", { toolSurfaceSha256: "c".repeat(63) }],
    ["a non-boolean flag", { sessionPrepared: "yes" }],
    ["an artifact without a size", { artifact: { sha256: "a".repeat(64) } }],
    ["an artifact with a bad digest", { artifact: { sha256: "zz", sizeBytes: 1 } }],
  ])("refuses %s as malformed", (_label, over) => {
    expect(readHostControl(wire(over))).toMatchObject({ kind: "malformed" });
  });

  it("says why, per kind", () => {
    expect(hostControlProblem({ kind: "ok", identity: IDENTITY })).toBeNull();
    expect(hostControlProblem({ kind: "absent" })).toMatch(/no host-control identity/);
    expect(hostControlProblem({ kind: "unsupported", version: 9 })).toMatch(`v${ROUTER_HOST_CONTROL_VERSION}`);
    expect(hostControlProblem({ kind: "malformed", reason: "x" })).toMatch(/unreadable: x/);
  });

  it("puts an identity on a transport only when there is a readable one", () => {
    expect(executionField(wire())).toEqual({ execution: IDENTITY });
    expect(executionField(undefined)).toEqual({});
    expect(executionField(wire({ version: 2 }))).toEqual({});
    expect("execution" in executionField(wire({ pid: -1 }))).toBe(false);
  });
});

describe("executionIdentityMismatch", () => {
  it("accepts the identical identity", () => {
    expect(executionIdentityMismatch(IDENTITY, { ...IDENTITY })).toBeNull();
  });

  it.each([
    ["the instance", { instanceId: "other" }, /instance/],
    ["the pid", { pid: 4200 }, /process/],
    ["the generation", { initGeneration: 4 }, /changed since/],
    ["the engine", { engine: "needle" }, /engine/],
    ["the path", { modelPath: "/elsewhere" }, /path/],
    ["the artifact digest", { artifact: { sha256: "d".repeat(64), sizeBytes: 285577392 } }, /artifact/],
    ["the artifact size", { artifact: { sha256: "a".repeat(64), sizeBytes: 1 } }, /artifact/],
    ["an unverified artifact", { artifact: null }, /artifact/],
    ["the prompt digest", { systemPromptSha256: "e".repeat(64) }, /system prompt/],
    ["the tool digest", { toolSurfaceSha256: "e".repeat(64) }, /tool-surface/],
    ["a lost initialization", { initialized: false }, /no longer a prepared/],
    ["a developer init", { sessionPrepared: false }, /no longer a prepared/],
    ["a retired instance", { retired: true }, /retired/],
  ])("refuses a change of %s", (_label, over, why) => {
    expect(executionIdentityMismatch(IDENTITY, { ...IDENTITY, ...over } as RouterHostControlIdentity)).toMatch(why);
  });
});
