/**
 * Pure, immutable editing helpers for a provider patch.
 *
 * Every setter returns a NEW patch; nothing mutates its input. Asking for `inherit` (or passing
 * `null` for a value field) DELETES the key and prunes any sub-object left empty, so "inherit"
 * is never persisted and an emptied patch is recognisably empty (`isEmptyPatch`).
 *
 * These helpers only shape a patch. The store validates the result against the base before it
 * is written (`catalog-store.ts`).
 */

import type { ModelPatch, PlansOverride, ProviderPatch, TransportPatch } from "./records";
import type { ExplicitToggle, ModelCapabilityId, TriState } from "./types";

export const emptyPatch = (): ProviderPatch => ({ version: 1 });

/** The tri-state a stored toggle represents. A missing key is `inherit`, never `disabled`. */
export const triStateOf = (stored: ExplicitToggle | undefined): TriState => stored ?? "inherit";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function without<T extends object, K extends keyof T>(o: T, key: K): T {
  const copy = { ...o };
  delete copy[key];
  return copy;
}

function withKey<T extends object, K extends keyof T>(o: T, key: K, value: T[K] | undefined): T {
  if (value === undefined) return without(o, key);
  return { ...o, [key]: value };
}

const toggleValue = (s: TriState): ExplicitToggle | undefined => (s === "inherit" ? undefined : s);

function prune<T extends object>(record: Readonly<Record<string, T>> | undefined): Record<string, T> | undefined {
  if (!record) return undefined;
  const kept = Object.entries(record).filter(([, v]) => Object.keys(v).length > 0);
  return kept.length ? Object.fromEntries(kept) : undefined;
}

// --- provider level ---------------------------------------------------------

export type ProviderToggleField = "enabled" | "visibleToRouting";

export function setProviderToggle(p: ProviderPatch, field: ProviderToggleField, state: TriState): ProviderPatch {
  return withKey(p, field, toggleValue(state));
}

type ProviderValueFields = {
  displayName: string;
  aliases: readonly string[];
  androidPackage: string;
  plans: PlansOverride;
};

/** `null` clears the override for that field. */
export function setProviderValue<K extends keyof ProviderValueFields>(
  p: ProviderPatch,
  field: K,
  value: ProviderValueFields[K] | null,
): ProviderPatch {
  return withKey(p as Mutable<ProviderPatch>, field, (value ?? undefined) as ProviderPatch[K]);
}

// --- transport level --------------------------------------------------------

function editTransport(p: ProviderPatch, transportId: string, edit: (t: TransportPatch) => TransportPatch): ProviderPatch {
  const transports = { ...(p.transports ?? {}) };
  transports[transportId] = edit(transports[transportId] ?? {});
  return withKey(p, "transports", prune(transports));
}

export type TransportToggleField = "enabled" | "requireConfirmation" | "lockScreenEligible";

export function setTransportToggle(
  p: ProviderPatch,
  transportId: string,
  field: TransportToggleField,
  state: TriState,
): ProviderPatch {
  return editTransport(p, transportId, (t) => withKey(t, field, toggleValue(state)));
}

export type TransportValueField = "packageName" | "dataUri" | "baseUrl";

export function setTransportValue(
  p: ProviderPatch,
  transportId: string,
  field: TransportValueField,
  value: string | null,
): ProviderPatch {
  return editTransport(p, transportId, (t) => withKey(t, field, value ?? undefined));
}

/** `null` clears the mark (inherit); a string or `""` marks it with/without a note. */
export function setTransportMarkedUnavailable(
  p: ProviderPatch,
  transportId: string,
  mark: { note: string | null } | null,
): ProviderPatch {
  return editTransport(p, transportId, (t) => withKey(t, "markedUnavailable", mark ?? undefined));
}

/** Drops every override of one transport. */
export function clearTransportOverride(p: ProviderPatch, transportId: string): ProviderPatch {
  return editTransport(p, transportId, () => ({}));
}

// --- model level ------------------------------------------------------------

function editModel(p: ProviderPatch, modelId: string, edit: (m: ModelPatch) => ModelPatch): ProviderPatch {
  const models = { ...(p.models ?? {}) };
  models[modelId] = edit(models[modelId] ?? {});
  return withKey(p, "models", prune(models));
}

export function setModelToggle(
  p: ProviderPatch,
  modelId: string,
  field: "enabled" | "visibleToRouting",
  state: TriState,
): ProviderPatch {
  return editModel(p, modelId, (m) => withKey(m, field, toggleValue(state)));
}

type ModelValueFields = Pick<ModelPatch, "aliases" | "contextWindowTokens" | "usageExamples" | "routingPreference">;

export function setModelValue<K extends keyof ModelValueFields>(
  p: ProviderPatch,
  modelId: string,
  field: K,
  value: NonNullable<ModelValueFields[K]> | null,
): ProviderPatch {
  return editModel(p, modelId, (m) => withKey(m as Mutable<ModelPatch>, field, (value ?? undefined) as ModelPatch[K]));
}

export function clearModelOverride(p: ProviderPatch, modelId: string): ProviderPatch {
  return editModel(p, modelId, () => ({}));
}

export function setModelCapability(
  p: ProviderPatch,
  modelId: string,
  capability: ModelCapabilityId,
  state: TriState,
): ProviderPatch {
  return editModel(p, modelId, (m) => {
    const caps = withKey({ ...(m.capabilities ?? {}) }, capability, toggleValue(state));
    return withKey(m, "capabilities", Object.keys(caps).length ? caps : undefined);
  });
}
