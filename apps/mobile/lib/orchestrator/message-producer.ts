// What PRODUCED one assistant message: which layer handled the turn, whether the router was
// consulted, which action ran and what wrote the text on screen. Frozen when the turn returns.
//
// The sibling of `GenerationMetadata`, not a replacement and not a second copy of it.
// `generation` answers "which model generated this, on what, how fast", and only exists when a
// model ran. This answers the question every message has, including the many no model touched:
// a timer set by the deterministic parser, an action the router admitted, a guard's refusal.
// Before it existed, a deterministic timer and a router-mediated one were indistinguishable in
// the chat — both were a tool receipt with no debug line at all — and nothing said whether the
// router had run.
//
// Two axes, deliberately separate, because they have different answers on the same turn:
//
//   kind     who HANDLED the turn: the deterministic layer, the router lane, or a chat model
//            (local or remote). Exactly one.
//   visible  what WROTE the text the user reads: model prose, the tool's own receipt, a
//            confirmation card, or LODNARB's own sentence (a clarification, a refusal).
//
// So "router → admitted set_alarm → executed → receipt" is `kind: "router"`, `action.status:
// "executed"`, `visible: "tool_receipt"`: the router proposed, the tool wrote the sentence, and
// neither is credited with the other's part. A tool is never a `kind` — it never decides
// anything, it only produces a receipt.
//
// Rules, as in generation-metadata:
//   1. Nothing is invented. A router timing the host did not report is absent, and the router's
//      artifact is not named because the router host does not report it — reading it back out
//      of the configured slot would be a name inferred from configuration, not from what ran.
//   2. No raw payloads. No router output, no tool parameters (the message's `toolCall` column
//      already holds those), no error prose. Enumerations and LODNARB-measured timings only.
//   3. It never reaches a model. A sibling of `content`, persisted in its own column
//      (migration 19); nothing that builds a prompt reads it.

import { LIFECYCLE_LABELS, successStateOf, type ActionLifecycle } from "./action-wording";

export const MESSAGE_PRODUCER_VERSION = 1;

/**
 * The router vocabulary this record stores, as its own types rather than imports of
 * `lib/router/types`. A persisted format must not change shape because the router's in-memory
 * types did, and only the orchestrator may depend on the routing lane at all (see
 * lib/router/__tests__/isolation.test.ts). The orchestrator maps a decision onto these, so a new
 * router outcome or refusal kind is a compile error there rather than a silent mismatch here.
 */
export type RecordedRouterOutcome = "act" | "ask" | "chat" | "unavailable" | "error";
export type RecordedRouterRefusal =
  | "missing-slot"
  | "ungrounded"
  | "unknown-tool"
  | "not-an-action"
  | "temporal"
  | "unsafe";

/** Who handled the turn. */
export type ProducerKind = "deterministic" | "router" | "local_model" | "remote_model";

/** Which deterministic layer answered. See `tryDeterministicAnswer`. */
export type DeterministicLayer =
  | "abandonment"
  | "provider_handoff"
  | "lock_policy"
  | "scheduling"
  | "world_time";

/** What wrote the visible text. */
export type VisibleResultSource =
  | "model_prose"
  /** The action's own result sentence (`ToolCallResult.message`). */
  | "tool_receipt"
  /** A proposal waiting for the user's yes/no. Nothing ran yet. */
  | "confirmation_card"
  /** LODNARB's own sentence: a clarification, a refusal, a handoff status, a notice. */
  | "lodnarb_text";

export type ProducerActionStatus =
  | "executed"
  | "failed"
  | "awaiting_confirmation"
  /** LODNARB's guards refused it before anything ran. */
  | "refused"
  | "held_by_lock";

/**
 * Which LODNARB rule refused an action before anything ran. Its own vocabulary, for the reason
 * the router's is: a persisted format must not change shape because the guards' in-memory types
 * did. The orchestrator assigns a guard's `rule` here, so a new rule is a compile error there.
 */
export type RecordedRefusalRule =
  | "ambiguous-contact"
  | "other-device"
  | "superseded"
  | "content-mention"
  | "fabricated-body"
  | "unrequested-action"
  /** The address book could not settle a contact the request named (contact-target). */
  | "unresolved-contact"
  /** The per-turn tool-loop ledger refused a repeat. */
  | "loop-protection";

/** For `unrequested-action`: what LODNARB saw instead of a request (BUGS #118). */
export type RecordedRefusalBasis = "no-request" | "unanswered-question" | "other-family" | "withheld";

/** Why a dispatched action did not complete, as the dispatcher classified it. */
export type RecordedDispatchFailure =
  | "lock_policy"
  | "invalid_parameters"
  | "ungrounded"
  | "inadmissible"
  | "permission_denied"
  | "time_in_past"
  | "unknown_tool"
  | "action_failed";

export interface ProducerAction {
  /** The dispatcher tool name. */
  tool: string;
  status: ProducerActionStatus;
  /** Set with `status: "refused"`: the rule that refused it. Nothing was dispatched. */
  refusal?: { rule: RecordedRefusalRule; basis?: RecordedRefusalBasis };
  /** Set with `status: "failed"`, when the result carried a class: why it did not complete. */
  failure?: RecordedDispatchFailure;
}

/**
 * Whether the router lane was consulted this turn, and what it said.
 *
 * `invoked: false` is a real answer — the deterministic layer answered first, the turn was a
 * remote plan turn, or this build has no router host — and it is the answer for almost every
 * turn of a default build.
 */
export type RouterInvocation =
  | { invoked: false }
  | {
      invoked: true;
      /**
       * The router backend id the decision named. Absent when the lane threw first, or when the
       * stored choice is not a backend this build carries (nothing was selected that it could name).
       */
      backend?: string;
      /** The backend descriptor's human label, as the decision carried it. */
      backendLabel?: string;
      /** The engine the host said produced the output, when it said. */
      engine?: string;
      /** The host's status code (`OK`, `ERR_…`), when it gave one. */
      code?: string;
      outcome: RecordedRouterOutcome;
      /** The first call the engine proposed, when it proposed one. */
      proposedTool?: string;
      /** LODNARB's verdict on that call. */
      admitted?: boolean;
      refusal?: RecordedRouterRefusal;
      /**
       * Why an `act` decision still went to the chat model: a read/query tool needs a model to
       * phrase its data. Absent when the lane finished the turn or the outcome was not `act`.
       */
      // `not_requested`: a scheduling proposal on an utterance that does not ask for one
      // (`asksForScheduling`, BUGS #119) — escalated, never dispatched.
      escalation?: "returns_data" | "not_requested";
      /** The lane threw; the turn went on to the chat model. */
      threw?: true;
      /** LODNARB-measured, around the whole routing call. */
      durationMs: number;
      roundTripMs?: number;
      nativeMs?: number;
      queuedMs?: number;
    };

export interface MessageProducer {
  v: number;
  kind: ProducerKind;
  /** Set only on `kind: "deterministic"`. */
  layer?: DeterministicLayer;
  router: RouterInvocation;
  /** Set when the turn proposed, ran, held or refused an action. */
  action?: ProducerAction;
  visible: VisibleResultSource;
  /** Epoch ms, LODNARB's clock: when the orchestrator received the turn and when it returned. */
  startedAt: number;
  finishedAt: number;
}

export function serializeMessageProducer(p: MessageProducer): string {
  return JSON.stringify(p);
}

const KINDS: readonly ProducerKind[] = ["deterministic", "router", "local_model", "remote_model"];

/** A stored record, or null for NULL, corrupt JSON or an envelope this build does not know. */
export function parseMessageProducer(raw: string | null | undefined): MessageProducer | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object") return null;
    const p = v as MessageProducer;
    if (p.v !== MESSAGE_PRODUCER_VERSION) return null;
    if (!KINDS.includes(p.kind)) return null;
    if (!p.router || typeof p.router !== "object" || typeof p.router.invoked !== "boolean") return null;
    if (typeof p.startedAt !== "number" || typeof p.finishedAt !== "number") return null;
    if (typeof p.visible !== "string") return null;
    return p;
  } catch {
    return null;
  }
}

// --- Presentation -----------------------------------------------------------
//
// Same rule as generation-metadata: a row exists only when its value does.

const KIND_LABELS: Record<ProducerKind, string> = {
  deterministic: "Deterministic",
  router: "Router",
  local_model: "Local model",
  remote_model: "Remote model",
};

const LAYER_LABELS: Record<DeterministicLayer, string> = {
  abandonment: "abandonment",
  provider_handoff: "provider handoff",
  lock_policy: "lock policy",
  scheduling: "scheduling parser",
  world_time: "world time",
};

/**
 * The action's state in the one lifecycle vocabulary (`./action-wording`, BUGS #123). An
 * executed action is `completed` only when the action itself happened; one handed to another
 * app (calendar editor, dialer, SMS composer, maps) is `dispatched`. A proposal answered after
 * this record was frozen reads as what became of it, from the message's stored result.
 */
function actionStateLabel(a: ProducerAction, resolved?: ActionLifecycle): string {
  switch (a.status) {
    case "awaiting_confirmation":
      return LIFECYCLE_LABELS[resolved ?? "awaiting_confirmation"];
    case "executed":
      return LIFECYCLE_LABELS[successStateOf(a.tool)];
    case "failed":
      return LIFECYCLE_LABELS.failed;
    case "refused":
      return LIFECYCLE_LABELS.refused;
    case "held_by_lock":
      return "held by lock policy; not dispatched";
  }
}

const REFUSAL_RULE_LABELS: Record<RecordedRefusalRule, string> = {
  "ambiguous-contact": "more than one person was named",
  "other-device": "another person's device",
  superseded: "withdrawn by the same message",
  "content-mention": "only mentioned inside a message",
  "fabricated-body": "no content was given",
  "unrequested-action": "not recognized as a request",
  "unresolved-contact": "contact could not be resolved",
  "loop-protection": "repeated tool call",
};

const REFUSAL_BASIS_LABELS: Record<RecordedRefusalBasis, string> = {
  "no-request": "no scheduling request recognized this turn",
  "unanswered-question": "reply did not answer LODNARB's pending question",
  "other-family": "request was for a different action",
  withheld: "the message negated the request",
};

const FAILURE_LABELS: Record<RecordedDispatchFailure, string> = {
  lock_policy: "held by lock policy",
  invalid_parameters: "invalid parameters",
  ungrounded: "value not grounded in the request",
  inadmissible: "refused at dispatch",
  permission_denied: "permission denied",
  time_in_past: "time already passed",
  unknown_tool: "unknown tool",
  action_failed: "the action failed",
};

const VISIBLE_LABELS: Record<VisibleResultSource, string> = {
  model_prose: "model prose",
  tool_receipt: "tool receipt",
  confirmation_card: "confirmation card",
  lodnarb_text: "LODNARB's own text",
};

function ms(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  return value < 1000 ? `${Math.round(value)}ms` : `${Math.round(value / 100) / 10}s`;
}

/** "not invoked", "handled the turn", "escalated to the chat model (chat)". */
export function routerSummary(r: RouterInvocation): string {
  if (!r.invoked) return "not invoked";
  if (r.threw) return "failed; the chat model answered";
  if (r.outcome === "act" && !r.escalation) return "handled the turn";
  if (r.escalation === "returns_data") return "escalated: the action returns data for the chat model";
  if (r.escalation === "not_requested") return "escalated: the message does not ask for a scheduling action";
  return `escalated to the chat model (${r.outcome})`;
}

/**
 * The two compact lines for a message no model generated. Null for a model message: its
 * `generation` line already says what produced it, and its compact form stays as it was.
 */
export function producerCompactSegments(
  p: MessageProducer,
  resolved?: ActionLifecycle,
): { title: string; detail: string } | null {
  if (p.kind !== "deterministic" && p.kind !== "router") return null;
  const title =
    p.kind === "deterministic"
      ? `Deterministic${p.layer ? ` · ${LAYER_LABELS[p.layer]}` : ""}`
      : `Router${p.router.invoked && p.router.backendLabel ? ` · ${p.router.backendLabel}` : ""}`;
  const detail = [
    p.action?.tool,
    p.action ? actionStateLabel(p.action, resolved) : VISIBLE_LABELS[p.visible],
    p.router.invoked ? (ms(p.router.durationMs) ? `routed in ${ms(p.router.durationMs)}` : null) : "router not invoked",
  ].filter((s): s is string => !!s);
  return { title, detail: detail.join(" · ") };
}

export interface ProducerRow {
  label: string;
  value: string;
}

/**
 * Every fact the record holds, in reading order. `resolved` is what became of a proposal the
 * user answered afterwards, from the message's own stored tool result
 * (`updateMessageToolResult`), so the rows can say so without rewriting the frozen record.
 */
export function messageProducerRows(p: MessageProducer, resolved?: ActionLifecycle): ProducerRow[] {
  const rows: ProducerRow[] = [];
  const push = (label: string, value: string | null | undefined) => {
    if (value) rows.push({ label, value });
  };
  push("Source", KIND_LABELS[p.kind]);
  if (p.layer) push("Layer", LAYER_LABELS[p.layer]);
  if (p.action) {
    push("Action", p.action.tool);
    // The state when the answer was produced; a later answer gets its own row.
    push("Action status", actionStateLabel(p.action));
    if (p.action.status === "awaiting_confirmation" && resolved !== undefined && resolved !== "awaiting_confirmation") {
      push("After confirmation", LIFECYCLE_LABELS[resolved]);
    }
    if (p.action.refusal) {
      push("Refused by", `LODNARB (${p.action.refusal.rule})`);
      push("Refusal reason", REFUSAL_RULE_LABELS[p.action.refusal.rule]);
      if (p.action.refusal.basis) push("Refusal basis", REFUSAL_BASIS_LABELS[p.action.refusal.basis]);
    }
    if (p.action.failure) push("Failure", FAILURE_LABELS[p.action.failure]);
    push("Dispatch", dispatchOutcome(p.action.status, resolved));
  }
  push("Result", VISIBLE_LABELS[p.visible]);
  push("Router", routerSummary(p.router));
  const r = p.router;
  if (r.invoked) {
    // The backend is the one LODNARB selected; the engine is only ever what the host reported.
    push("Router backend (selected)", r.backendLabel);
    push("Router engine", r.engine ? `${r.engine} (host-reported)` : "not reported by host");
    push("Router outcome", r.outcome);
    if (r.proposedTool) {
      push(
        "Router proposal",
        `${r.proposedTool} · ${r.admitted ? "admitted" : `refused${r.refusal ? ` (${r.refusal})` : ""}`}`,
      );
    }
    push("Routing (LODNARB-observed)", ms(r.durationMs));
    push("Router round trip", ms(r.roundTripMs));
    push("Router native", ms(r.nativeMs));
    push("Router queued", ms(r.queuedMs));
    push("Router status", r.code);
  }
  push("Turn duration", ms(p.finishedAt - p.startedAt));
  return rows;
}

/** Whether the action reached the device, in one phrase. */
function dispatchOutcome(status: ProducerActionStatus, resolved?: ActionLifecycle): string {
  switch (status) {
    case "executed":
      return "dispatched; completed";
    case "failed":
      return "dispatched; did not complete";
    case "awaiting_confirmation":
      switch (resolved) {
        case "completed":
        case "dispatched":
          return "dispatched after confirmation";
        case "failed":
          return "dispatched after confirmation; did not complete";
        case "refused":
          return "refused at dispatch after confirmation";
        case "cancelled":
          return "not dispatched; cancelled";
        default:
          return "not dispatched yet";
      }
    case "refused":
    case "held_by_lock":
      return "not dispatched";
  }
}

/**
 * The line a MODEL message needs when the sentence on screen is not the model's (BUGS #118).
 *
 * The model ran — its generation line stays, with its real metrics — but what it produced was a
 * proposal LODNARB refused or held, and the text the user reads is LODNARB's own. Without this,
 * the compact view shows only the model's name above a sentence the model never wrote. Null for
 * every message whose visible text is the model's prose or the tool's receipt, and for
 * deterministic or router messages, whose own compact line already names LODNARB's layer.
 */
export function producerAttributionNotice(p: MessageProducer): string | null {
  if (p.kind !== "local_model" && p.kind !== "remote_model") return null;
  if (p.visible !== "lodnarb_text") return null;
  const a = p.action;
  if (!a) return "Reply written by LODNARB, not the model";
  if (a.status === "refused") {
    const why = a.refusal ? ` (${a.refusal.basis ?? a.refusal.rule})` : "";
    return `Reply written by LODNARB: the model proposed ${a.tool}; refused${why}, not dispatched`;
  }
  if (a.status === "held_by_lock") {
    return `Reply written by LODNARB: the model proposed ${a.tool}; held by lock policy, not dispatched`;
  }
  return "Reply written by LODNARB, not the model";
}

/**
 * Whether a MODEL message's expanded view gains anything from these rows.
 *
 * A plain model answer with no router and no action is fully described by its generation
 * record; appending "Source: Local model · Router: not invoked" to every message would change
 * the local and remote debug views for no information. The rows are added only when the router
 * was consulted or an action was involved.
 */
export function producerAddsToModelRows(p: MessageProducer): boolean {
  return p.router.invoked || p.action !== undefined;
}
