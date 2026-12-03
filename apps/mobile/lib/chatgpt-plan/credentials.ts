/**
 * Per-profile secret sessions: read, single-flight refresh, store after sign-in, sign-out.
 *
 * ## Concurrency
 *
 * Every write to a profile's secret blob runs under that profile's lock, and a refresh is
 * additionally single-flight: concurrent callers join the one refresh in progress, so a
 * rotating refresh token is never presented twice. LODNARB has one JS runtime (the lock-screen
 * headless task shares the app's `ReactHost`), so an in-process lock is the serialization
 * point; the native store's generation compare-and-swap is the backstop that refuses a stale
 * writer if that ever stops being true.
 *
 * This is NOT the engine lock (`lib/llm/engine-owner.ts`), which serializes local inference
 * and has nothing to do with credentials.
 *
 * ## Failure is explicit
 *
 *   terminal   the grant is dead (invalid_grant / client refused) → `needs_reauth`. The blob
 *              is kept (its ID token is this profile's reauth hint); the registration is kept.
 *   transient  network / 5xx / 429 → credentials untouched, bounded retry, then reported.
 *   unreadable a blob the Keystore can no longer decrypt → `needs_reauth`. Never a crash,
 *              never a silent delete, never another billing mode.
 */

import { ACCESS_TOKEN_REFRESH_MARGIN_MS, planStateFor } from "./contract";
import { isTransientTokenError, type TokenError } from "./errors";
import type { FetchLike, OidcDiscovery } from "./oidc";
import * as profilesRepo from "./profiles";
import type { ChatGptProfile } from "./profiles";
import {
  parseSecretSession,
  refreshSession,
  revokeRefreshToken,
  type RevocationOutcome,
  type SecretSession,
} from "./tokens";
import { recordChatGptPlanTrace } from "./trace";

// ---------------------------------------------------------------------------
// Secure store port (LodnarbSecretStore.kt through lib/native/chatgpt-auth.ts)
// ---------------------------------------------------------------------------

export type SecretRead =
  | { readonly status: "ok"; readonly json: string; readonly generation: number }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly reason: string; readonly generation: number | null };

export type SecretWrite =
  | { readonly status: "ok"; readonly generation: number }
  | { readonly status: "conflict"; readonly currentGeneration: number | null }
  | { readonly status: "error"; readonly reason: string };

/** `expectedGeneration`: -1 = overwrite whatever is there, 0 = must be absent, n = must be exactly n. */
export interface SecretStorePort {
  read(ref: string): Promise<SecretRead>;
  write(ref: string, json: string, expectedGeneration: number): Promise<SecretWrite>;
  delete(ref: string): Promise<void>;
}

export const ANY_GENERATION = -1;

// ---------------------------------------------------------------------------

export type AccessTokenResult =
  | { readonly ok: true; readonly accessToken: string; readonly refreshed: boolean }
  | {
      readonly ok: false;
      readonly reason:
        | "no_profile"
        | "signed_out"
        | "signing_out"
        | "needs_reauth"
        | "secret_unreadable"
        | "transient"
        | "rejected"
        | "malformed_response"
        | "storage_failed";
      readonly code?: string | null;
    };

export type SignOutResult = {
  readonly revocation: RevocationOutcome | "token_unreadable" | "discovery_unavailable";
};

export interface CredentialDeps {
  readonly store: SecretStorePort;
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly discovery: () => Promise<OidcDiscovery>;
  readonly repo?: typeof profilesRepo;
  /** Delays between transient refresh attempts. Bounded: its length + 1 is the attempt cap. */
  readonly retryDelaysMs?: readonly number[];
}

export interface CredentialManager {
  /**
   * A usable access token for this profile, refreshing when it is near expiry (and the
   * server's `earliest_refresh_at` allows it). `rejectedAccessToken` is the token a 401 came
   * back for: a refresh is forced only if the stored token is still that one.
   */
  getAccessToken(profileId: string, opts?: { rejectedAccessToken?: string }): Promise<AccessTokenResult>;
  /** Stores a freshly signed-in session as this profile's blob (replacing any older one). */
  storeSession(profileId: string, session: SecretSession): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** The profile's retained ID token, for `id_token_hint` on ITS reauthorization only. */
  idTokenHint(profileId: string): Promise<string | null>;
  signOut(profileId: string): Promise<SignOutResult>;
}

export function createCredentialManager(deps: CredentialDeps): CredentialManager {
  const repo = deps.repo ?? profilesRepo;
  const delays = deps.retryDelaysMs ?? [1000, 3000];
  const locks = new Map<string, Promise<unknown>>();
  const refreshing = new Map<string, Promise<AccessTokenResult>>();
  const signingOut = new Set<string>();

  function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    locks.set(id, tail);
    void tail.then(() => {
      if (locks.get(id) === tail) locks.delete(id);
    });
    return run;
  }

  /** Reads this profile's blob; an unreadable or missing one is recorded as needs_reauth. */
  async function readSession(p: ChatGptProfile): Promise<{ session: SecretSession; generation: number } | AccessTokenResult> {
    if (!p.credentialRef) return { ok: false, reason: "signed_out" };
    const r = await deps.store.read(p.credentialRef);
    if (r.status === "ok") {
      const session = parseSecretSession(r.json);
      if (session) return { session, generation: r.generation };
      await repo.recordRefreshOutcome(p.id, "secret_malformed", "needs_reauth", deps.now());
      recordChatGptPlanTrace({ event: "secret_unreadable", profileId: p.id, outcome: "malformed" });
      return { ok: false, reason: "secret_unreadable" };
    }
    // The row says credentials exist and the store has none (or cannot decrypt them): the
    // user must reauthorize. Nothing is deleted here.
    const outcome = r.status === "missing" ? "secret_missing" : `secret_unreadable:${r.reason}`;
    await repo.recordRefreshOutcome(p.id, outcome, "needs_reauth", deps.now());
    recordChatGptPlanTrace({ event: "secret_unreadable", profileId: p.id, outcome });
    return { ok: false, reason: "secret_unreadable" };
  }

  const isResult = (v: unknown): v is AccessTokenResult => !!v && typeof v === "object" && "ok" in v;

  async function usableProfile(id: string): Promise<ChatGptProfile | AccessTokenResult> {
    if (signingOut.has(id)) return { ok: false, reason: "signing_out" };
    const p = await repo.getProfile(id);
    if (!p) return { ok: false, reason: "no_profile" };
    if (p.credentialState === "none") return { ok: false, reason: "signed_out" };
    if (p.credentialState === "needs_reauth") return { ok: false, reason: "needs_reauth" };
    return p;
  }

  function needsRefresh(s: SecretSession, now: number): "no" | "due" | "expired" {
    if (s.accessExpiresAt === null) return "no";
    if (now >= s.accessExpiresAt) return "expired";
    return now >= s.accessExpiresAt - ACCESS_TOKEN_REFRESH_MARGIN_MS ? "due" : "no";
  }

  async function doRefresh(id: string, rejected: string | undefined): Promise<AccessTokenResult> {
    const p = await usableProfile(id);
    if (isResult(p)) return p;
    const read = await readSession(p);
    if (isResult(read)) return read;
    const { session, generation } = read;
    const now = deps.now();
    // Another caller already refreshed under this lock: the rejected token is gone.
    if (rejected !== undefined && session.accessToken !== rejected) {
      return { ok: true, accessToken: session.accessToken, refreshed: false };
    }
    if (rejected === undefined) {
      const due = needsRefresh(session, now);
      if (due === "no") return { ok: true, accessToken: session.accessToken, refreshed: false };
      // Proactive refresh waits for the server's earliest_refresh_at while the token still works.
      if (due === "due" && session.earliestRefreshAt !== null && now < session.earliestRefreshAt) {
        return { ok: true, accessToken: session.accessToken, refreshed: false };
      }
    }

    let error: TokenError | null = null;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      if (attempt > 0) await deps.sleep(delays[attempt - 1]);
      if (signingOut.has(id)) return { ok: false, reason: "signing_out" };
      const r = await refreshSession(deps.fetch, p.clientId, session, deps.now);
      if (r.ok) {
        const w = await deps.store.write(p.credentialRef!, JSON.stringify(r.session), generation);
        if (w.status !== "ok") {
          // A stale writer must never overwrite rotated credentials; report and stop.
          await repo.recordRefreshOutcome(id, w.status === "conflict" ? "refresh_write_conflict" : "refresh_write_failed", null, deps.now());
          recordChatGptPlanTrace({ event: "refresh", profileId: id, outcome: `store_${w.status}` });
          return { ok: false, reason: "storage_failed" };
        }
        await repo.recordRefreshed(id, {
          grantedScopes: r.session.scopes,
          planState: planStateFor(r.session.scopes),
          accessExpiresAt: r.session.accessExpiresAt,
          earliestRefreshAt: r.session.earliestRefreshAt,
          earliestRefreshAtRaw: r.session.earliestRefreshAtRaw,
        }, deps.now());
        recordChatGptPlanTrace({ event: "refresh", profileId: id, outcome: "refreshed" });
        return { ok: true, accessToken: r.session.accessToken, refreshed: true };
      }
      error = r.error;
      if (!isTransientTokenError(r.error.class)) break;
    }
    const e = error!;
    const tag = `${e.class}${e.code ? `:${e.code}` : ""}`;
    if (e.class === "invalid_grant" || e.class === "client_rejected") {
      await repo.recordRefreshOutcome(id, `terminal:${tag}`, "needs_reauth", deps.now());
      recordChatGptPlanTrace({ event: "refresh", profileId: id, outcome: `terminal:${tag}` });
      return { ok: false, reason: "needs_reauth", code: e.code };
    }
    const reason = isTransientTokenError(e.class) ? "transient" : e.class === "malformed_response" ? "malformed_response" : "rejected";
    await repo.recordRefreshOutcome(id, `${reason}:${tag}`, null, deps.now());
    recordChatGptPlanTrace({ event: "refresh", profileId: id, outcome: `${reason}:${tag}` });
    return { ok: false, reason, code: e.code };
  }

  function refresh(id: string, rejected: string | undefined): Promise<AccessTokenResult> {
    const joined = refreshing.get(id);
    if (joined) return joined;
    const p = withLock(id, () => doRefresh(id, rejected));
    refreshing.set(id, p);
    void p.finally(() => {
      if (refreshing.get(id) === p) refreshing.delete(id);
    }).catch(() => undefined);
    return p;
  }

  return {
    async getAccessToken(id, opts = {}) {
      const p = await usableProfile(id);
      if (isResult(p)) return p;
      if (opts.rejectedAccessToken === undefined) {
        // Fast path without the lock: a token that is not due is simply returned.
        const read = await readSession(p);
        if (isResult(read)) return read;
        if (needsRefresh(read.session, deps.now()) === "no") {
          return { ok: true, accessToken: read.session.accessToken, refreshed: false };
        }
      }
      return refresh(id, opts.rejectedAccessToken);
    },

    storeSession(id, session) {
      return withLock(id, async () => {
        const p = await repo.getProfile(id);
        if (!p || !p.credentialRef) return { ok: false as const, reason: "no_profile" };
        const w = await deps.store.write(p.credentialRef, JSON.stringify(session), ANY_GENERATION);
        if (w.status !== "ok") return { ok: false as const, reason: w.status === "error" ? w.reason : "conflict" };
        return { ok: true as const };
      });
    },

    async idTokenHint(id) {
      const p = await repo.getProfile(id);
      // After sign-out the blob (and its ID token) is gone; never hint from anything else.
      if (!p || !p.credentialRef || p.credentialState === "none") return null;
      const r = await deps.store.read(p.credentialRef);
      if (r.status !== "ok") return null;
      return parseSecretSession(r.json)?.idToken ?? null;
    },

    async signOut(id) {
      // Stop new plan requests for this profile first, then let an in-flight refresh settle
      // so the token revoked is the CURRENT refresh token.
      signingOut.add(id);
      try {
        const inflight = refreshing.get(id);
        if (inflight) await inflight.catch(() => undefined);
        return await withLock(id, async () => {
          const p = await repo.getProfile(id);
          if (!p) return { revocation: "nothing_to_revoke" as const };
          let revocation: SignOutResult["revocation"] = "nothing_to_revoke";
          let refreshToken: string | null = null;
          if (p.credentialRef) {
            const r = await deps.store.read(p.credentialRef);
            if (r.status === "ok") refreshToken = parseSecretSession(r.json)?.refreshToken ?? null;
            else if (r.status === "unreadable") revocation = "token_unreadable";
          }
          if (refreshToken) {
            let endpoint: string | null = null;
            let discovered = true;
            try {
              endpoint = (await deps.discovery()).revocationEndpoint;
            } catch {
              discovered = false;
            }
            revocation = discovered ? await revokeRefreshToken(deps.fetch, endpoint, p.clientId, refreshToken) : "discovery_unavailable";
          }
          // Local sign-out completes regardless; an unconfirmed remote revocation is reported.
          if (p.credentialRef) await deps.store.delete(p.credentialRef);
          await repo.recordSignedOut(id, revocation, deps.now());
          recordChatGptPlanTrace({ event: "sign_out", profileId: id, outcome: revocation });
          return { revocation };
        });
      } finally {
        signingOut.delete(id);
      }
    },
  };
}
