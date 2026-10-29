// Plain-text descriptions of effective catalog values for UI/diagnostics. Pure.

import type { BlockReason, EffectiveFact, EffectiveToggle, Eligibility, FieldOrigin } from "./resolver";

const ORIGIN_LABEL: Record<FieldOrigin, string> = { base: "shipped", user_override: "user", custom: "custom" };
const onOff = (b: boolean) => (b ? "on" : "off");

/** e.g. "Effective: off · Base: on · Override: user". */
export function describeToggle(t: EffectiveToggle): string {
  const parts = [`Effective: ${onOff(t.effective)}`];
  if (t.origin === "custom") parts.push("Set in custom record");
  else {
    parts.push(`Base: ${onOff(t.base)}`);
    parts.push(t.override === "inherit" ? "Override: none" : `Override: user (${t.override})`);
  }
  return parts.join(" · ");
}

/** e.g. "auto_submit (device_verified, observed)" or "unknown (shipped)". */
export function describeFact<T>(f: EffectiveFact<T>, format: (v: T) => string = String): string {
  const p = f.fact.provenance;
  const value = f.fact.state === "known" ? format(f.fact.value) : "unknown";
  const src = f.origin === "user_override" ? "user override" : `${p.source}, ${p.status}`;
  return `${value} (${src})`;
}

export function describeBlock(b: BlockReason): string {
  switch (b.code) {
    case "provider_disabled": return `Provider disabled (${ORIGIN_LABEL[b.origin]})`;
    case "transport_disabled": return `Transport disabled (${ORIGIN_LABEL[b.origin]})`;
    case "model_disabled": return `Model disabled (${ORIGIN_LABEL[b.origin]})`;
    case "transport_marked_unavailable": return `Marked unavailable by user${b.note ? `: ${b.note}` : ""}`;
    case "override_unreadable": return `Saved override unreadable — reset it (${b.error})`;
    case "secret_store_unavailable": return "Needs a secret; secure secret storage is not available yet";
    case "no_eligible_transport": return "No usable transport";
  }
}

export function describeEligibility(e: Eligibility): string {
  return e.eligible ? "Allowed by catalog policy" : `Blocked: ${e.blockedBy.map(describeBlock).join("; ")}`;
}
