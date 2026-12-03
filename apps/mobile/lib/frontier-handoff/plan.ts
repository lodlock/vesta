/**
 * Transport selection and intent construction for an explicit provider handoff. Pure.
 *
 * Everything provider-specific comes from the EFFECTIVE catalog record: the transport kind,
 * Android action, MIME type, package, URI and prompt/submission facts. There is no provider
 * name anywhere in this file.
 *
 * Selection rule (deterministic, never array or row order):
 *   1. candidates = the provider's transports whose kind serves the capability;
 *   2. eligible   = candidates the catalog policy allows (enabled, not marked unavailable, …);
 *   3. the catalog's preferred transport for the capability, when it is eligible;
 *   4. otherwise the single eligible candidate;
 *   5. otherwise refused (`ambiguous_transport`) — never "the first one".
 * A user steers selection by disabling a transport, which is an ordinary policy override.
 *
 * Target identity: every handoff intent is PACKAGE-PINNED. The package is the transport's own
 * effective `packageName` when known, else the provider's effective `androidPackage` when
 * known, else the handoff is refused as `target_not_configured`. LODNARB never sends a broad
 * share intent hoping the right app wins, never guesses a package from a label, and never
 * searches installed apps for a similar one.
 */

import { factValue } from "../frontier/facts";
import { ANDROID_PACKAGE_PATTERN } from "../frontier/records";
import type { BlockReason, EffectiveProvider, EffectiveTransport, FieldOrigin } from "../frontier/resolver";
import {
  ANDROID_INTENT_ACTIONS,
  INTENT_ACTIONS_BY_KIND,
  TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY,
  type AndroidIntentAction,
  type HandoffCapabilityId,
} from "../frontier/types";

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

export type SelectionRule = "catalog_preference" | "only_eligible";

export type TransportSelection =
  | { readonly kind: "selected"; readonly transport: EffectiveTransport; readonly rule: SelectionRule;
      readonly preferenceOrigin: FieldOrigin | null }
  | { readonly kind: "provider_blocked"; readonly blockedBy: readonly BlockReason[] }
  | { readonly kind: "no_transport_for_capability" }
  | { readonly kind: "no_eligible_transport"; readonly blockedBy: readonly BlockReason[] }
  | { readonly kind: "ambiguous_transport"; readonly candidates: readonly string[] };

/** Provider-level blocks: these stop every transport, whatever its own policy says. */
const PROVIDER_BLOCKS: ReadonlySet<BlockReason["code"]> = new Set(["provider_disabled", "override_unreadable"]);

export function selectTransport(provider: EffectiveProvider, capability: HandoffCapabilityId): TransportSelection {
  const providerBlocks = provider.eligibility.blockedBy.filter((b) => PROVIDER_BLOCKS.has(b.code));
  if (providerBlocks.length) return { kind: "provider_blocked", blockedBy: providerBlocks };

  const kinds = TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY[capability];
  const candidates = provider.transports.filter((t) => kinds.includes(t.kind));
  if (!candidates.length) return { kind: "no_transport_for_capability" };

  const eligible = candidates.filter((t) => t.eligibility.eligible);
  if (!eligible.length) {
    return { kind: "no_eligible_transport", blockedBy: candidates.flatMap((t) => t.eligibility.blockedBy) };
  }
  const pref = provider.preferredTransports[capability];
  const preferred = pref && eligible.find((t) => t.id === pref.transportId);
  if (preferred && pref) return { kind: "selected", transport: preferred, rule: "catalog_preference", preferenceOrigin: pref.origin };
  if (eligible.length === 1) return { kind: "selected", transport: eligible[0], rule: "only_eligible", preferenceOrigin: null };
  return { kind: "ambiguous_transport", candidates: eligible.map((t) => t.id).sort() };
}

// ---------------------------------------------------------------------------
// Intent construction
// ---------------------------------------------------------------------------

export const EXTRA_TEXT = "android.intent.extra.TEXT";
export const EXTRA_PROCESS_TEXT = "android.intent.extra.PROCESS_TEXT";

/**
 * The ONLY shape an external handoff can take. A closed set of actions, a pinned package, a
 * closed set of extras keyed by action, `text/plain` or nothing, and an https URI or nothing.
 * There is no component, no flags field, no arbitrary extras and no broadcast.
 */
export interface HandoffIntent {
  readonly action: AndroidIntentAction;
  readonly packageName: string;
  readonly mimeType: "text/plain" | null;
  readonly textExtra: { readonly key: typeof EXTRA_TEXT | typeof EXTRA_PROCESS_TEXT; readonly value: string } | null;
  readonly dataUri: string | null;
}

export type PackageSource = "transport" | "provider";

export interface HandoffPlan {
  readonly intent: HandoffIntent;
  readonly packageSource: PackageSource;
  readonly packageOrigin: FieldOrigin;
  /** Whether the user's request rides in the intent. False for voice. */
  readonly carriesPayload: boolean;
}

export type PlanResult =
  | { readonly kind: "planned"; readonly plan: HandoffPlan }
  | { readonly kind: "target_not_configured"; readonly missing: "package" | "uri" }
  | { readonly kind: "transport_unsupported"; readonly detail: string };

const ACTIONS_BY_CAPABILITY: Readonly<Record<HandoffCapabilityId, readonly AndroidIntentAction[]>> = {
  text_handoff: [ANDROID_INTENT_ACTIONS.SEND, ANDROID_INTENT_ACTIONS.PROCESS_TEXT],
  voice_handoff: [ANDROID_INTENT_ACTIONS.VIEW],
};

const TEXT_EXTRA_BY_ACTION: Readonly<Partial<Record<AndroidIntentAction, typeof EXTRA_TEXT | typeof EXTRA_PROCESS_TEXT>>> = {
  [ANDROID_INTENT_ACTIONS.SEND]: EXTRA_TEXT,
  [ANDROID_INTENT_ACTIONS.PROCESS_TEXT]: EXTRA_PROCESS_TEXT,
};

/** https only, a host, no whitespace, no `{prompt}` template, no credentials. */
const HTTPS_URI = /^https:\/\/[^\s/?#@{}]+(?:[/?#][^\s{}]*)?$/i;

function targetPackage(provider: EffectiveProvider, t: EffectiveTransport):
  { name: string; source: PackageSource; origin: FieldOrigin } | null {
  const own = t.intent ? factValue(t.intent.packageName.fact) : undefined;
  if (own !== undefined) return { name: own, source: "transport", origin: t.intent!.packageName.origin };
  const prov = factValue(provider.androidPackage.fact);
  if (prov !== undefined) return { name: prov, source: "provider", origin: provider.androidPackage.origin };
  return null;
}

/**
 * Builds the intent for `transport`, or says exactly why it cannot. Re-checks everything the
 * catalog validated on write — a record that reaches here malformed (a future schema bug, a
 * hand-edited row) still cannot widen what is launched.
 */
export function planHandoffIntent(
  provider: EffectiveProvider,
  transport: EffectiveTransport,
  capability: HandoffCapabilityId,
  payload: string | null,
): PlanResult {
  if (!TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY[capability].includes(transport.kind)) {
    return { kind: "transport_unsupported", detail: `kind ${transport.kind} does not serve ${capability}` };
  }
  const intent = transport.intent;
  if (!intent) return { kind: "transport_unsupported", detail: "transport has no intent" };
  if (!INTENT_ACTIONS_BY_KIND[transport.kind].includes(intent.action)
    || !ACTIONS_BY_CAPABILITY[capability].includes(intent.action)) {
    return { kind: "transport_unsupported", detail: `action ${intent.action} is not allowed here` };
  }

  const pkg = targetPackage(provider, transport);
  if (!pkg) return { kind: "target_not_configured", missing: "package" };
  if (!ANDROID_PACKAGE_PATTERN.test(pkg.name) || pkg.name.length > 200) {
    return { kind: "transport_unsupported", detail: "package name is malformed" };
  }
  const pinned = { packageSource: pkg.source, packageOrigin: pkg.origin };

  if (intent.action === ANDROID_INTENT_ACTIONS.VIEW) {
    if (payload !== null) return { kind: "transport_unsupported", detail: "this transport carries no request" };
    const uri = factValue(intent.dataUri.fact);
    if (uri === undefined) return { kind: "target_not_configured", missing: "uri" };
    if (!HTTPS_URI.test(uri)) return { kind: "transport_unsupported", detail: "URI must be a fixed https link" };
    return { kind: "planned", plan: { ...pinned, carriesPayload: false,
      intent: { action: intent.action, packageName: pkg.name, mimeType: null, textExtra: null, dataUri: uri } } };
  }

  // SEND / PROCESS_TEXT
  if (payload === null || !payload.trim()) return { kind: "transport_unsupported", detail: "a text handoff needs a request" };
  if (factValue(transport.facts.prompt.fact) === "unsupported") {
    return { kind: "transport_unsupported", detail: "transport carries no prompt" };
  }
  if (factValue(intent.mimeType.fact) !== "text/plain") {
    return { kind: "transport_unsupported", detail: "text handoff requires text/plain" };
  }
  const key = TEXT_EXTRA_BY_ACTION[intent.action];
  if (!key) return { kind: "transport_unsupported", detail: `no text extra for ${intent.action}` };
  return { kind: "planned", plan: { ...pinned, carriesPayload: true,
    intent: { action: intent.action, packageName: pkg.name, mimeType: "text/plain", textExtra: { key, value: payload }, dataUri: null } } };
}

/** Identity of an intent's TARGET (not its payload): detects a transport changed while pending. */
export function intentTargetKey(i: HandoffIntent): string {
  return JSON.stringify([i.action, i.packageName, i.mimeType, i.textExtra?.key ?? null, i.dataUri]);
}
