/**
 * Sentences for the ChatGPT-plan screen. Pure. Each state says what is true and, where the user
 * can do something about it, what — without implying a fact LODNARB did not observe (no usage
 * reset time, no plan tier, no "connected" for an identity that was never validated).
 */

import type { SignOutResult } from "./credentials";
import type { DiscoveryResult } from "./models";
import { identityConnected, type ChatGptProfile } from "./profiles";
import type { SignInResult } from "./signin";

export type ProfileStatus =
  | "using_plan"
  | "usage_limited"
  | "plan_not_authorized"
  | "needs_reconnect"
  | "signed_out"
  | "not_signed_in";

export function profileStatus(p: ChatGptProfile): ProfileStatus {
  if (p.credentialState === "needs_reauth") return "needs_reconnect";
  if (p.credentialState === "none") return identityConnected(p) ? "signed_out" : "not_signed_in";
  if (p.planState !== "granted") return "plan_not_authorized";
  return p.usageLimited ? "usage_limited" : "using_plan";
}

export function describeProfileStatus(p: ChatGptProfile): string {
  switch (profileStatus(p)) {
    case "using_plan":
      return "Using ChatGPT plan";
    case "usage_limited":
      return "ChatGPT plan usage limit reached. LODNARB stops plan requests and does not switch to another billing mode.";
    case "plan_not_authorized":
      return p.planState === "scope_unreported"
        ? "Signed in. OpenAI did not report the granted permissions, so plan usage is not enabled."
        : "Signed in, but plan usage was not authorized for LODNARB. Reconnect to grant it.";
    case "needs_reconnect":
      return "Needs reconnect: the saved sign-in is no longer valid.";
    case "signed_out":
      return "Not connected. The account registration is kept, so Reconnect signs this same account back in.";
    case "not_signed_in":
      return "Not signed in yet. The registration is kept for the next attempt.";
  }
}

/**
 * The account's OPERATIONAL state in a few words: whether LODNARB can use it right now. Distinct
 * from which profile is selected (a signed-out profile can still be the selected one) and from
 * the catalog's policy for the ChatGPT provider (which says whether the transport is allowed at
 * all, not whether an account is connected).
 */
export function connectionSummary(p: ChatGptProfile): string {
  switch (profileStatus(p)) {
    case "using_plan":
      return "Connected · ChatGPT plan";
    case "usage_limited":
      return "Usage limited · ChatGPT plan";
    case "plan_not_authorized":
      return "Plan not authorized";
    case "needs_reconnect":
      return "Needs reconnect";
    case "signed_out":
      return "Signed out · account retained";
    case "not_signed_in":
      return "Not signed in · registration retained";
  }
}

export interface PlanAccountSummary {
  readonly text: string;
  /** A state the user can act on (reconnect, authorize, usage). Drawn as a warning. */
  readonly attention: boolean;
}

/**
 * The one line the Frontier providers root card shows for a provider with a plan-account
 * transport: the SELECTED profile's operational state, from the profile state machine. Never a
 * claim about providers that have no account concept — the caller asks only for one that does.
 */
export function planAccountSummary(
  profiles: readonly ChatGptProfile[],
  activeProfileId: string | null,
): PlanAccountSummary {
  if (profiles.length === 0) return { text: "ChatGPT plan · not signed in", attention: false };
  const active = profiles.find((p) => p.id === activeProfileId);
  if (!active) {
    return {
      text: `ChatGPT plan · ${profiles.length} saved account${profiles.length === 1 ? "" : "s"}, none selected`,
      attention: false,
    };
  }
  const status = profileStatus(active);
  return {
    text: connectionSummary(active) + (profiles.length > 1 ? ` · ${profiles.length} accounts` : ""),
    attention: status === "needs_reconnect" || status === "plan_not_authorized" || status === "usage_limited",
  };
}

export function accountLabel(p: ChatGptProfile): string {
  return p.email ?? p.displayName ?? `Account ${p.id.slice(0, 8)}`;
}

export function describeSignInResult(r: SignInResult): string {
  switch (r.kind) {
    case "signed_in":
      return r.planState === "granted" ? "Signed in. Using ChatGPT plan." : "Signed in. Plan usage is not authorized.";
    case "cancelled":
      return "Sign-in cancelled.";
    case "timeout":
      return "Sign-in timed out. Nothing was saved except an issued account registration, if one was returned.";
    case "superseded":
      return "That sign-in was replaced by a newer one.";
    case "browser_failed":
      return "Could not open the browser.";
    case "listener_failed":
      return "Could not start the local sign-in listener.";
    case "no_profile":
      return "That account no longer exists.";
    case "oauth_error":
      return r.error === "access_denied" ? "Sign-in was declined." : `OpenAI returned an error (${r.error}).`;
    case "callback_refused":
      return `The sign-in response was refused (${r.reason}).`;
    case "exchange_failed":
      return r.class === "invalid_grant"
        ? "The sign-in code was not accepted. The account registration is kept; try again."
        : `Could not complete sign-in (${r.class}).`;
    case "identity_rejected":
      return `The account identity could not be verified (${r.failure}). No credentials were saved.`;
    case "identity_mismatch":
      return "You signed in as a different account than this one. Nothing was changed.";
    case "storage_failed":
      return "Signed in, but the credentials could not be stored securely. Nothing was saved.";
  }
}

export function describeSignOut(r: SignOutResult): string {
  switch (r.revocation) {
    case "confirmed":
      return "Signed out. OpenAI confirmed the sign-in was revoked.";
    case "rejected":
      return "Signed out locally. OpenAI refused the revocation request.";
    case "not_confirmed":
    case "discovery_unavailable":
      return "Signed out locally. Remote revocation could not be confirmed.";
    case "no_endpoint":
      return "Signed out locally. OpenAI publishes no revocation endpoint.";
    case "token_unreadable":
      return "Signed out locally. The stored sign-in was unreadable, so it could not be revoked remotely.";
    case "nothing_to_revoke":
      return "Signed out.";
  }
}

export function describeDiscovery(r: DiscoveryResult): string {
  switch (r.status) {
    case "ok":
      return `Models refreshed: ${r.listed} available.`;
    case "not_authorized":
      return "Plan usage is not authorized for this account, so its models are not listed.";
    case "credentials":
      return r.reason === "needs_reauth" || r.reason === "secret_unreadable"
        ? "Reconnect this account to refresh its models."
        : `Could not get a valid sign-in (${r.reason}). Showing the last saved list.`;
    case "api_error":
      return r.class === "usage_limit"
        ? "ChatGPT plan usage limit reached."
        : `OpenAI returned ${r.code ?? r.class}. Showing the last saved list.`;
    case "malformed":
      return "OpenAI returned a model list LODNARB could not read. Showing the last saved list.";
  }
}
