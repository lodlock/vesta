/**
 * The ONE canonical resolution path for the frontier catalog. Pure.
 *
 *   base catalog (shipped now; a newer catalog update later)
 *   + user overlay (validated patches + user-created records, hydrated by `catalog-store.ts`)
 *   = effective catalog
 *
 * Routing/executor code asks this module; it never merges records or reads SQLite rows itself.
 *
 * Every effective field says where it came from (`origin`), carries the winning layer's
 * provenance, and — when a user override won — keeps the base fact beside it. Nothing is
 * defaulted: an unknown base fact stays unknown.
 *
 * `eligibility` is CATALOG POLICY eligibility only — "has the user (or the catalog) ruled this
 * out, and why". It is not operational availability: whether an app is installed, signed in,
 * reachable or authenticated is decided by real transport/auth/runtime checks (PLANNED), and a
 * stale plan/pricing record never blocks anything.
 *
 * Nothing here is device-action authority. See `types.ts`.
 */

import { isStale, known, provenance, unknownFact, volatile } from "./facts";
import { normalizeAlias, type CustomModelRecord, type CustomProviderRecord, type ProviderPatch } from "./records";
import type { BaseCatalog } from "./shipped-catalog";
import {
  HANDOFF_CAPABILITIES,
  MODEL_CAPABILITIES,
  TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY,
  type ExplicitToggle,
  type HandoffCapabilityId,
  type Fact,
  type ModelCapabilityId,
  type ModelDefinition,
  type Provenance,
  type ProviderDefinition,
  type ProviderOrigin,
  type RoutingPreference,
  type TransportDefinition,
  type TriState,
  type VolatileFact,
} from "./types";

// ---------------------------------------------------------------------------
// Overlay (what the store hydrates)
// ---------------------------------------------------------------------------

export type OverrideEntry =
  | { readonly ok: true; readonly patch: ProviderPatch; readonly updatedAt: number }
  | { readonly ok: false; readonly error: string };

export type CustomProviderEntry =
  | { readonly ok: true; readonly record: CustomProviderRecord }
  | { readonly ok: false; readonly id: string; readonly error: string };

export type CustomModelEntry =
  | { readonly ok: true; readonly record: CustomModelRecord }
  | { readonly ok: false; readonly providerId: string; readonly id: string; readonly error: string };

export interface CatalogOverlay {
  /** Keyed by shipped provider id. */
  readonly overrides: ReadonlyMap<string, OverrideEntry>;
  readonly customProviders: readonly CustomProviderEntry[];
  readonly customModels: readonly CustomModelEntry[];
}

export const EMPTY_OVERLAY: CatalogOverlay = { overrides: new Map(), customProviders: [], customModels: [] };

// ---------------------------------------------------------------------------
// Effective shapes
// ---------------------------------------------------------------------------

export type FieldOrigin = "base" | "user_override" | "custom";

export interface EffectiveFact<T> {
  readonly fact: Fact<T>;
  readonly origin: FieldOrigin;
  /** The base fact. Kept when an override won, so "Base: … / Override: user" can be shown. */
  readonly base: Fact<T> | null;
}

export interface EffectiveValue<T> {
  readonly value: T;
  readonly origin: FieldOrigin;
  readonly base: T | null;
}

export interface EffectiveToggle {
  readonly effective: boolean;
  readonly base: boolean;
  readonly override: TriState;
  readonly origin: FieldOrigin;
  readonly provenance: Provenance;
}

export type BlockReason =
  | { readonly code: "provider_disabled"; readonly origin: FieldOrigin }
  | { readonly code: "transport_disabled"; readonly origin: FieldOrigin }
  | { readonly code: "model_disabled"; readonly origin: FieldOrigin }
  | { readonly code: "transport_marked_unavailable"; readonly note: string | null }
  | { readonly code: "override_unreadable"; readonly error: string }
  | { readonly code: "secret_store_unavailable" }
  | { readonly code: "no_eligible_transport" };

export interface Eligibility {
  readonly eligible: boolean;
  readonly blockedBy: readonly BlockReason[];
}

export interface EffectiveTransport {
  readonly id: string;
  readonly kind: TransportDefinition["kind"];
  readonly label: string;
  readonly intent: {
    readonly action: NonNullable<TransportDefinition["intent"]>["action"];
    readonly mimeType: EffectiveFact<string>;
    readonly packageName: EffectiveFact<string>;
    readonly dataUri: EffectiveFact<string>;
  } | null;
  readonly http: {
    readonly protocol: EffectiveFact<NonNullable<TransportDefinition["http"]>["protocol"] extends Fact<infer P> ? P : never>;
    readonly baseUrl: EffectiveFact<string>;
    readonly endpointPaths: EffectiveFact<Readonly<Record<string, string>>>;
  } | null;
  readonly secretRef: TransportDefinition["secretRef"];
  readonly facts: { readonly [K in keyof TransportDefinition["facts"]]: EffectiveFact<
    TransportDefinition["facts"][K] extends Fact<infer V> ? V : never> };
  readonly policy: {
    readonly enabled: EffectiveToggle;
    readonly requireConfirmation: EffectiveToggle;
    readonly lockScreenEligible: EffectiveToggle;
  };
  readonly markedUnavailable: { readonly note: string | null; readonly provenance: Provenance } | null;
  readonly eligibility: Eligibility;
}

export interface EffectivePlans {
  readonly fact: VolatileFact<readonly string[]>;
  readonly origin: FieldOrigin;
  /** Informational only: never part of eligibility. */
  readonly stale: boolean;
}

export interface EffectiveModel {
  readonly id: string;
  readonly providerId: string;
  readonly origin: ProviderOrigin;
  readonly displayName: string;
  readonly aliases: EffectiveValue<readonly string[]>;
  readonly capabilities: Readonly<Record<ModelCapabilityId, EffectiveFact<boolean>>>;
  readonly inputModalities: EffectiveFact<ModelDefinition["inputModalities"] extends Fact<infer M> ? M : never>;
  readonly outputModalities: EffectiveFact<ModelDefinition["outputModalities"] extends Fact<infer M> ? M : never>;
  readonly contextWindowTokens: EffectiveFact<number>;
  readonly maxOutputTokens: EffectiveFact<number>;
  readonly transportIds: readonly string[];
  readonly routing: {
    readonly preference: EffectiveValue<RoutingPreference>;
    readonly usageExamples: EffectiveValue<readonly string[]>;
  };
  readonly plans: EffectivePlans;
  readonly policy: { readonly enabled: EffectiveToggle; readonly visibleToRouting: EffectiveToggle };
  readonly eligibility: Eligibility;
}

export type OverrideState =
  | { readonly kind: "none" }
  | { readonly kind: "applied"; readonly updatedAt: number; readonly orphans: readonly string[] }
  | { readonly kind: "unreadable"; readonly error: string };

export interface EffectiveProvider {
  readonly id: string;
  readonly origin: ProviderOrigin;
  readonly displayName: EffectiveValue<string>;
  readonly aliases: EffectiveValue<readonly string[]>;
  readonly androidPackage: EffectiveFact<string>;
  readonly account: { readonly loginRequired: EffectiveFact<"required" | "not_required"> };
  readonly plans: EffectivePlans;
  readonly quirks: ProviderDefinition["quirks"];
  readonly policy: { readonly enabled: EffectiveToggle; readonly visibleToRouting: EffectiveToggle };
  readonly transports: readonly EffectiveTransport[];
  /**
   * The catalog's transport choice per handoff capability. Only entries naming an existing
   * transport of a kind that serves the capability appear; anything else is no preference.
   */
  readonly preferredTransports: Readonly<Partial<Record<HandoffCapabilityId, EffectivePreference>>>;
  readonly models: readonly EffectiveModel[];
  readonly override: OverrideState;
  readonly eligibility: Eligibility;
}

export interface EffectivePreference {
  readonly transportId: string;
  readonly origin: FieldOrigin;
  readonly provenance: Provenance;
}

export interface InvalidRecord {
  readonly kind: "custom_provider" | "custom_model";
  readonly providerId: string;
  readonly modelId: string | null;
  readonly error: string;
}

export interface EffectiveCatalog {
  readonly catalogVersion: string;
  readonly providers: readonly EffectiveProvider[];
  /** User-created rows that could not be read. Their capabilities fail closed: they resolve to nothing. */
  readonly invalidRecords: readonly InvalidRecord[];
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

const userProvenance = (notes: string | null = null): Provenance => provenance("user_override", "declared", { notes });
const customProvenance = (status: "declared" | "unknown" = "declared"): Provenance => provenance("custom", status);

const baseFact = <T>(fact: Fact<T>, origin: FieldOrigin): EffectiveFact<T> => ({ fact, origin, base: origin === "base" ? fact : null });

function overriddenFact<T>(base: Fact<T>, value: T | undefined, origin: FieldOrigin): EffectiveFact<T> {
  if (value === undefined) return baseFact(base, origin);
  return { fact: known(value, userProvenance()), origin: "user_override", base };
}

function value<T>(base: T, override: T | undefined, origin: FieldOrigin): EffectiveValue<T> {
  if (override === undefined) return { value: base, origin, base: origin === "base" ? base : null };
  return { value: override, origin: "user_override", base };
}

function toggle(
  base: boolean,
  override: ExplicitToggle | undefined,
  origin: FieldOrigin,
  baseProvenance: Provenance,
): EffectiveToggle {
  if (override === undefined) {
    return { effective: base, base, override: "inherit", origin, provenance: baseProvenance };
  }
  return { effective: override === "enabled", base, override, origin: "user_override", provenance: userProvenance() };
}

function plans(fact: VolatileFact<readonly string[]>, override: ProviderPatch["plans"], origin: FieldOrigin, nowMs: number): EffectivePlans {
  const f = override
    ? volatile(known(override.values, userProvenance()), override.observedAt, override.staleAfter)
    : fact;
  return { fact: f, origin: override ? "user_override" : origin, stale: isStale(f, nowMs) };
}

const eligibility = (blockedBy: BlockReason[]): Eligibility => ({ eligible: blockedBy.length === 0, blockedBy });

// ---------------------------------------------------------------------------
// Transport / model / provider resolution
// ---------------------------------------------------------------------------

function resolveTransport(
  t: TransportDefinition,
  patch: NonNullable<ProviderPatch["transports"]>[string] | undefined,
  origin: FieldOrigin,
  policyProvenance: Provenance,
  inherited: BlockReason[],
): EffectiveTransport {
  const p = patch ?? {};
  const facts = Object.fromEntries(
    Object.entries(t.facts).map(([k, f]) => [k, baseFact(f as Fact<unknown>, origin)]),
  ) as EffectiveTransport["facts"];

  const enabled = toggle(t.policy.enabled, p.enabled, origin, policyProvenance);
  // Policy is policy: an explicit user choice is the effective value, whatever the transport's
  // facts say. A fact such as `submission: auto_submit` informs the shipped DEFAULT (see
  // shipped-catalog.ts) and is shown beside the policy; it never overrides the user here.
  // Consent to send a local request to an online provider at all is a separate, future gate
  // (PLANNED escalation consent), not this catalog policy.
  const requireConfirmation = toggle(t.policy.requireConfirmation, p.requireConfirmation, origin, policyProvenance);
  const lockScreenEligible = toggle(t.policy.lockScreenEligible, p.lockScreenEligible, origin, policyProvenance);

  const markedUnavailable = p.markedUnavailable
    ? { note: p.markedUnavailable.note, provenance: userProvenance(p.markedUnavailable.note) }
    : null;

  const blocked: BlockReason[] = [...inherited];
  if (!enabled.effective) blocked.push({ code: "transport_disabled", origin: enabled.origin });
  if (markedUnavailable) blocked.push({ code: "transport_marked_unavailable", note: markedUnavailable.note });
  const auth = t.facts.auth;
  if (auth.state === "known" && (auth.value === "bearer_token" || auth.value === "api_key_header") && !t.secretRef) {
    blocked.push({ code: "secret_store_unavailable" });
  }

  return {
    id: t.id,
    kind: t.kind,
    label: t.label,
    intent: t.intent && {
      action: t.intent.action,
      mimeType: baseFact(t.intent.mimeType, origin),
      packageName: overriddenFact(t.intent.packageName, p.packageName, origin),
      dataUri: overriddenFact(t.intent.dataUri, p.dataUri, origin),
    },
    http: t.http && {
      protocol: baseFact(t.http.protocol, origin),
      // A plan-billed account API's endpoint is the provider contract's. A stored patch that
      // names one (written before this rule, or read back without its kind) is ignored.
      baseUrl: t.kind === "account_plan_api" ? baseFact(t.http.baseUrl, origin) : overriddenFact(t.http.baseUrl, p.baseUrl, origin),
      endpointPaths: baseFact(t.http.endpointPaths, origin),
    },
    secretRef: t.secretRef,
    facts,
    policy: { enabled, requireConfirmation, lockScreenEligible },
    markedUnavailable,
    eligibility: eligibility(blocked),
  };
}

/** A model to resolve, with the layer it came from — independent of its provider's origin. */
export interface SourcedModel {
  readonly def: ModelDefinition;
  readonly origin: ProviderOrigin;
}

function resolveModel(
  { def: m, origin: modelOrigin }: SourcedModel,
  patch: NonNullable<ProviderPatch["models"]>[string] | undefined,
  catalogVersion: string,
  transports: readonly EffectiveTransport[],
  inherited: BlockReason[],
  nowMs: number,
): EffectiveModel {
  // A user-created model under a SHIPPED provider is custom data: its fields say "custom", and
  // provider overrides (which target shipped models only) never apply to it.
  const origin: FieldOrigin = modelOrigin === "shipped" ? "base" : "custom";
  const policyProvenance = modelOrigin === "shipped"
    ? provenance("shipped", "declared", { catalogVersion, notes: "LODNARB default policy." })
    : customProvenance();
  const p = modelOrigin === "shipped" ? patch ?? {} : {};
  const capabilities = Object.fromEntries(MODEL_CAPABILITIES.map((c) => {
    const o = p.capabilities?.[c];
    return [c, overriddenFact(m.capabilities[c], o === undefined ? undefined : o === "enabled", origin)];
  })) as Record<ModelCapabilityId, EffectiveFact<boolean>>;
  const enabled = toggle(m.policy.enabled, p.enabled, origin, policyProvenance);
  const visibleToRouting = toggle(m.policy.visibleToRouting, p.visibleToRouting, origin, policyProvenance);
  const blocked: BlockReason[] = [...inherited];
  if (!enabled.effective) blocked.push({ code: "model_disabled", origin: enabled.origin });
  const reachable = transports.filter((t) => m.transportIds.includes(t.id));
  if (!blocked.length && !reachable.some((t) => t.eligibility.eligible)) blocked.push({ code: "no_eligible_transport" });
  return {
    id: m.id,
    providerId: m.providerId,
    origin: modelOrigin,
    displayName: m.displayName,
    aliases: value(m.aliases, p.aliases, origin),
    capabilities,
    inputModalities: baseFact(m.inputModalities, origin),
    outputModalities: baseFact(m.outputModalities, origin),
    contextWindowTokens: overriddenFact(m.contextWindowTokens, p.contextWindowTokens, origin),
    maxOutputTokens: baseFact(m.maxOutputTokens, origin),
    transportIds: m.transportIds,
    routing: {
      preference: value(m.routing.preference, p.routingPreference, origin),
      usageExamples: value(m.routing.usageExamples, p.usageExamples, origin),
    },
    plans: plans(m.plans, undefined, origin, nowMs),
    policy: { enabled, visibleToRouting },
    eligibility: eligibility(blocked),
  };
}

function resolveProviderDefinition(
  def: ProviderDefinition,
  models: readonly SourcedModel[],
  entry: OverrideEntry | undefined,
  catalogVersion: string,
  nowMs: number,
): EffectiveProvider {
  const origin: FieldOrigin = def.origin === "shipped" ? "base" : "custom";
  const policyProvenance = def.origin === "shipped"
    ? provenance("shipped", "declared", { catalogVersion, notes: "LODNARB default policy." })
    : customProvenance();
  // An unreadable override is not "no override": it may hold a restriction. Show the base, and
  // fail the provider closed until the user resets it.
  const patch: ProviderPatch = entry?.ok ? entry.patch : { version: 1 };
  const overrideState: OverrideState = !entry
    ? { kind: "none" }
    : entry.ok
      ? { kind: "applied", updatedAt: entry.updatedAt, orphans: [
          ...Object.keys(patch.transports ?? {}).filter((id) => !def.transports.some((t) => t.id === id)).map((id) => `transport:${id}`),
          ...Object.keys(patch.models ?? {}).filter((id) => !models.some((m) => m.origin === "shipped" && m.def.id === id)).map((id) => `model:${id}`),
        ] }
      : { kind: "unreadable", error: entry.error };

  const enabled = toggle(def.policy.enabled, patch.enabled, origin, policyProvenance);
  const visibleToRouting = toggle(def.policy.visibleToRouting, patch.visibleToRouting, origin, policyProvenance);
  const providerBlocks: BlockReason[] = [];
  if (overrideState.kind === "unreadable") providerBlocks.push({ code: "override_unreadable", error: overrideState.error });
  if (!enabled.effective) providerBlocks.push({ code: "provider_disabled", origin: enabled.origin });

  const transports = def.transports.map((t) =>
    resolveTransport(t, patch.transports?.[t.id], origin, policyProvenance, providerBlocks));
  const effModels = models.map((m) =>
    resolveModel(m, patch.models?.[m.def.id], catalogVersion, transports, providerBlocks, nowMs));

  const blocked = [...providerBlocks];
  if (!blocked.length && !transports.some((t) => t.eligibility.eligible)) blocked.push({ code: "no_eligible_transport" });

  const preferredTransports: Partial<Record<HandoffCapabilityId, EffectivePreference>> = {};
  for (const c of HANDOFF_CAPABILITIES) {
    const pref = def.preferredTransports?.[c];
    const t = pref && def.transports.find((x) => x.id === pref.transportId);
    if (pref && t && TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY[c].includes(t.kind)) {
      preferredTransports[c] = { transportId: pref.transportId, origin, provenance: pref.provenance };
    }
  }

  return {
    id: def.id,
    origin: def.origin,
    displayName: value(def.displayName, patch.displayName, origin),
    aliases: value(def.aliases, patch.aliases, origin),
    androidPackage: overriddenFact(def.androidPackage, patch.androidPackage, origin),
    account: { loginRequired: baseFact(def.account.loginRequired, origin) },
    plans: plans(def.plans, patch.plans, origin, nowMs),
    quirks: def.quirks,
    policy: { enabled, visibleToRouting },
    transports,
    preferredTransports,
    models: effModels,
    override: overrideState,
    eligibility: eligibility(blocked),
  };
}

// ---------------------------------------------------------------------------
// Custom records → definitions
// ---------------------------------------------------------------------------

function customFact<T>(v: T | null): Fact<T> {
  return v === null ? unknownFact(customProvenance("unknown")) : known(v, customProvenance());
}

export function customProviderDefinition(r: CustomProviderRecord): ProviderDefinition {
  return {
    id: r.id,
    origin: "custom",
    displayName: r.displayName,
    aliases: r.aliases,
    androidPackage: customFact(r.androidPackage),
    transports: r.transports.map((t): TransportDefinition => ({
      id: t.id,
      kind: t.kind,
      label: t.label,
      intent: t.intentAction
        ? { action: t.intentAction, mimeType: customFact(t.mimeType), packageName: customFact(t.packageName),
            dataUri: customFact(t.dataUri) }
        : null,
      http: t.protocol || t.baseUrl || t.endpointPaths
        ? { protocol: customFact(t.protocol), baseUrl: customFact(t.baseUrl), endpointPaths: customFact(t.endpointPaths) }
        : null,
      secretRef: t.secretRef,
      facts: {
        prompt: customFact(t.prompt),
        submission: customFact(t.submission),
        response: customFact(t.response),
        network: unknownFact(customProvenance("unknown")),
        account: unknownFact(customProvenance("unknown")),
        auth: known(t.auth, customProvenance()),
        observedApp: unknownFact(customProvenance("unknown")),
      },
      policy: { enabled: t.enabled, requireConfirmation: t.requireConfirmation, lockScreenEligible: t.lockScreenEligible },
    })),
    account: { loginRequired: unknownFact(customProvenance("unknown")) },
    plans: r.plans
      ? volatile(known(r.plans.values, customProvenance()), r.plans.observedAt, r.plans.staleAfter)
      : volatile(unknownFact(customProvenance("unknown"))),
    quirks: [],
    policy: { enabled: r.enabled, visibleToRouting: r.visibleToRouting },
  };
}

export function customModelDefinition(r: CustomModelRecord): ModelDefinition {
  return {
    id: r.id,
    providerId: r.providerId,
    displayName: r.displayName,
    aliases: r.aliases,
    capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((c) =>
      [c, customFact(r.capabilities[c] ?? null)])) as ModelDefinition["capabilities"],
    inputModalities: customFact(r.inputModalities),
    outputModalities: customFact(r.outputModalities),
    contextWindowTokens: customFact(r.contextWindowTokens),
    maxOutputTokens: customFact(r.maxOutputTokens),
    transportIds: r.transportIds,
    routing: { preference: r.routingPreference, usageExamples: r.usageExamples },
    plans: volatile(unknownFact(customProvenance("unknown"))),
    policy: { enabled: r.enabled, visibleToRouting: r.visibleToRouting },
  };
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export function resolveCatalog(base: BaseCatalog, overlay: CatalogOverlay, nowMs: number): EffectiveCatalog {
  const invalidRecords: InvalidRecord[] = [];
  const providers: EffectiveProvider[] = [];

  const validCustom = new Map<string, CustomProviderRecord>();
  // Custom provider rows — readable or not — whose id a (newer) base now ships. Their user models
  // keep their original owner: they are set aside with the provider, never re-parented onto the
  // shipped provider that happens to share the id. Nothing stored is rewritten; if a later base
  // drops the collision, provider and models resolve again as before.
  const shadowed = new Set(overlay.customProviders.map((e) => (e.ok ? e.record.id : e.id))
    .filter((id) => base.providers.some((p) => p.id === id)));
  for (const e of overlay.customProviders) {
    if (!e.ok) {
      invalidRecords.push({ kind: "custom_provider", providerId: e.id, modelId: null, error: e.error });
    } else if (base.providers.some((p) => p.id === e.record.id)) {
      // A newer base claimed this id. The shipped record wins resolution; the user's record is
      // kept in storage untouched and surfaced, never merged into the shipped one.
      invalidRecords.push({ kind: "custom_provider", providerId: e.record.id, modelId: null,
        error: "A shipped provider now uses this id; the custom record is not applied." });
    } else {
      validCustom.set(e.record.id, e.record);
    }
  }
  // User-created models attach to a shipped OR a user-created provider.
  const modelsByProvider = new Map<string, SourcedModel[]>();
  for (const m of base.models) {
    modelsByProvider.set(m.providerId, [...(modelsByProvider.get(m.providerId) ?? []), { def: m, origin: "shipped" }]);
  }
  for (const e of overlay.customModels) {
    if (!e.ok) {
      invalidRecords.push({ kind: "custom_model", providerId: e.providerId, modelId: e.id, error: e.error });
      continue;
    }
    if (shadowed.has(e.record.providerId)) {
      invalidRecords.push({ kind: "custom_model", providerId: e.record.providerId, modelId: e.record.id,
        error: "Its custom provider is shadowed by a shipped provider with the same id; the model is not applied." });
      continue;
    }
    const owner: { id: string; transports: readonly { id: string }[] } | undefined =
      base.providers.find((p) => p.id === e.record.providerId) ?? validCustom.get(e.record.providerId);
    const badTransport = owner && e.record.transportIds.find((t) => !owner.transports.some((x) => x.id === t));
    const shippedClash = base.models.some((m) => m.providerId === e.record.providerId && m.id === e.record.id);
    if (!owner || badTransport || shippedClash) {
      // Kept in storage untouched and surfaced; never merged into a shipped model.
      invalidRecords.push({ kind: "custom_model", providerId: e.record.providerId, modelId: e.record.id,
        error: !owner ? "Its provider is missing or unreadable."
          : shippedClash ? "The shipped catalog now has a model with this id; the user record is not applied."
          : `Transport "${badTransport}" no longer exists.` });
      continue;
    }
    const list = modelsByProvider.get(owner.id) ?? [];
    list.push({ def: customModelDefinition(e.record), origin: "custom" });
    modelsByProvider.set(owner.id, list);
  }
  const sorted = (id: string) => (modelsByProvider.get(id) ?? [])
    .sort((a, b) => (a.origin === b.origin ? a.def.id.localeCompare(b.def.id) : a.origin === "shipped" ? -1 : 1));

  for (const def of base.providers) {
    providers.push(resolveProviderDefinition(def, sorted(def.id), overlay.overrides.get(def.id), base.version, nowMs));
  }
  for (const r of [...validCustom.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    providers.push(resolveProviderDefinition(customProviderDefinition(r), sorted(r.id), undefined, base.version, nowMs));
  }
  return { catalogVersion: base.version, providers, invalidRecords };
}

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

export type Lookup<T> =
  | { readonly kind: "found"; readonly value: T }
  | { readonly kind: "not_found" }
  | { readonly kind: "ambiguous"; readonly candidates: readonly string[] }
  | { readonly kind: "invalid"; readonly error: string };

export function getEffectiveProvider(cat: EffectiveCatalog, providerId: string): Lookup<EffectiveProvider> {
  const p = cat.providers.find((x) => x.id === providerId);
  if (p) return { kind: "found", value: p };
  const bad = cat.invalidRecords.find((r) => r.kind === "custom_provider" && r.providerId === providerId);
  return bad ? { kind: "invalid", error: bad.error } : { kind: "not_found" };
}

export function getEffectiveModel(cat: EffectiveCatalog, providerId: string, modelId: string): Lookup<EffectiveModel> {
  const p = getEffectiveProvider(cat, providerId);
  if (p.kind !== "found") return p;
  const m = p.value.models.find((x) => x.id === modelId);
  if (m) return { kind: "found", value: m };
  const bad = cat.invalidRecords.find((r) => r.kind === "custom_model" && r.providerId === providerId && r.modelId === modelId);
  return bad ? { kind: "invalid", error: bad.error } : { kind: "not_found" };
}

/**
 * Resolves user/model text naming a provider. Deterministic and never a guess:
 *   1. an exact id wins outright;
 *   2. otherwise the normalized text is matched against ids and effective aliases;
 *   3. more than one match is `ambiguous` — never the first one.
 * Disabled providers still resolve: naming is not eligibility.
 */
export function resolveProviderReference(cat: EffectiveCatalog, text: string): Lookup<EffectiveProvider> {
  const exact = getEffectiveProvider(cat, text);
  if (exact.kind !== "not_found") return exact;
  const n = normalizeAlias(text);
  if (!n) return { kind: "not_found" };
  const hits = cat.providers.filter((p) => p.id === n || p.aliases.value.includes(n));
  if (hits.length === 1) return { kind: "found", value: hits[0] };
  if (hits.length > 1) return { kind: "ambiguous", candidates: hits.map((p) => p.id).sort() };
  const bad = cat.invalidRecords.find((r) => r.kind === "custom_provider" && r.providerId === n);
  return bad ? { kind: "invalid", error: bad.error } : { kind: "not_found" };
}

/** Same rules as {@link resolveProviderReference}, within one provider's models. */
export function resolveModelReference(cat: EffectiveCatalog, providerId: string, text: string): Lookup<EffectiveModel> {
  const p = getEffectiveProvider(cat, providerId);
  if (p.kind !== "found") return p;
  const exact = p.value.models.find((m) => m.id === text);
  if (exact) return { kind: "found", value: exact };
  const n = normalizeAlias(text);
  const hits = p.value.models.filter((m) => m.id.toLowerCase() === n || m.aliases.value.includes(n));
  if (hits.length === 1) return { kind: "found", value: hits[0] };
  if (hits.length > 1) return { kind: "ambiguous", candidates: hits.map((m) => m.id).sort() };
  return { kind: "not_found" };
}
