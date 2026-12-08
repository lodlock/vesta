// The producer record's envelope and its presentation. Pure.

import type { ActionLifecycle } from "../action-wording";
import {
  messageProducerRows,
  parseMessageProducer,
  producerAddsToModelRows,
  producerAttributionNotice,
  producerCompactSegments,
  serializeMessageProducer,
  type MessageProducer,
} from "../message-producer";

const timer: MessageProducer = {
  v: 1,
  kind: "deterministic",
  layer: "scheduling",
  router: { invoked: false },
  action: { tool: "set_timer", status: "executed" },
  visible: "tool_receipt",
  startedAt: 1_000,
  finishedAt: 1_012,
};

const routed: MessageProducer = {
  v: 1,
  kind: "router",
  router: {
    invoked: true,
    backend: "functiongemma",
    backendLabel: "FunctionGemma",
    engine: "functiongemma",
    code: "OK",
    outcome: "act",
    proposedTool: "set_alarm",
    admitted: true,
    durationMs: 240,
    nativeMs: 180,
  },
  action: { tool: "set_alarm", status: "executed" },
  visible: "tool_receipt",
  startedAt: 0,
  finishedAt: 260,
};

const rowsOf = (p: MessageProducer, resolved?: ActionLifecycle) =>
  Object.fromEntries(messageProducerRows(p, resolved).map((r) => [r.label, r.value]));

describe("envelope", () => {
  it("round-trips", () => {
    expect(parseMessageProducer(serializeMessageProducer(timer))).toEqual(timer);
  });
  it.each([
    ["NULL", null],
    ["corrupt", "{nope"],
    ["unknown version", JSON.stringify({ ...timer, v: 2 })],
    ["unknown kind", JSON.stringify({ ...timer, kind: "tool" })],
    ["no router state", JSON.stringify({ ...timer, router: undefined })],
  ])("declines %s", (_name, raw) => {
    expect(parseMessageProducer(raw)).toBeNull();
  });
});

describe("a deterministic timer", () => {
  it("compact: names the layer and action, and says the router was not invoked", () => {
    expect(producerCompactSegments(timer)).toEqual({
      title: "Deterministic · scheduling parser",
      detail: "set_timer · completed · router not invoked",
    });
  });
  it("expanded: Source / Action / Router / Result", () => {
    expect(rowsOf(timer)).toEqual({
      Source: "Deterministic",
      Layer: "scheduling parser",
      Action: "set_timer",
      "Action status": "completed",
      Dispatch: "dispatched; completed",
      Result: "tool receipt",
      Router: "not invoked",
      "Turn duration": "12ms",
    });
  });
});

describe("a router-mediated action", () => {
  it("compact: the router backend, the action and the LODNARB-observed routing time", () => {
    expect(producerCompactSegments(routed)).toEqual({
      title: "Router · FunctionGemma",
      detail: "set_alarm · completed · routed in 240ms",
    });
  });
  it("expanded: the router facts it reported, and the tool receipt as the visible result", () => {
    const rows = rowsOf(routed);
    expect(rows).toMatchObject({
      Source: "Router",
      Action: "set_alarm",
      "Action status": "completed",
      Result: "tool receipt",
      Router: "handled the turn",
      "Router backend (selected)": "FunctionGemma",
      "Router engine": "functiongemma (host-reported)",
      "Router outcome": "act",
      "Router proposal": "set_alarm · admitted",
      "Routing (LODNARB-observed)": "240ms",
      "Router native": "180ms",
      "Router status": "OK",
    });
    // Not reported by the host → no row, never a 0.
    expect(rows).not.toHaveProperty("Router queued");
    expect(rows).not.toHaveProperty("Router round trip");
    // The artifact is not reported by the router host, so no row names one.
    expect(Object.keys(rows).some((k) => /artifact/i.test(k))).toBe(false);
  });
  it("a refused proposal reads as refused, with its kind", () => {
    const refused: MessageProducer = {
      ...routed,
      kind: "local_model",
      action: undefined,
      visible: "model_prose",
      router: { ...routed.router, outcome: "ask", admitted: false, refusal: "ungrounded" } as MessageProducer["router"],
    };
    const rows = rowsOf(refused);
    expect(rows["Router proposal"]).toBe("set_alarm · refused (ungrounded)");
    expect(rows.Router).toBe("escalated to the chat model (ask)");
    expect(rows).not.toHaveProperty("Action status");
  });
});

describe("a router call the host never answered (build 1104: unbound service)", () => {
  // The shape the orchestrator records for ERR_SERVICE_UNAVAILABLE: the selected backend is
  // known, the host named no engine and reported no timings.
  const unbound: MessageProducer = {
    v: 1,
    kind: "local_model",
    router: {
      invoked: true,
      backend: "functiongemma",
      backendLabel: "FunctionGemma",
      code: "ERR_SERVICE_UNAVAILABLE",
      outcome: "error",
      durationMs: 67,
    },
    visible: "model_prose",
    startedAt: 0,
    finishedAt: 900,
  };
  it("names the selected backend and says the engine was not reported", () => {
    const rows = rowsOf(unbound);
    expect(rows).toMatchObject({
      "Router backend (selected)": "FunctionGemma",
      "Router engine": "not reported by host",
      "Router outcome": "error",
      "Routing (LODNARB-observed)": "67ms",
      "Router status": "ERR_SERVICE_UNAVAILABLE",
      Router: "escalated to the chat model (error)",
    });
    // The selected backend's engine is never presented as host-observed.
    expect(Object.values(rows).some((v) => /host-reported/.test(v))).toBe(false);
    expect(rows).not.toHaveProperty("Router native");
    expect(rows).not.toHaveProperty("Router round trip");
    expect(rows).not.toHaveProperty("Router queued");
  });
});

describe("a proposal confirmed after the record was frozen", () => {
  const pending: MessageProducer = { ...timer, action: { tool: "set_alarm", status: "awaiting_confirmation" }, visible: "confirmation_card" };
  it("shows its outcome beside the frozen status, in the lifecycle vocabulary (BUGS #123)", () => {
    expect(rowsOf(pending)["Action status"]).toBe("awaiting confirmation");
    expect(rowsOf(pending)).not.toHaveProperty("After confirmation");
    expect(rowsOf(pending)["Dispatch"]).toBe("not dispatched yet");
    expect(rowsOf(pending, "completed")).toMatchObject({ "After confirmation": "completed", Dispatch: "dispatched after confirmation" });
    expect(rowsOf(pending, "failed")).toMatchObject({ "After confirmation": "failed", Dispatch: "dispatched after confirmation; did not complete" });
    expect(rowsOf(pending, "cancelled")).toMatchObject({ "After confirmation": "cancelled; nothing was done", Dispatch: "not dispatched; cancelled" });
  });
  it("compact: says what became of it, never 'awaiting' after an answer", () => {
    expect(producerCompactSegments(pending)?.detail).toBe("set_alarm · awaiting confirmation · router not invoked");
    expect(producerCompactSegments(pending, "completed")?.detail).toBe("set_alarm · completed · router not invoked");
    expect(producerCompactSegments(pending, "cancelled")?.detail).toBe("set_alarm · cancelled; nothing was done · router not invoked");
  });
  it("a hand-off action is dispatched, not completed", () => {
    const event: MessageProducer = { ...timer, action: { tool: "create_event", status: "executed" } };
    expect(rowsOf(event)["Action status"]).toBe("dispatched (handed to the app)");
  });
});

describe("model messages", () => {
  const plain: MessageProducer = { ...timer, kind: "local_model", layer: undefined, action: undefined, visible: "model_prose" };
  it("have no producer-only compact line; their generation line describes them", () => {
    expect(producerCompactSegments(plain)).toBeNull();
    expect(producerCompactSegments({ ...plain, kind: "remote_model" })).toBeNull();
  });
  it("gain expanded rows only when the router ran or an action was involved", () => {
    expect(producerAddsToModelRows(plain)).toBe(false);
    expect(producerAddsToModelRows({ ...plain, kind: "remote_model" })).toBe(false);
    expect(producerAddsToModelRows({ ...plain, router: routed.router })).toBe(true);
    expect(producerAddsToModelRows({ ...plain, action: { tool: "navigate_to", status: "refused" } })).toBe(true);
  });
});

// BUGS #118: whose sentence a model message shows, and what became of the action.
describe("attribution and dispatch outcome", () => {
  const base: MessageProducer = {
    v: 1,
    kind: "local_model",
    router: { invoked: false },
    visible: "lodnarb_text",
    startedAt: 0,
    finishedAt: 5,
  };

  it("names LODNARB as the author of a refusal of the model's proposal, with the basis", () => {
    expect(
      producerAttributionNotice({
        ...base,
        action: { tool: "set_alarm", status: "refused", refusal: { rule: "unrequested-action", basis: "no-request" } },
      }),
    ).toBe("Reply written by LODNARB: the model proposed set_alarm; refused (no-request), not dispatched");
    expect(
      producerAttributionNotice({
        ...base,
        action: { tool: "make_call", status: "refused", refusal: { rule: "ambiguous-contact" } },
      }),
    ).toBe("Reply written by LODNARB: the model proposed make_call; refused (ambiguous-contact), not dispatched");
    expect(producerAttributionNotice({ ...base, action: { tool: "set_alarm", status: "held_by_lock" } })).toMatch(
      /held by lock policy, not dispatched/,
    );
  });

  it("says nothing for the model's own prose, a tool receipt, or a deterministic/router message", () => {
    expect(producerAttributionNotice({ ...base, visible: "model_prose" })).toBeNull();
    expect(
      producerAttributionNotice({ ...base, visible: "tool_receipt", action: { tool: "set_timer", status: "executed" } }),
    ).toBeNull();
    expect(producerAttributionNotice({ ...base, kind: "deterministic" })).toBeNull();
    expect(producerAttributionNotice({ ...base, kind: "router" })).toBeNull();
  });

  it("rows carry the refusal rule, basis and that nothing was dispatched", () => {
    const rows = rowsOf({
      ...base,
      action: { tool: "set_alarm", status: "refused", refusal: { rule: "unrequested-action", basis: "withheld" } },
    });
    expect(rows["Refused by"]).toBe("LODNARB (unrequested-action)");
    expect(rows["Refusal basis"]).toBe("the message negated the request");
    expect(rows.Dispatch).toBe("not dispatched");
  });

  it("a permission denial is a dispatch failure, not a refusal", () => {
    const rows = rowsOf({
      ...base,
      visible: "tool_receipt",
      action: { tool: "set_reminder", status: "failed", failure: "permission_denied" },
    });
    expect(rows.Failure).toBe("permission denied");
    expect(rows.Dispatch).toBe("dispatched; did not complete");
    expect(rows["Refused by"]).toBeUndefined();
  });
});
