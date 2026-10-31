/**
 * One "Continue with ChatGPT" attempt, end to end:
 *
 *   loopback listener (127.0.0.1, ephemeral port) started FIRST
 *   → system browser on the authorization URL
 *   → callback (state checked natively and here)
 *   → new registration: issued client id saved BEFORE the exchange
 *   → code exchange (issued client id, PKCE verifier, exact redirect URI, resource)
 *   → ID token validated (JWKS signature, issuer, aud == issued id, exp, nonce, sub)
 *   → reauthorization: validated (iss, sub) must match the profile, or nothing is replaced
 *   → secret session stored in the Keystore-backed store, nonsecret metadata in SQLite
 *   → only now may the profile become active
 *
 * One transaction at a time: starting another supersedes (cancels) the previous one.
 * Nothing here logs the authorization URL, the code, the verifier, state, nonce or any token.
 */

import { PLAN_SCOPE, SIGN_IN_TIMEOUT_MS, callbackUri, planStateFor } from "./contract";
import { buildAuthorizationUrl, interpretCallback, type AttemptKind, type CallbackParams } from "./authorize";
import type { CredentialManager } from "./credentials";
import type { TokenErrorClass } from "./errors";
import type { FetchLike, IdTokenFailure, OidcClient } from "./oidc";
import { newAttemptSecrets, randomUrlToken, type RandomBytes } from "./pkce";
import * as profilesRepo from "./profiles";
import { exchangeCode, revokeRefreshToken } from "./tokens";
import { recordChatGptPlanTrace } from "./trace";
import type { PlanState } from "./contract";

export type CallbackWait =
  | { readonly status: "callback"; readonly params: CallbackParams }
  | { readonly status: "timeout" | "cancelled" | "superseded" | "unknown_transaction" };

/** The loopback + host-id half of the native bridge. */
export interface SignInNativePort {
  getHostId(): Promise<string>;
  startCallbackListener(txId: string, expectedState: string, timeoutMs: number): Promise<{ port: number }>;
  awaitCallback(txId: string): Promise<CallbackWait>;
  cancelCallbackListener(txId: string): Promise<void>;
}

export interface SignInDeps {
  readonly native: SignInNativePort;
  readonly openBrowser: (url: string) => Promise<void>;
  readonly fetch: FetchLike;
  readonly oidc: OidcClient;
  readonly credentials: CredentialManager;
  readonly now: () => number;
  readonly random: RandomBytes;
  readonly newProfileId: () => string;
  readonly repo?: typeof profilesRepo;
}

export type SignInRequest = { readonly kind: "new" } | { readonly kind: "reauth"; readonly profileId: string };

export type SignInResult =
  | { readonly kind: "signed_in"; readonly profileId: string; readonly planState: PlanState; readonly newRegistration: boolean }
  | { readonly kind: "cancelled" | "timeout" | "superseded" }
  | { readonly kind: "browser_failed" }
  | { readonly kind: "listener_failed"; readonly reason: string }
  | { readonly kind: "no_profile" }
  | { readonly kind: "oauth_error"; readonly error: string; readonly profileId: string | null }
  | { readonly kind: "callback_refused"; readonly reason: string; readonly profileId: string | null }
  /** The code was refused; a newly issued registration is KEPT for a fresh attempt. */
  | { readonly kind: "exchange_failed"; readonly class: TokenErrorClass; readonly code: string | null; readonly profileId: string | null }
  | { readonly kind: "identity_rejected"; readonly failure: IdTokenFailure | "missing_id_token" | "oidc_unavailable"; readonly profileId: string | null }
  /** A reauthorization signed in as someone else. The profile's credentials are untouched. */
  | { readonly kind: "identity_mismatch"; readonly profileId: string }
  | { readonly kind: "storage_failed"; readonly profileId: string; readonly reason: string };

export interface SignInCoordinator {
  signIn(req: SignInRequest): Promise<SignInResult>;
  /** Cancels the active attempt (shuts the listener down and invalidates its transaction). */
  cancel(): Promise<void>;
  activeTransaction(): { readonly txId: string; readonly kind: SignInRequest["kind"] } | null;
}

export function createSignInCoordinator(deps: SignInDeps): SignInCoordinator {
  const repo = deps.repo ?? profilesRepo;
  let active: { txId: string; kind: SignInRequest["kind"] } | null = null;
  /** Why a transaction ended from OUTSIDE its own flow. Checked before anything else is read. */
  const ended = new Map<string, "cancelled" | "superseded">();

  const record = async (r: SignInResult): Promise<SignInResult> => {
    const profileId = "profileId" in r ? r.profileId : null;
    const outcome = r.kind === "exchange_failed" ? `exchange_failed:${r.class}${r.code ? `:${r.code}` : ""}`
      : r.kind === "identity_rejected" ? `identity_rejected:${r.failure}`
      : r.kind === "oauth_error" ? `oauth_error:${r.error}`
      : r.kind === "callback_refused" ? `callback_refused:${r.reason}`
      : r.kind === "signed_in" ? `signed_in:${r.planState}`
      : r.kind;
    if (profileId && r.kind !== "signed_in") await repo.recordOAuthOutcome(profileId, outcome, deps.now()).catch(() => undefined);
    recordChatGptPlanTrace({ event: "sign_in_result", profileId, outcome });
    return r;
  };

  async function run(req: SignInRequest, txId: string): Promise<SignInResult> {
    let attempt: AttemptKind = { kind: "new" };
    let existingProfileId: string | null = null;
    if (req.kind === "reauth") {
      const p = await repo.getProfile(req.profileId);
      if (!p) return { kind: "no_profile" };
      existingProfileId = p.id;
      attempt = {
        kind: "reauth",
        profileId: p.id,
        clientId: p.clientId,
        // Hints belong to THIS profile only, and never come from a signed-out session.
        idTokenHint: await deps.credentials.idTokenHint(p.id),
        loginHint: p.email,
      };
    }

    const hostId = await deps.native.getHostId();
    const secrets = newAttemptSecrets(deps.random);
    let port: number;
    try {
      ({ port } = await deps.native.startCallbackListener(txId, secrets.state, SIGN_IN_TIMEOUT_MS));
    } catch (err) {
      return { kind: "listener_failed", reason: err instanceof Error && err.name ? err.name : "start_failed" };
    }
    const redirectUri = callbackUri(port);
    recordChatGptPlanTrace({ event: "sign_in_started", profileId: existingProfileId, outcome: attempt.kind });

    try {
      await deps.openBrowser(buildAuthorizationUrl({ attempt, hostId, redirectUri, state: secrets.state, nonce: secrets.nonce, challenge: secrets.challenge }));
    } catch {
      await deps.native.cancelCallbackListener(txId).catch(() => undefined);
      return { kind: "browser_failed" };
    }

    let wait: CallbackWait;
    try {
      wait = await deps.native.awaitCallback(txId);
    } catch {
      return { kind: "listener_failed", reason: "await_failed" };
    }
    const endedBy = ended.get(txId);
    if (endedBy || active?.txId !== txId) return { kind: endedBy ?? "superseded" };
    if (wait.status !== "callback") {
      return wait.status === "unknown_transaction" ? { kind: "listener_failed", reason: "unknown_transaction" } : { kind: wait.status };
    }

    const cb = interpretCallback(attempt, secrets.state, wait.params);
    if (cb.kind === "oauth_error") return { kind: "oauth_error", error: cb.error, profileId: existingProfileId };
    if (cb.kind === "refused") return { kind: "callback_refused", reason: cb.reason, profileId: existingProfileId };

    // A new registration's issued client id is retained BEFORE the exchange. If OpenAI handed
    // back a client id this install already has, that registration is the one being used.
    let profileId = existingProfileId;
    let newRegistration = false;
    if (cb.newlyIssued) {
      const known = await repo.findProfileByClientId(cb.clientId);
      if (known) {
        profileId = known.id;
      } else {
        profileId = deps.newProfileId();
        await repo.createRegistration({ id: profileId, clientId: cb.clientId, hostId, now: deps.now() });
        newRegistration = true;
        recordChatGptPlanTrace({ event: "registration_saved", profileId, outcome: "issued_client_saved" });
      }
    }
    const pid = profileId!;

    const ex = await exchangeCode(deps.fetch, { clientId: cb.clientId, code: cb.code, verifier: secrets.verifier, redirectUri }, deps.now);
    if (!ex.ok) return { kind: "exchange_failed", class: ex.error.class, code: ex.error.code, profileId: pid };
    const session = ex.session;
    if (!session.idToken) return { kind: "identity_rejected", failure: "missing_id_token", profileId: pid };

    let validated;
    try {
      validated = await deps.oidc.validate(session.idToken, { audience: cb.clientId, nonce: secrets.nonce, nowMs: deps.now() });
    } catch {
      return { kind: "identity_rejected", failure: "oidc_unavailable", profileId: pid };
    }
    if (!validated.ok) return { kind: "identity_rejected", failure: validated.failure, profileId: pid };
    const id = validated.identity;

    const profile = await repo.getProfile(pid);
    if (!profile) return { kind: "no_profile" };
    if (profile.subject !== null && (profile.issuer !== id.issuer || profile.subject !== id.subject)) {
      // Someone else signed in. Leave this profile's credentials exactly as they were and
      // give back the grant we will not use.
      try {
        const d = await deps.oidc.discovery();
        await revokeRefreshToken(deps.fetch, d.revocationEndpoint, cb.clientId, session.refreshToken);
      } catch {
        // Best effort only.
      }
      return { kind: "identity_mismatch", profileId: pid };
    }

    // A cancel that landed during the exchange still wins: the transaction is invalid, so its
    // tokens are not stored (a retained new registration stays, as after invalid_grant).
    const cancelledLate = ended.get(txId);
    if (cancelledLate) return { kind: cancelledLate };

    const stored = await deps.credentials.storeSession(pid, session);
    if (!stored.ok) return { kind: "storage_failed", profileId: pid, reason: stored.reason };
    const planState = planStateFor(session.scopes);
    await repo.recordSignedIn(pid, {
      issuer: id.issuer,
      subject: id.subject,
      email: id.email,
      displayName: id.name,
      session: {
        grantedScopes: session.scopes,
        planState,
        accessExpiresAt: session.accessExpiresAt,
        earliestRefreshAt: session.earliestRefreshAt,
        earliestRefreshAtRaw: session.earliestRefreshAtRaw,
      },
      hostId,
      outcome: `signed_in:${planState}`,
      now: deps.now(),
    });
    // Validated and stored — only now may it become the active profile. A completed new
    // sign-in (first account or Add account) becomes active; a reconnect of an inactive
    // profile does not switch accounts behind the user's back.
    if (req.kind === "new" || (await repo.getActiveProfileId()) === null) await repo.setActiveProfileId(pid);
    return { kind: "signed_in", profileId: pid, planState, newRegistration };
  }

  return {
    async signIn(req) {
      if (active) {
        const old = active.txId;
        active = null;
        ended.set(old, "superseded");
        await deps.native.cancelCallbackListener(old).catch(() => undefined);
      }
      const txId = randomUrlToken(deps.random, 16);
      active = { txId, kind: req.kind };
      try {
        return await record(await run(req, txId));
      } finally {
        if (active?.txId === txId) active = null;
        ended.delete(txId);
      }
    },
    async cancel() {
      if (!active) return;
      const txId = active.txId;
      active = null;
      ended.set(txId, "cancelled");
      await deps.native.cancelCallbackListener(txId).catch(() => undefined);
    },
    activeTransaction: () => active,
  };
}

/** Exposed for the UI's explanation of a plan state. */
export const PLAN_SCOPE_NAME = PLAN_SCOPE;
