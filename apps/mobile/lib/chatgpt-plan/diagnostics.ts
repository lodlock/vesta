/**
 * The "ChatGPT plan" diagnostics section. NONSECRET fields only: profile ids, a client-id
 * fingerprint (never the id itself), validation/scope/credential states, timestamps, outcome
 * classifications, model-discovery status and the selected slug. No token, code, verifier,
 * state, nonce, ID token, hint or authorization URL exists in anything this reads.
 */

import { sha256Utf8 } from "../crypto/sha256";
import { clientIdFingerprint } from "./contract";
import { pickerModels, selectedModelStatus } from "./models";
import {
  getActiveProfileId,
  identityConnected,
  listCachedModels,
  listProfiles,
  planUsageEnabled,
  type CachedModel,
  type ChatGptProfile,
} from "./profiles";
import { chatGptPlanTraces } from "./trace";
import { currentRemoteTurn, recentRemoteTurns } from "./remote-turn";

export interface ChatGptPlanDiagnostics {
  readonly nativeAvailable: boolean;
  readonly activeProfileId: string | null;
  readonly profiles: readonly { readonly profile: ChatGptProfile; readonly models: readonly CachedModel[] }[];
  readonly at: number;
}

export async function loadChatGptPlanDiagnostics(nativeAvailable: boolean, now = Date.now()): Promise<ChatGptPlanDiagnostics> {
  const profiles = await listProfiles();
  const withModels = await Promise.all(profiles.map(async (profile) => ({ profile, models: await listCachedModels(profile.id) })));
  return { nativeAvailable, activeProfileId: await getActiveProfileId(), profiles: withModels, at: now };
}

const iso = (ms: number | null) => (ms === null ? "not recorded" : new Date(ms).toISOString());

function remaining(at: number | null, now: number): string {
  if (at === null) return "not recorded";
  const s = Math.round((at - now) / 1000);
  return s >= 0 ? `${iso(at)} (in ${s}s)` : `${iso(at)} (${-s}s ago)`;
}

export function formatChatGptPlanSection(d: ChatGptPlanDiagnostics | null): string {
  const lines = ["ChatGPT plan (Sign in with ChatGPT)"];
  if (!d) return [...lines, "  not loaded"].join("\n");
  lines.push(`  native sign-in bridge: ${d.nativeAvailable ? "present" : "absent"}`);
  lines.push(`  profiles: ${d.profiles.length}; active: ${d.activeProfileId ?? "none"}`);
  for (const { profile: p, models } of d.profiles) {
    const sel = selectedModelStatus(p, models);
    lines.push(
      `  profile ${p.id}${p.id === d.activeProfileId ? " (active)" : ""}`,
      `    client: ${clientIdFingerprint(p.clientId, sha256Utf8)}`,
      `    identity validated: ${identityConnected(p) ? "yes" : "no"}; plan scope: ${p.planState}; plan usage enabled: ${planUsageEnabled(p) ? "yes" : "no"}`,
      `    credentials: ${p.credentialState}; access expiry: ${remaining(p.accessExpiresAt, d.at)}`,
      `    earliest_refresh_at: ${p.earliestRefreshAtRaw === null ? "not recorded" : `${iso(p.earliestRefreshAt)} (raw ${p.earliestRefreshAtRaw})`}`,
      `    last refresh: ${p.lastRefreshOutcome ?? "none"} at ${iso(p.lastRefreshAt)}`,
      `    last OAuth outcome: ${p.lastOAuthOutcome ?? "none"} at ${iso(p.lastOAuthAt)}; last revocation: ${p.lastRevocationOutcome ?? "none"}`,
      `    usage limited (observed): ${p.usageLimited ? `yes, last seen ${iso(p.lastUsageLimitAt)}` : "no"}; last error code: ${p.lastErrorCode ?? "none"}`,
      `    models: ${p.modelsStatus ?? "never fetched"}; listed ${pickerModels(models).length} of ${models.length}; fetched ${iso(p.modelsFetchedAt)}`,
      `    selected model: ${sel.kind === "none" ? "none" : sel.kind === "available" ? sel.model.slug : `${sel.slug} (UNAVAILABLE)`}`,
    );
  }
  // Remote chat turns: process-local, classifications and ids only — never a token, header,
  // prompt, history or response body.
  const active = currentRemoteTurn();
  lines.push(
    `  remote turn in flight: ${active ? `${active.turnId} (conversation ${active.conversationId}, profile ${active.profileId}${active.stopRequested ? ", stop requested" : ""})` : "none"}`,
  );
  const turns = recentRemoteTurns();
  if (turns.length) {
    lines.push("  recent remote turns (process-local; LODNARB-observed times incl. network):");
    for (const t of turns.slice(-8)) {
      lines.push(
        `    ${iso(t.at)} ${t.turnId} conv ${t.conversationId} msg ${t.userMessageId}`,
        `      profile ${t.profileId}; requested ${t.requestedModel}; server model ${t.responseModel ?? "not reported"}`,
        `      outcome ${t.outcome}; HTTP ${t.httpStatus ?? "none"}; code ${t.errorCode ?? "none"}; attempts ${t.attempts}${t.stopped ? "; stopped by user" : ""}`,
        `      request ${t.requestId ?? "not reported"}; response ${t.responseId ?? "not reported"}`,
        `      TTFT ${t.ttftMs === null ? "no text" : `${t.ttftMs}ms`}; total ${t.totalMs === null ? "not recorded" : `${t.totalMs}ms`}; usage ${t.usage ?? "not reported"}`,
      );
    }
  }
  const traces = chatGptPlanTraces();
  if (traces.length) {
    lines.push("  recent events:");
    for (const t of traces.slice(-12)) lines.push(`    ${iso(t.at)} ${t.event} ${t.profileId ?? "-"} ${t.outcome}`);
  }
  return lines.join("\n");
}
