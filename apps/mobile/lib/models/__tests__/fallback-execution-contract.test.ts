import { MAX_ATTEMPTS, fallbackConsent, fallbackFailureDecision, fallbackTransitionDecision, freshAttemptDecision,
  userSelectedTransitionDecision,
  type FallbackFailureClass, type FallbackRequest, type ExecutionTarget, type FreshAttemptEvidence,
  type FailedExecutionAttempt, type FallbackRunRecord, type OutputState } from "../fallback-execution-contract";
import { buildFallbackChoices, defaultFallbackProfile } from "../fallback-profile";
import type { PlannerInput } from "../execution-planner";
import { model, runtime } from "../../diagnostics/__tests__/execution-plan-fixtures";

function fixture() {
  const input: PlannerInput = { installed: [
    model("qairt", { backend: "qualcomm_npu", artifact: "qairt_context", targetSoc: "SM8850", quant: "w4a16" }),
    model("hifi", { backend: "geniex_llama_cpp", runtimeModelName: "local/hifi", displayName: "Qwen3-4B-Instruct-2507-fraQtl-HiFi-Q4_0" }),
    model("cpu", { displayName: "Qwen3-1.7B" }),
  ], requestedModelId: "qairt", device: { totalRamMb: 16384 }, npu: runtime().npu,
    llamaCpp: { available: true, reason: null }, geniexCompute: [
      { modelId: "hifi", computeUnit: "npu", status: "available", reason: "Exact pinned HTP0 test evidence" },
    ] };
  const choices = buildFallbackChoices(input);
  const requested: ExecutionTarget = { lane: "qairt", selection: choices.options.qairt[0].selection };
  const target: ExecutionTarget = { lane: "htp", selection: choices.options.htp[0].selection };
  const profile = defaultFallbackProfile(); profile.mode = "custom"; profile.custom.htp = target.selection;
  const request: FallbackRequest = { runId: "run-1", conversationId: "conversation-1", userMessageId: "message-1", requested, profile };
  const fresh: FreshAttemptEvidence = { runId: request.runId, attemptNumber: 2, target,
    checkedAt: "2026-10-04T12:00:00Z", input, payload: { status: "pass", reason: "Exact payload/registration verified" },
    session: { status: "pass", reason: "Execution ownership held; no dirty session" }, cancelled: false,
    resources: { status: "unknown", reason: "No live pressure measurement available" } };
  const failed: FailedExecutionAttempt = { number: 1, target: requested,
    consent: { required: false, status: "not-required", reason: "requested-plan" },
    fresh: { ...fresh, attemptNumber: 1, target: requested }, output: "none", result: "failed",
    failure: { kind: "native-load-failed", reason: "native model load error", nativeCode: "LOAD_ERROR" },
    cleanup: { status: "confirmed-clean", reason: "Work settled; failed session released and slot empty" } };
  const approval = { runId: request.runId, target };
  return { input, target, requested, request, fresh, failed, approval };
}

const eligible: FallbackFailureClass[] = ["backend-unavailable", "native-load-failed", "compatibility-refused",
  "resource-exhausted", "compute-unavailable", "generation-failed-before-output"];
const terminal: FallbackFailureClass[] = ["generation-failed-after-output", "user-cancelled", "malformed-output",
  "request-invalid", "policy-guard-refused", "unknown"];
// Exhaustive by construction: a new class added to the union without a
// decision about its eligibility fails to compile here rather than inheriting
// the switch's default silently. `Record` needs every key, so the keys are the
// two lists above and the compiler checks they cover the union.
const _everyClassHasAVerdict: Record<FallbackFailureClass, true> = Object.fromEntries(
  [...eligible, ...terminal].map((kind) => [kind, true]),
) as Record<FallbackFailureClass, true>;
it("gives every failure class in the union exactly one verdict", () => {
  expect(new Set([...eligible, ...terminal]).size).toBe(eligible.length + terminal.length);
  expect(Object.keys(_everyClassHasAVerdict).length).toBe(eligible.length + terminal.length);
});
it.each(eligible)("allows infrastructure failure %s only with confirmed zero output", (kind) => {
  expect(fallbackFailureDecision({ kind, reason: "original reason" }, "none")).toEqual({ allowed: true });
});
it.each(terminal)("stops %s even if no tokens are reported", (kind) => {
  expect(fallbackFailureDecision({ kind, reason: "original reason" }, "none").allowed).toBe(false);
});
it.each(["partial", "complete", "unknown"] as OutputState[])("stops every failure when output is %s", (output) => {
  for (const kind of [...eligible, ...terminal]) expect(fallbackFailureDecision({ kind, reason: "error" }, output).allowed).toBe(false);
});

it("requires per-target consent, bound to this run, including changes of compute on the same model", () => {
  const { request, target, requested, approval } = fixture();
  expect(fallbackConsent(request, requested)).toEqual({ required: false, status: "not-required", reason: "requested-plan" });
  expect(fallbackConsent(request, target)).toEqual({ required: true, status: "pending" });
  expect(fallbackConsent(request, target, approval)).toMatchObject({ required: true, status: "approved", runId: request.runId, target });
  expect(fallbackConsent(request, target, { ...approval, runId: "other" }).status).toBe("pending");
  expect(fallbackConsent(request, target, { ...approval, target: requested }).status).toBe("pending");
  const differentUnit: ExecutionTarget = { lane: "cpu", selection: { ...target.selection, computeUnit: "cpu" } };
  expect(fallbackConsent(request, differentUnit, approval).status).toBe("pending");
  request.profile.askBeforeFallback = false;
  expect(fallbackConsent(request, target)).toEqual({ required: false, status: "not-required", reason: "automatic-policy" });
});

it("permits a checked custom HiFi target without ranking it as equivalent or altering the input", () => {
  const { request, target, fresh, failed, approval } = fixture();
  const before = JSON.stringify({ request, fresh, failed, approval });
  expect(buildFallbackChoices(fresh.input).recommended.htp).toBeNull();
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false)).toEqual({ allowed: true });
  expect(JSON.stringify({ request, fresh, failed, approval })).toBe(before);
});

it("runs an experimental GPU preference that the user chose", () => {
  const { request, fresh, failed } = fixture();
  const option = buildFallbackChoices(fresh.input).options.gpu[0];
  expect(option.capability).toBe("EXPERIMENTAL");
  const target: ExecutionTarget = { lane: "gpu", selection: option.selection };
  request.profile.custom.gpu = target.selection;
  expect(fallbackTransitionDecision(request, target, [failed], { ...fresh, target }, { runId: request.runId, target }, false).allowed).toBe(true);
});

it("uses the existing recommendation and honours None instead of finding a substitute", () => {
  const { request, target, fresh, failed, approval } = fixture();
  request.profile.mode = "recommended";
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false).allowed).toBe(false);
  const cpu: ExecutionTarget = { lane: "cpu", selection: buildFallbackChoices(fresh.input).recommended.cpu! };
  expect(fallbackTransitionDecision(request, cpu, [failed], { ...fresh, target: cpu }, { ...approval, target: cpu }, false).allowed).toBe(true);
  request.profile.mode = "custom"; request.profile.custom.htp = null;
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false).allowed).toBe(false);
});

it.each(["not tested here", "impractical"])("runs what the user put into the list although it is %s", (kind) => {
  const { request, target, fresh, failed, approval } = fixture();
  if (kind === "impractical") fresh.input.installed.find((m) => m.id === "hifi")!.minRamMb = 65536;
  else fresh.input.geniexCompute = [];
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false).allowed).toBe(true);
  expect(buildFallbackChoices(fresh.input).options.htp.find((o) => o.selection.model.id === "hifi")).toMatchObject(
    { recommended: false, risk: expect.any(String) });
  request.profile.mode = "recommended";
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false).allowed).toBe(false);
});

it.each(["removed", "not-ready", "provenance", "runtime", "payload", "payload-unknown", "resources"])(
  "rechecks and refuses fresh %s drift without replacing a saved choice", (kind) => {
    const { request, target, fresh, failed, approval } = fixture();
    const row = fresh.input.installed.find((m) => m.id === "hifi")!;
    if (kind === "removed") fresh.input.installed = fresh.input.installed.filter((m) => m.id !== "hifi");
    if (kind === "not-ready") row.state = "error";
    if (kind === "provenance") row.filePath = "/replacement.gguf";
    if (kind === "runtime") fresh.input.npu = { ...fresh.input.npu, available: false };
    if (kind === "payload") fresh.payload = { status: "refused", reason: "Missing file" };
    if (kind === "payload-unknown") fresh.payload = { status: "unknown", reason: "Read failed" };
    if (kind === "resources") fresh.resources = { status: "refused", reason: "Current backend memory pressure" };
    const saved = JSON.stringify(request.profile);
    expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false).allowed).toBe(false);
    expect(JSON.stringify(request.profile)).toBe(saved);
  });

it.each(["run", "attempt", "target", "request", "timestamp", "lane", "session", "cancelled"])("rejects invalid fresh %s evidence", (kind) => {
  const { request, target, fresh, requested } = fixture();
  if (kind === "run") fresh.runId = "other";
  if (kind === "attempt") fresh.attemptNumber = 1;
  if (kind === "target") fresh.target = requested;
  if (kind === "request") fresh.input.requestedModelId = "cpu";
  if (kind === "timestamp") fresh.checkedAt = "";
  if (kind === "lane") target.lane = "gpu";
  if (kind === "session") fresh.session = { status: "unknown", reason: "Native ownership unconfirmed" };
  if (kind === "cancelled") fresh.cancelled = true;
  expect(freshAttemptDecision(request, target, 2, fresh).allowed).toBe(false);
});

it.each(["failed", "unknown"] as const)("blocks new sessions when cleanup is %s", (status) => {
  const { request, target, fresh, failed, approval } = fixture();
  failed.cleanup = { status, reason: "Native slot may still be live" };
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false).allowed).toBe(false);
});

it("preserves cancellation and stops unapproved, partial, repeated or invalid attempt sequences", () => {
  const { request, target, fresh, failed, approval, requested } = fixture();
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, true).allowed).toBe(false);
  expect(fallbackTransitionDecision(request, target, [failed], fresh, null, false).allowed).toBe(false);
  expect(fallbackTransitionDecision(request, target, [], fresh, approval, false).allowed).toBe(false);
  expect(fallbackTransitionDecision(request, requested, [failed], { ...fresh, target: requested }, null, false).allowed).toBe(false);
  expect(fallbackTransitionDecision(request, target, [{ ...failed, number: 2 }], fresh, approval, false).allowed).toBe(false);
  expect(fallbackTransitionDecision(request, target, [{ ...failed, output: "partial" }], fresh, approval, false).allowed).toBe(false);
  request.profile.askBeforeFallback = false;
  expect(fallbackTransitionDecision(request, target, [failed], fresh, null, false).allowed).toBe(true);
  failed.failure = { kind: "user-cancelled", reason: "Cancel requested" };
  expect(fallbackTransitionDecision(request, target, [failed], fresh, null, false).allowed).toBe(false);
});

it("requires positive resource recovery after OOM, even with consent", () => {
  const { request, target, fresh, failed, approval } = fixture();
  failed.failure = { kind: "resource-exhausted", reason: "OOM" };
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false).allowed).toBe(false);
  fresh.resources = { status: "pass", reason: "Fresh backend pressure check permits candidate after release" };
  expect(fallbackTransitionDecision(request, target, [failed], fresh, approval, false).allowed).toBe(true);
});

it("allows another model in the same lane, never the same target twice, and caps a run", () => {
  const { request, target, fresh, failed, approval } = fixture();
  const changed: FailedExecutionAttempt = { ...failed, number: 2,
    target: { ...target, selection: { ...target.selection, model: { ...target.selection.model, id: "old-recommendation" } } } };
  expect(fallbackTransitionDecision(request, target, [failed, changed], { ...fresh, attemptNumber: 3 }, approval, false).allowed).toBe(true);
  const same: FailedExecutionAttempt = { ...failed, number: 2, target };
  expect(fallbackTransitionDecision(request, target, [failed, same], { ...fresh, attemptNumber: 3 }, approval, false).allowed).toBe(false);
  const attempts = [failed, ...Array.from({ length: MAX_ATTEMPTS - 1 }, () => "cpu" as const).map((lane, i) => ({ ...failed, number: i + 2,
    target: { ...target, lane, selection: { ...target.selection, model: { ...target.selection.model, id: `attempt-${i}` } } } }))];
  expect(fallbackTransitionDecision(request, target, attempts, { ...fresh, attemptNumber: MAX_ATTEMPTS + 1 }, approval, false).allowed).toBe(false);
});

it("records original QAIRT request, load failure, approved HiFi/HTP success and terminal refusal provenance", () => {
  const { request, target, fresh, failed, approval } = fixture();
  const consent = fallbackConsent(request, target, approval);
  if (consent.status !== "approved") throw new Error("fixture approval failed");
  const record: FallbackRunRecord = { request, attempts: [failed,
    { number: 2, target, consent, fresh, output: "complete", result: "success" }],
    outcome: { status: "success", attemptNumber: 2, final: target } };
  const restored: FallbackRunRecord = JSON.parse(JSON.stringify(record));
  expect(restored.request).toMatchObject({ userMessageId: "message-1", requested: { lane: "qairt",
    selection: { model: { backend: "qualcomm_npu", quant: "w4a16", targetSoc: "SM8850" } } } });
  expect(restored.attempts[0]).toMatchObject({ failure: { kind: "native-load-failed", nativeCode: "LOAD_ERROR", reason: "native model load error" } });
  expect(restored.attempts[1]).toMatchObject({ consent: { required: true, status: "approved" }, result: "success",
    target: { lane: "htp", selection: { computeUnit: "npu", model: { runtimeModelName: "local/hifi" } } } });
  expect(restored.outcome).toEqual({ status: "success", attemptNumber: 2, final: target });
  record.outcome = { status: "terminal", reason: "consent-declined", detail: "User declined proposed switch",
    proposed: { target, consent: { required: true, status: "declined" } } };
  expect(record.outcome.proposed?.consent.status).toBe("declined");
  expect(fallbackTransitionDecision(request, target, record.attempts, { ...fresh, attemptNumber: 3 }, approval, false).allowed).toBe(false);
});

describe("a target the USER named at the confirmation", () => {
  // The cpu row is not the profile's choice for its lane, which is exactly
  // what the profile gate refuses and the user-selected gate admits — and only
  // with the user's approval of THAT target for THIS run.
  function cpuCase() {
    const f = fixture();
    const choices = buildFallbackChoices(f.input);
    const cpu: ExecutionTarget = { lane: "cpu", selection: choices.options.cpu.find((o) => o.selection.model.id === "cpu")!.selection };
    return { ...f, cpu, fresh: { ...f.fresh, target: cpu } };
  }

  it("is refused by the profile gate and admitted by the user-selected gate with exact approval", () => {
    const { request, cpu, failed, fresh } = cpuCase();
    request.profile.custom.cpu = null;
    const approval = { runId: request.runId, target: cpu };
    expect(fallbackTransitionDecision(request, cpu, [failed], fresh, approval, false).allowed).toBe(false);
    expect(userSelectedTransitionDecision(request, cpu, [failed], fresh, approval, false)).toEqual({ allowed: true });
  });

  it("requires approval of this exact target for this run, whatever askBeforeFallback says", () => {
    const { request, cpu, failed, fresh, target } = cpuCase();
    request.profile.askBeforeFallback = false;
    expect(userSelectedTransitionDecision(request, cpu, [failed], fresh, null, false).allowed).toBe(false);
    expect(userSelectedTransitionDecision(request, cpu, [failed], fresh, { runId: "other", target: cpu }, false).allowed).toBe(false);
    expect(userSelectedTransitionDecision(request, cpu, [failed], fresh, { runId: request.runId, target }, false).allowed).toBe(false);
  });

  it("keeps every other precondition: cancellation, output, cleanup, repeats, fresh admission", () => {
    const { request, cpu, failed, fresh, requested } = cpuCase();
    const approval = { runId: request.runId, target: cpu };
    expect(userSelectedTransitionDecision(request, cpu, [failed], fresh, approval, true).allowed).toBe(false);
    expect(userSelectedTransitionDecision(request, cpu, [{ ...failed, output: "partial" }], fresh, approval, false).allowed).toBe(false);
    expect(userSelectedTransitionDecision(request, cpu, [{ ...failed, cleanup: { status: "unknown", reason: "x" } }], fresh, approval, false).allowed).toBe(false);
    expect(userSelectedTransitionDecision(request, requested, [failed], { ...fresh, target: requested },
      { runId: request.runId, target: requested }, false).allowed).toBe(false);
    expect(userSelectedTransitionDecision(request, cpu, [failed], { ...fresh, payload: { status: "refused", reason: "gone" } },
      approval, false).allowed).toBe(false);
  });
});
