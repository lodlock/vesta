/**
 * ChatGPT-plan account registrations (migration 18): the one module that touches the
 * `chatgpt_plan_*` tables. NONSECRET metadata only — tokens live in the native secure store,
 * named here only by an opaque `credential_ref`.
 *
 * ## Ownership
 *
 *   profile id     LODNARB's own stable id (uuid). Never derived from email or subject.
 *   client_id      the id OpenAI ISSUED for this registration. Saved before the code exchange,
 *                  so it survives an `invalid_grant`. One row per issued id.
 *   (iss, sub)     the validated identity, NULL until an ID token passed validation. A
 *                  reauthorization must reproduce it before credentials are replaced.
 *   credential_ref the secure-store key of THIS profile's secret blob. A blob is only ever
 *                  read and written through its own profile row, so profile A's client id is
 *                  never combined with profile B's tokens.
 *
 * Identity and plan permission are separate columns (`subject` vs `plan_state`) and neither is
 * inferred from the other.
 */

import { getConfig, getDatabase, setConfig } from "../storage/database";
import { DYNAMIC_CLIENT_ID, type PlanState } from "./contract";

export type ProfilePlanState = PlanState | "unknown";
export type CredentialState =
  /** No secret session (never signed in, or signed out). */
  | "none"
  /** A secret session is stored. */
  | "present"
  /** The grant was refused, or the stored blob could not be read: reauthorize. */
  | "needs_reauth";

export interface ChatGptProfile {
  readonly id: string;
  readonly clientId: string;
  readonly issuer: string | null;
  readonly subject: string | null;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly grantedScopes: readonly string[] | null;
  readonly planState: ProfilePlanState;
  readonly credentialRef: string | null;
  readonly credentialState: CredentialState;
  readonly accessExpiresAt: number | null;
  readonly earliestRefreshAt: number | null;
  readonly earliestRefreshAtRaw: string | null;
  readonly lastRefreshAt: number | null;
  readonly lastRefreshOutcome: string | null;
  readonly lastOAuthOutcome: string | null;
  readonly lastOAuthAt: number | null;
  readonly lastRevocationOutcome: string | null;
  readonly lastAuthorizedHostId: string | null;
  readonly selectedModelSlug: string | null;
  readonly usageLimited: boolean;
  readonly lastUsageLimitAt: number | null;
  readonly lastErrorCode: string | null;
  readonly modelsStatus: string | null;
  readonly modelsFetchedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Identity validated: an ID token for this registration passed every check. */
export const identityConnected = (p: ChatGptProfile): boolean => p.issuer !== null && p.subject !== null;
/** Plan usage authorized AND usable credentials present. Never inferred from identity. */
export const planUsageEnabled = (p: ChatGptProfile): boolean => p.planState === "granted" && p.credentialState === "present";

interface Row {
  id: string;
  client_id: string;
  issuer: string | null;
  subject: string | null;
  email: string | null;
  display_name: string | null;
  granted_scopes: string | null;
  plan_state: string;
  credential_ref: string | null;
  credential_state: string;
  access_expires_at: number | null;
  earliest_refresh_at: number | null;
  earliest_refresh_at_raw: string | null;
  last_refresh_at: number | null;
  last_refresh_outcome: string | null;
  last_oauth_outcome: string | null;
  last_oauth_at: number | null;
  last_revocation_outcome: string | null;
  last_authorized_host_id: string | null;
  selected_model_slug: string | null;
  usage_limited: number;
  last_usage_limit_at: number | null;
  last_error_code: string | null;
  models_status: string | null;
  models_fetched_at: number | null;
  created_at: number;
  updated_at: number;
}

const PLAN_STATES: readonly ProfilePlanState[] = ["unknown", "granted", "not_granted", "scope_unreported"];
const CREDENTIAL_STATES: readonly CredentialState[] = ["none", "present", "needs_reauth"];

function scopesOf(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) && v.every((s) => typeof s === "string") ? v : null;
  } catch {
    return null;
  }
}

function fromRow(r: Row): ChatGptProfile {
  return {
    id: r.id,
    clientId: r.client_id,
    issuer: r.issuer,
    subject: r.subject,
    email: r.email,
    displayName: r.display_name,
    grantedScopes: scopesOf(r.granted_scopes),
    // An unrecognised stored value reads as the least-privileged state, never as granted.
    planState: (PLAN_STATES as readonly string[]).includes(r.plan_state) ? (r.plan_state as ProfilePlanState) : "unknown",
    credentialRef: r.credential_ref,
    credentialState: (CREDENTIAL_STATES as readonly string[]).includes(r.credential_state)
      ? (r.credential_state as CredentialState)
      : "needs_reauth",
    accessExpiresAt: r.access_expires_at,
    earliestRefreshAt: r.earliest_refresh_at,
    earliestRefreshAtRaw: r.earliest_refresh_at_raw,
    lastRefreshAt: r.last_refresh_at,
    lastRefreshOutcome: r.last_refresh_outcome,
    lastOAuthOutcome: r.last_oauth_outcome,
    lastOAuthAt: r.last_oauth_at,
    lastRevocationOutcome: r.last_revocation_outcome,
    lastAuthorizedHostId: r.last_authorized_host_id,
    selectedModelSlug: r.selected_model_slug,
    usageLimited: r.usage_limited === 1,
    lastUsageLimitAt: r.last_usage_limit_at,
    lastErrorCode: r.last_error_code,
    modelsStatus: r.models_status,
    modelsFetchedAt: r.models_fetched_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** The secure-store key for a profile's secret blob. Opaque; carries nothing but the profile id. */
export function credentialRefFor(profileId: string): string {
  return `chatgpt-plan.${profileId}`;
}

export async function listProfiles(): Promise<ChatGptProfile[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<Row>("SELECT * FROM chatgpt_plan_profiles ORDER BY created_at, id");
  return rows.map(fromRow);
}

export async function getProfile(id: string): Promise<ChatGptProfile | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<Row>("SELECT * FROM chatgpt_plan_profiles WHERE id = ?", id);
  return row ? fromRow(row) : null;
}

export async function findProfileByClientId(clientId: string): Promise<ChatGptProfile | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<Row>("SELECT * FROM chatgpt_plan_profiles WHERE client_id = ?", clientId);
  return row ? fromRow(row) : null;
}

/**
 * Saves a NEW registration the moment its issued client id is known — before the code is
 * exchanged — so an `invalid_grant` loses the code but keeps the registration.
 */
export async function createRegistration(r: { id: string; clientId: string; hostId: string; now: number }): Promise<ChatGptProfile> {
  if (r.clientId === DYNAMIC_CLIENT_ID) throw new Error("dynamic_agent_client is not an issued client id");
  const db = await getDatabase();
  await db.runAsync(
    `INSERT INTO chatgpt_plan_profiles (id, client_id, plan_state, credential_ref, credential_state,
       last_oauth_outcome, last_oauth_at, last_authorized_host_id, created_at, updated_at)
     VALUES (?, ?, 'unknown', ?, 'none', 'registered', ?, ?, ?, ?)`,
    r.id, r.clientId, credentialRefFor(r.id), r.now, r.hostId, r.now, r.now,
  );
  const saved = await getProfile(r.id);
  if (!saved) throw new Error("registration was not saved");
  return saved;
}

export interface SessionMeta {
  readonly grantedScopes: readonly string[] | null;
  readonly planState: PlanState;
  readonly accessExpiresAt: number | null;
  readonly earliestRefreshAt: number | null;
  readonly earliestRefreshAtRaw: string | null;
}

/** After a validated sign-in: identity + session metadata + credentials present. */
export async function recordSignedIn(id: string, x: {
  issuer: string; subject: string; email: string | null; displayName: string | null;
  session: SessionMeta; hostId: string; outcome: string; now: number;
}): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    `UPDATE chatgpt_plan_profiles SET issuer = ?, subject = ?, email = ?, display_name = ?, granted_scopes = ?,
       plan_state = ?, credential_ref = ?, credential_state = 'present', access_expires_at = ?, earliest_refresh_at = ?,
       earliest_refresh_at_raw = ?, last_oauth_outcome = ?, last_oauth_at = ?, last_authorized_host_id = ?,
       usage_limited = 0, last_error_code = NULL, updated_at = ?
     WHERE id = ?`,
    x.issuer, x.subject, x.email, x.displayName,
    x.session.grantedScopes === null ? null : JSON.stringify(x.session.grantedScopes),
    x.session.planState, credentialRefFor(id), x.session.accessExpiresAt, x.session.earliestRefreshAt,
    x.session.earliestRefreshAtRaw, x.outcome, x.now, x.hostId, x.now, id,
  );
}

/** After a successful refresh: mirror the new session's nonsecret fields. */
export async function recordRefreshed(id: string, session: SessionMeta, now: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    `UPDATE chatgpt_plan_profiles SET granted_scopes = ?, plan_state = ?, credential_state = 'present',
       access_expires_at = ?, earliest_refresh_at = ?, earliest_refresh_at_raw = ?, last_refresh_at = ?,
       last_refresh_outcome = 'refreshed', updated_at = ?
     WHERE id = ?`,
    session.grantedScopes === null ? null : JSON.stringify(session.grantedScopes), session.planState,
    session.accessExpiresAt, session.earliestRefreshAt, session.earliestRefreshAtRaw, now, now, id,
  );
}

export async function recordRefreshOutcome(id: string, outcome: string, credentialState: CredentialState | null, now: number): Promise<void> {
  const db = await getDatabase();
  if (credentialState) {
    await db.runAsync(
      "UPDATE chatgpt_plan_profiles SET last_refresh_outcome = ?, last_refresh_at = ?, credential_state = ?, updated_at = ? WHERE id = ?",
      outcome, now, credentialState, now, id,
    );
  } else {
    await db.runAsync(
      "UPDATE chatgpt_plan_profiles SET last_refresh_outcome = ?, last_refresh_at = ?, updated_at = ? WHERE id = ?",
      outcome, now, now, id,
    );
  }
}

export async function setCredentialState(id: string, state: CredentialState, now: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("UPDATE chatgpt_plan_profiles SET credential_state = ?, updated_at = ? WHERE id = ?", state, now, id);
}

export async function recordOAuthOutcome(id: string, outcome: string, now: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "UPDATE chatgpt_plan_profiles SET last_oauth_outcome = ?, last_oauth_at = ?, updated_at = ? WHERE id = ?",
    outcome, now, now, id,
  );
}

/**
 * Signed out: secret session gone, registration kept. Session-derived metadata is cleared so
 * nothing reads as if a token still existed; identity and the issued client id stay, which is
 * what a later reauthorization of this registration needs.
 */
export async function recordSignedOut(id: string, revocation: string, now: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    `UPDATE chatgpt_plan_profiles SET credential_state = 'none', access_expires_at = NULL, earliest_refresh_at = NULL,
       earliest_refresh_at_raw = NULL, last_revocation_outcome = ?, last_oauth_outcome = 'signed_out', last_oauth_at = ?,
       updated_at = ?
     WHERE id = ?`,
    revocation, now, now, id,
  );
}

/** A structured API error code; `usageLimited` records only what was observed, never a reset time. */
export async function recordApiError(id: string, code: string | null, usageLimited: boolean, now: number): Promise<void> {
  const db = await getDatabase();
  if (usageLimited) {
    await db.runAsync(
      "UPDATE chatgpt_plan_profiles SET last_error_code = ?, usage_limited = 1, last_usage_limit_at = ?, updated_at = ? WHERE id = ?",
      code, now, now, id,
    );
  } else {
    await db.runAsync("UPDATE chatgpt_plan_profiles SET last_error_code = ?, updated_at = ? WHERE id = ?", code, now, id);
  }
}

/**
 * Leave an observed usage-limit pause. Called on a completed plan response, and when the user
 * explicitly chooses Try again — never on a timer, since no reset time is known.
 */
export async function clearUsageLimited(id: string, now: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "UPDATE chatgpt_plan_profiles SET usage_limited = 0, updated_at = ? WHERE id = ? AND usage_limited = 1",
    now, id,
  );
}

export async function setSelectedModel(id: string, slug: string | null, now: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("UPDATE chatgpt_plan_profiles SET selected_model_slug = ?, updated_at = ? WHERE id = ?", slug, now, id);
}

// ---------------------------------------------------------------------------
// Account-scoped model cache
// ---------------------------------------------------------------------------

export interface CachedModel {
  readonly position: number;
  readonly slug: string;
  readonly displayName: string;
  readonly visibility: string;
  readonly fetchedAt: number;
}

/** Replaces a profile's whole cache in one transaction, keeping the server's order. */
export async function replaceModels(
  profileId: string,
  models: readonly { slug: string; displayName: string; visibility: string }[],
  fetchedAt: number,
): Promise<void> {
  const db = await getDatabase();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM chatgpt_plan_models WHERE profile_id = ?", profileId);
    for (const [i, m] of models.entries()) {
      await db.runAsync(
        "INSERT INTO chatgpt_plan_models (profile_id, position, slug, display_name, visibility, fetched_at) VALUES (?, ?, ?, ?, ?, ?)",
        profileId, i, m.slug, m.displayName, m.visibility, fetchedAt,
      );
    }
    await db.runAsync(
      `UPDATE chatgpt_plan_profiles SET models_status = 'ok', models_fetched_at = ?, last_error_code = NULL,
         usage_limited = 0, updated_at = ? WHERE id = ?`,
      fetchedAt, fetchedAt, profileId,
    );
  });
}

export async function setModelsStatus(profileId: string, status: string, now: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("UPDATE chatgpt_plan_profiles SET models_status = ?, updated_at = ? WHERE id = ?", status, now, profileId);
}

export async function listCachedModels(profileId: string): Promise<CachedModel[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{ position: number; slug: string; display_name: string; visibility: string; fetched_at: number }>(
    "SELECT position, slug, display_name, visibility, fetched_at FROM chatgpt_plan_models WHERE profile_id = ? ORDER BY position",
    profileId,
  );
  return rows.map((r) => ({ position: r.position, slug: r.slug, displayName: r.display_name, visibility: r.visibility, fetchedAt: r.fetched_at }));
}

// ---------------------------------------------------------------------------
// Active profile
// ---------------------------------------------------------------------------

const ACTIVE_KEY = "chatgpt_plan_active_profile";

export async function getActiveProfileId(): Promise<string | null> {
  const v = await getConfig(ACTIVE_KEY);
  return v && v.length > 0 ? v : null;
}

/** Only an existing profile can be made active; switching never deletes another profile. */
export async function setActiveProfileId(id: string | null): Promise<void> {
  if (id !== null && !(await getProfile(id))) throw new Error("No such ChatGPT profile");
  await setConfig(ACTIVE_KEY, id ?? "");
}
