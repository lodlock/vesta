/**
 * Account-scoped model discovery: `GET https://api.openai.com/v1/models` with the profile's
 * OAuth access token, read as `.models[]`.
 *
 * A separate dynamic layer, NOT the frontier catalog: these models belong to one account
 * registration, change with it, and are never written into the shipped/global catalog or its
 * user overlay. The cache keeps the server's order; the picker shows `display_name` for entries
 * whose `visibility` is `"list"`; `slug` is the value a later inference request will send.
 *
 * A selected model that disappears is reported as unavailable. Nothing substitutes another.
 */

import { MODELS_ENDPOINT } from "./contract";
import type { CredentialManager } from "./credentials";
import { classifyApiError, type ApiErrorClass } from "./errors";
import type { FetchLike } from "./oidc";
import * as profilesRepo from "./profiles";
import { identityConnected, type CachedModel, type ChatGptProfile } from "./profiles";
import { recordChatGptPlanTrace } from "./trace";

export interface DiscoveredModel {
  readonly slug: string;
  readonly displayName: string;
  readonly visibility: string;
}

/** `.models[]` → entries with a string slug, display name and visibility. Null if there is no array. */
export function parseModelsResponse(body: unknown): { models: DiscoveredModel[]; skipped: number } | null {
  if (!body || typeof body !== "object") return null;
  const list = (body as { models?: unknown }).models;
  if (!Array.isArray(list)) return null;
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const m of list) {
    const o = m && typeof m === "object" ? (m as Record<string, unknown>) : null;
    if (!o || typeof o.slug !== "string" || !o.slug || typeof o.display_name !== "string"
        || typeof o.visibility !== "string" || seen.has(o.slug)) {
      skipped += 1;
      continue;
    }
    seen.add(o.slug);
    models.push({ slug: o.slug, displayName: o.display_name, visibility: o.visibility });
  }
  return { models, skipped };
}

/** What the picker offers: `visibility == "list"` only, server order kept. */
export function pickerModels<T extends { visibility: string }>(models: readonly T[]): T[] {
  return models.filter((m) => m.visibility === "list");
}

export type SelectedModelStatus =
  | { readonly kind: "none" }
  | { readonly kind: "available"; readonly model: CachedModel }
  /** Saved slug no longer offered by the account's catalog. Never replaced automatically. */
  | { readonly kind: "unavailable"; readonly slug: string };

export function selectedModelStatus(profile: ChatGptProfile, cached: readonly CachedModel[]): SelectedModelStatus {
  const slug = profile.selectedModelSlug;
  if (!slug) return { kind: "none" };
  const m = pickerModels(cached).find((x) => x.slug === slug);
  return m ? { kind: "available", model: m } : { kind: "unavailable", slug };
}

export type DiscoveryResult =
  | { readonly status: "ok"; readonly listed: number; readonly total: number; readonly skipped: number }
  | { readonly status: "not_authorized"; readonly reason: string }
  | { readonly status: "credentials"; readonly reason: string }
  | { readonly status: "api_error"; readonly class: ApiErrorClass; readonly code: string | null; readonly httpStatus: number | null }
  | { readonly status: "malformed" };

export interface DiscoveryDeps {
  readonly fetch: FetchLike;
  readonly credentials: CredentialManager;
  readonly now: () => number;
  readonly repo?: typeof profilesRepo;
}

async function getModels(fetchImpl: FetchLike, token: string): Promise<{ status: number | null; body: unknown }> {
  let res;
  try {
    res = await fetchImpl(MODELS_ENDPOINT, { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  } catch {
    return { status: null, body: null };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

/** Refreshes one profile's cache. On any failure the previous cache stays (shown as stale). */
export async function discoverModels(deps: DiscoveryDeps, profileId: string): Promise<DiscoveryResult> {
  const repo = deps.repo ?? profilesRepo;
  const p = await repo.getProfile(profileId);
  if (!p || !identityConnected(p)) return { status: "not_authorized", reason: "identity_not_validated" };
  if (p.planState !== "granted") return { status: "not_authorized", reason: `plan_${p.planState}` };

  const finish = async (r: DiscoveryResult): Promise<DiscoveryResult> => {
    const status = r.status === "ok" ? "ok" : r.status === "api_error" ? `error:${r.class}${r.code ? `:${r.code}` : ""}` : r.status;
    if (r.status !== "ok") await repo.setModelsStatus(profileId, status, deps.now());
    recordChatGptPlanTrace({ event: "models", profileId, outcome: r.status === "ok" ? `ok:${r.listed}/${r.total}` : status });
    return r;
  };

  let token = await deps.credentials.getAccessToken(profileId);
  if (!token.ok) return finish({ status: "credentials", reason: token.reason });
  let res = await getModels(deps.fetch, token.accessToken);
  if (res.status === 401) {
    // One refresh-and-retry, forced only if the stored token is still the rejected one.
    token = await deps.credentials.getAccessToken(profileId, { rejectedAccessToken: token.accessToken });
    if (!token.ok) return finish({ status: "credentials", reason: token.reason });
    res = await getModels(deps.fetch, token.accessToken);
  }
  if (res.status !== 200) {
    const e = classifyApiError(res.status, res.body);
    // Observed state only: no reset time is implied or stored.
    await repo.recordApiError(profileId, e.code, e.class === "usage_limit", deps.now());
    return finish({ status: "api_error", class: e.class, code: e.code, httpStatus: e.status });
  }
  const parsed = parseModelsResponse(res.body);
  if (!parsed) return finish({ status: "malformed" });
  await repo.replaceModels(profileId, parsed.models, deps.now());
  return finish({ status: "ok", listed: pickerModels(parsed.models).length, total: parsed.models.length, skipped: parsed.skipped });
}
