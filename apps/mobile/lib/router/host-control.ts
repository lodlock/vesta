// Host-control v1: what the `:router` process says it is running, read and compared.
//
// TWO VERSIONS, ON PURPOSE
//
// `ROUTER_PROTOCOL_VERSION` (3, `./protocol.ts`) is the INFERENCE protocol — what a
// completion carries and what a reply means. A router model's manifest pins it by
// equality, so moving it for a lifecycle change would make the deployed
// FunctionGemma r2e2 release incompatible over bytes the model never sees.
// Host control is the other interface: service instance, initialization
// generation, the artifact the service hashed, and the prompt and tool-surface
// digests it computed over the bytes it handed the engine. It has its own version
// and its own reader — the session coordinator — and the owner approved the split
// on 2026-10-31 (Phase 2A). The Kotlin side is
// `native/android-router/RouterHostControl.kt`.
//
// WHAT THE DIGESTS ARE EVIDENCE OF
//
// `evidence: "service-observed"`. The service computed every digest itself, over
// bytes it held; it never copies a caller's expected value into one. That says
// what the service GAVE the engine. It does not say what the engine rendered or
// executed internally — neither runtime reports that — and nothing here claims it.
//
// ABSENT, UNSUPPORTED AND MALFORMED ARE DIFFERENT ANSWERS
//
// A host that sends no `hostControl` is an older native build (an OTA'd bundle on an
// APK without Phase 2A); one that sends a different version speaks something this
// build cannot read; one that sends v1 with a field missing is a bug. All three
// refuse a session, with different reasons, and none of them falls back to the old
// bind/load/init sequence.

/** Mirrors `RouterHostControl.VERSION` in Kotlin. */
export const ROUTER_HOST_CONTROL_VERSION = 1;

/** The identity a host-control v1 `:router` reports, in status and in every envelope. */
export interface RouterHostControlIdentity {
  version: typeof ROUTER_HOST_CONTROL_VERSION;
  evidence: "service-observed";
  /** One per service instance. A recreation in the same process changes it; the pid does not. */
  instanceId: string;
  /** The `:router` process id, as that process reported it. */
  pid: number;
  /** Advances at the start of every host mutation, from any caller. */
  initGeneration: number;
  engine: string | null;
  modelPath: string | null;
  modelLoaded: boolean;
  /** The artifact as the SERVICE hashed it. Null when the resident load was not verified. */
  artifact: { sha256: string; sizeBytes: number } | null;
  initialized: boolean;
  /** SHA-256 the service computed over the prompt bytes it handed the engine. */
  systemPromptSha256: string | null;
  /** SHA-256 the service computed over the tool-surface bytes it handed the engine. */
  toolSurfaceSha256: string | null;
  /** True only after a successful atomic `prepareSession`; never after a developer load/init. */
  sessionPrepared: boolean;
  /** The service instance was destroyed; nothing it reports is current. */
  retired: boolean;
}

export type RouterHostControlRead =
  | { kind: "ok"; identity: RouterHostControlIdentity }
  | { kind: "absent" }
  | { kind: "unsupported"; version: unknown }
  | { kind: "malformed"; reason: string };

const HEX64 = /^[0-9a-f]{64}$/;

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function nullableHex(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && HEX64.test(value));
}

/** Reads a `hostControl` object off the wire. Never throws. */
export function readHostControl(raw: unknown): RouterHostControlRead {
  if (raw === undefined || raw === null) return { kind: "absent" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "malformed", reason: "hostControl is not an object" };
  }
  const r = raw as Record<string, unknown>;
  if (r.version !== ROUTER_HOST_CONTROL_VERSION) return { kind: "unsupported", version: r.version };
  const bad = (reason: string): RouterHostControlRead => ({ kind: "malformed", reason });

  if (r.evidence !== "service-observed") return bad("evidence is not service-observed");
  if (typeof r.instanceId !== "string" || r.instanceId.length === 0) return bad("instanceId is missing");
  if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) return bad("pid is missing");
  if (typeof r.initGeneration !== "number" || !Number.isInteger(r.initGeneration) || r.initGeneration < 0) {
    return bad("initGeneration is missing");
  }
  if (!nullableString(r.engine) || !nullableString(r.modelPath)) return bad("engine or modelPath is not a string");
  for (const flag of ["modelLoaded", "initialized", "sessionPrepared", "retired"] as const) {
    if (typeof r[flag] !== "boolean") return bad(`${flag} is not a boolean`);
  }
  if (!nullableHex(r.systemPromptSha256) || !nullableHex(r.toolSurfaceSha256)) {
    return bad("a contract digest is not 64 lowercase hex characters");
  }
  let artifact: RouterHostControlIdentity["artifact"] = null;
  if (r.artifact !== null) {
    const a = r.artifact as Record<string, unknown> | undefined;
    if (
      !a ||
      typeof a !== "object" ||
      typeof a.sha256 !== "string" ||
      !HEX64.test(a.sha256) ||
      typeof a.sizeBytes !== "number" ||
      !Number.isInteger(a.sizeBytes) ||
      a.sizeBytes < 0
    ) {
      return bad("artifact is not {sha256, sizeBytes}");
    }
    artifact = { sha256: a.sha256, sizeBytes: a.sizeBytes };
  }

  return {
    kind: "ok",
    identity: {
      version: ROUTER_HOST_CONTROL_VERSION,
      evidence: "service-observed",
      instanceId: r.instanceId,
      pid: r.pid,
      initGeneration: r.initGeneration,
      engine: r.engine as string | null,
      modelPath: r.modelPath as string | null,
      modelLoaded: r.modelLoaded as boolean,
      artifact,
      initialized: r.initialized as boolean,
      systemPromptSha256: r.systemPromptSha256 as string | null,
      toolSurfaceSha256: r.toolSurfaceSha256 as string | null,
      sessionPrepared: r.sessionPrepared as boolean,
      retired: r.retired as boolean,
    },
  };
}

/**
 * `{ execution }` for a transport record when the envelope carried a readable
 * identity, and nothing at all otherwise — so an absent identity is an absent key,
 * not an `undefined` one a reader has to know to ignore.
 */
export function executionField(raw: unknown): { execution?: RouterHostControlIdentity } {
  const read = readHostControl(raw);
  return read.kind === "ok" ? { execution: read.identity } : {};
}

/** Why a read could not supply an identity, in one line. */
export function hostControlProblem(read: RouterHostControlRead): string | null {
  switch (read.kind) {
    case "ok":
      return null;
    case "absent":
      return "the router host reported no host-control identity (a native build without host-control v1)";
    case "unsupported":
      return `the router host speaks host-control ${JSON.stringify(read.version)}; this build reads v${ROUTER_HOST_CONTROL_VERSION}`;
    case "malformed":
      return `the router host's host-control identity is unreadable: ${read.reason}`;
  }
}

/**
 * Is `observed` exactly the identity a session recorded?
 *
 * Every field that says WHICH initialization this is: the instance, the generation,
 * the process, the engine, the path, the verified artifact and both digests, plus
 * the state flags. Null when they agree, otherwise the first field that does not.
 */
export function executionIdentityMismatch(
  expected: RouterHostControlIdentity,
  observed: RouterHostControlIdentity,
): string | null {
  if (observed.retired) return "the router service instance was retired";
  if (observed.instanceId !== expected.instanceId) return "a different router service instance";
  if (observed.pid !== expected.pid) return "a different router process";
  if (observed.initGeneration !== expected.initGeneration) return "the router host was changed since it was prepared";
  if (observed.engine !== expected.engine) return "a different resident engine";
  if (observed.modelPath !== expected.modelPath) return "a different model path";
  if (
    observed.artifact?.sha256 !== expected.artifact?.sha256 ||
    observed.artifact?.sizeBytes !== expected.artifact?.sizeBytes
  ) {
    return "a different artifact digest";
  }
  if (observed.systemPromptSha256 !== expected.systemPromptSha256) return "a different system prompt digest";
  if (observed.toolSurfaceSha256 !== expected.toolSurfaceSha256) return "a different tool-surface digest";
  if (!observed.modelLoaded || !observed.initialized || !observed.sessionPrepared) {
    return "the router host is no longer a prepared session";
  }
  return null;
}

/** The request `prepareSession` takes. Field names are the Kotlin parser's. */
export interface RouterPrepareSessionRequest {
  hostControlVersion: typeof ROUTER_HOST_CONTROL_VERSION;
  /** Echoed by the host, so a reply cannot be mistaken for another attempt's. */
  requestId: string;
  engine: string;
  /** The verified slot's file, size and digest. */
  artifact: { path: string; sha256: string; sizeBytes: number };
  /** What this build supplies (`RouterHost.inferenceIdentity`). */
  contract: { systemPromptSha256: string; toolSurfaceSha256: string };
  /** What the model was built against (`manifest.inferenceContract`). */
  manifestContract: { systemPromptSha256: string; toolSurfaceSha256: string };
  /** The exact bytes to hand the engine. The host hashes them itself. */
  systemPrompt: string;
  toolsJson: string;
}
