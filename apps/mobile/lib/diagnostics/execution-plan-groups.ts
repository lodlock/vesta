/**
 * The execution-plan card, grouped for a phone screen.
 *
 * The plan is the longest thing on the diagnostics screen: a request/evidence
 * block, a compute-evidence scope, one block per recorded compute success, the
 * cleanup state, one block per retained cleanup receipt, and one block per
 * admitted and excluded candidate. On a real device that is several full
 * screens of monospace.
 *
 * This groups those blocks WITHOUT reordering, filtering or rewriting any of
 * them. `executionPlanBlocks` stays the single sequence both the card and the
 * full report consume — the invariant in its own header — and every group here
 * is a contiguous run of it, so expanding everything reproduces the original
 * order exactly. A test asserts the concatenation is the input.
 *
 * Summaries and `attention` are computed from the SNAPSHOT's own fields, never
 * by scanning the rendered block text, so a header cannot describe a different
 * state from the body underneath it.
 */

import type { ModelExecutionSnapshot } from "./execution-plan-snapshot";
import { executionPlanBlocks } from "./execution-plan-report";

export interface ExecutionPlanBlock {
  key: string;
  title: string;
  text: string;
}

export interface ExecutionPlanGroup {
  /** Stable across snapshots, so a user's expansion survives a refresh. */
  id: string;
  title: string;
  /** One line for the collapsed header. */
  summary: string;
  defaultExpanded: boolean;
  /** A failure this group must show even while closed. */
  attention: boolean;
  blocks: ExecutionPlanBlock[];
}

/** Which group a block key belongs to. Order of declaration is render order. */
function groupIdFor(key: string): string {
  if (key === "state") return "plan/state";
  if (key === "compute-scope") return "plan/compute-scope";
  if (key.startsWith("compute-evidence/")) return "plan/compute-evidence";
  if (key === "cleanup/state") return "plan/cleanup";
  if (key.startsWith("cleanup/receipt/")) return "plan/cleanup-ledger";
  if (key.startsWith("excluded/")) return "plan/excluded";
  // Candidates and the explicit "no candidates admitted" block answer one
  // question and belong together: an empty plan is a candidate answer.
  if (key.startsWith("candidate/") || key === "empty") return "plan/candidates";
  // An unrecognised key gets its own group rather than being dropped. A block
  // added upstream must appear somewhere; silently swallowing it is how the
  // card and the full report come to disagree.
  return `plan/other/${key}`;
}

function titleFor(id: string, blocks: ExecutionPlanBlock[]): string {
  switch (id) {
    case "plan/state":
      return "Request and evidence";
    case "plan/compute-scope":
      return "Compute evidence scope";
    case "plan/compute-evidence":
      return "Compute success records";
    case "plan/cleanup":
      return "Cleanup & loaded session";
    case "plan/cleanup-ledger":
      return "Cleanup receipt ledger";
    case "plan/candidates":
      return "Candidates (planner order)";
    case "plan/excluded":
      return "Excluded candidates";
    default:
      return blocks[0]?.title ?? id;
  }
}

/**
 * Which groups open by default.
 *
 * Open: the request/evidence overview (it carries the faults and the backend
 * errors) and the cleanup state line, because whether the last teardown was
 * confirmed is the question this card was most recently extended to answer.
 * Closed: the scope field list, the per-success evidence records with their
 * load-binding lines, the per-receipt ledger, and the candidate and exclusion
 * detail — each of those is a per-item dump whose verdict fits in one line.
 */
function defaultExpandedFor(id: string): boolean {
  return id === "plan/state" || id === "plan/cleanup";
}

function planStateSummary(s: ModelExecutionSnapshot): { summary: string; attention: boolean } {
  const faults: string[] = [];
  if (s.unavailableReason) faults.push(s.unavailableReason);
  if (s.runtime.runtimeFault) faults.push(`runtime fault: ${s.runtime.runtimeFault}`);
  for (const b of s.runtime.backends) {
    const err = String(b.details.lastError ?? "");
    if (err !== "") faults.push(`${b.id}: ${err}`);
  }
  const base = s.unavailableReason
    ? s.unavailableReason
    : [
        `requested: ${s.requested?.displayName ?? "none"}`,
        `candidates: ${s.plan?.candidates.length ?? 0}`,
        `excluded: ${s.plan?.excluded.length ?? 0}`,
      ].join(" · ");
  // The first fault verbatim, with a count when there are more. Verbatim
  // because a paraphrased runtime error is not evidence, and the whole reason
  // this line exists is that the body it replaces may be closed.
  const tail = faults.length
    ? ` · ${faults[0]}${faults.length > 1 ? ` (+${faults.length - 1} more)` : ""}`
    : "";
  return { summary: `${base}${tail}`, attention: faults.length > 0 };
}

function computeScopeSummary(s: ModelExecutionSnapshot): string {
  const scope = s.computeScope;
  if (!scope) return "not reported";
  return [
    `durable rows: ${scope.durableRows ?? "read unavailable"}`,
    `runtime probe completed: ${scope.readiness.established ? "yes" : "no"}`,
    scope.unobservable.length
      ? `${scope.unobservable.length} field${scope.unobservable.length === 1 ? "" : "s"} not observable yet`
      : "every scope field observable",
  ].join(" · ");
}

function computeEvidenceSummary(s: ModelExecutionSnapshot): string {
  const rows = s.computeEvidence ?? [];
  const confirmed = rows.filter((r) => r.status === "confirmed").length;
  const pending = rows.filter((r) => r.status === "pending").length;
  return [
    `${rows.length} record${rows.length === 1 ? "" : "s"}`,
    `${confirmed} confirmed in current scope`,
    `${pending} awaiting runtime scope`,
    `${rows.length - confirmed - pending} scope mismatch`,
  ].join(" · ");
}

/**
 * Whether the last teardown was proved, in one line.
 *
 * Deliberately the same two facts the body leads with — what is loaded now and
 * what the newest receipt concluded — so this card can stay closed without
 * losing the answer. `released` is the derived field, never a paraphrase of the
 * outcome label.
 */
function cleanupSummary(s: ModelExecutionSnapshot): { summary: string; attention: boolean } {
  const cleanup = s.runtime.cleanup;
  if (!cleanup) return { summary: "not reported", attention: false };
  const last = cleanup.receipts[0];
  const loaded = cleanup.live ? "a session is loaded" : "nothing loaded";
  if (!last) {
    return { summary: `${loaded} · no cleanup receipt in this process`, attention: false };
  }
  const proved = last.released
    ? "authoritatively released"
    : last.outcome === "nothing-loaded"
      ? "nothing was loaded to release"
      : `NOT proved released (${last.outcome})`;
  return {
    summary: `${loaded} · last teardown (${last.backend}): ${proved}`,
    // A failed or unconfirmed teardown, or a store fault, is the case where a
    // fallback attempt will refuse — it must be visible with the card shut.
    attention:
      last.outcome === "failed" ||
      last.outcome === "unconfirmed" ||
      s.runtime.runtimeFault !== null,
  };
}

function cleanupLedgerSummary(s: ModelExecutionSnapshot): { summary: string; attention: boolean } {
  const receipts = s.runtime.cleanup?.receipts ?? [];
  const unproved = receipts.filter(
    (r) => r.outcome === "failed" || r.outcome === "unconfirmed",
  );
  return {
    summary: [
      `${receipts.length} receipt${receipts.length === 1 ? "" : "s"} retained (newest first)`,
      unproved.length ? `${unproved.length} not proved released` : "all proved or nothing-loaded",
    ].join(" · "),
    attention: unproved.length > 0,
  };
}

function candidatesSummary(s: ModelExecutionSnapshot): string {
  const candidates = s.plan?.candidates ?? [];
  if (!candidates.length) return "none admitted by the current planner evidence";
  const order = candidates.map((c) => `${c.modelId}/${c.backend}/${c.computeUnit}`).join(" → ");
  return `${candidates.length} in planner order: ${order}`;
}

function excludedSummary(s: ModelExecutionSnapshot): string {
  const excluded = s.plan?.excluded ?? [];
  if (!excluded.length) return "none";
  // Exclusion CODES, deduplicated: the code is the reason class, and three
  // rows excluded for one reason is a different diagnosis from three reasons.
  const codes = [...new Set(excluded.map((e) => e.code))];
  return `${excluded.length} excluded · ${codes.join(", ")}`;
}

function summaryFor(
  id: string,
  s: ModelExecutionSnapshot,
): { summary: string; attention: boolean } {
  switch (id) {
    case "plan/state":
      return planStateSummary(s);
    case "plan/compute-scope":
      return { summary: computeScopeSummary(s), attention: false };
    case "plan/compute-evidence":
      return { summary: computeEvidenceSummary(s), attention: false };
    case "plan/cleanup":
      return cleanupSummary(s);
    case "plan/cleanup-ledger":
      return cleanupLedgerSummary(s);
    case "plan/candidates":
      return { summary: candidatesSummary(s), attention: false };
    case "plan/excluded":
      return { summary: excludedSummary(s), attention: false };
    default:
      return { summary: "", attention: false };
  }
}

/**
 * Groups the plan's blocks for display, in first-appearance order.
 *
 * Never sorts and never drops: the blocks come out in exactly the sequence
 * `executionPlanBlocks` produced them, partitioned into contiguous runs.
 */
export function executionPlanGroups(snapshot: ModelExecutionSnapshot): ExecutionPlanGroup[] {
  const groups: ExecutionPlanGroup[] = [];
  const byId = new Map<string, ExecutionPlanGroup>();
  for (const block of executionPlanBlocks(snapshot)) {
    const id = groupIdFor(block.key);
    let group = byId.get(id);
    if (!group) {
      const { summary, attention } = summaryFor(id, snapshot);
      group = {
        id,
        title: titleFor(id, [block]),
        summary,
        defaultExpanded: defaultExpandedFor(id),
        attention,
        blocks: [],
      };
      byId.set(id, group);
      groups.push(group);
    }
    group.blocks.push(block);
  }
  return groups;
}
