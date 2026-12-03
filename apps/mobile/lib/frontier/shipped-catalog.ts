/**
 * The SHIPPED frontier provider catalog: the immutable base layer.
 *
 * Only behavior that was physically established on a device is encoded as observed/verified.
 * Everything else is `unknown` — no package name, endpoint, plan, model list or API capability
 * is guessed. Facts that follow from how LODNARB itself builds a handoff (it sends `text/plain`,
 * an intent has no return channel) are `shipped`/`declared`, not `device_verified`.
 *
 * No shipped provider lists models: a consumer-app handoff does not select a model, and no
 * model identity was established for any of these apps.
 *
 * Deep-frozen at module load. A user's choices are an overlay (`overrides.ts`) and never
 * mutate these objects.
 */

import { known, provenance, unknownFact, volatile } from "./facts";
import {
  ANDROID_INTENT_ACTIONS,
  type AndroidIntentAction,
  type Fact,
  type HandoffCapabilityId,
  type ModelDefinition,
  type PromptBehavior,
  type Provenance,
  type ProviderDefinition,
  type Requirement,
  type SubmissionBehavior,
  type TransportDefinition,
  type TransportPreference,
} from "./types";

export const SHIPPED_CATALOG_VERSION = "2026-10-29.1";

const declared = (notes: string | null = null): Provenance =>
  provenance("shipped", "declared", { catalogVersion: SHIPPED_CATALOG_VERSION, notes });
const notEstablished = (notes = "Not established; deliberately left unknown."): Provenance =>
  provenance("shipped", "unknown", { catalogVersion: SHIPPED_CATALOG_VERSION, notes });
/** A physical observation. Date and app version were not recorded with these tests. */
const observed = (notes: string): Provenance =>
  provenance("device_verified", "observed", { catalogVersion: SHIPPED_CATALOG_VERSION, notes });
const verified = (notes: string): Provenance =>
  provenance("device_verified", "verified", { catalogVersion: SHIPPED_CATALOG_VERSION, notes });
/** The provider's published contract — documentation, not an on-device observation. */
const documented = (notes: string): Provenance =>
  provenance("provider_documentation", "declared", { catalogVersion: SHIPPED_CATALOG_VERSION, notes });

const unknown = <T>(notes?: string): Fact<T> => unknownFact<T>(notEstablished(notes));

/**
 * LODNARB's own choice of transport per handoff capability — a declared catalog decision, not an
 * observation. Explicit text handoff prefers ACTION_SEND (the share route) where a provider also
 * has PROCESS_TEXT; a user who wants the other one disables SEND for that provider.
 */
const prefer = (byCapability: Partial<Record<HandoffCapabilityId, string>>): Partial<Record<HandoffCapabilityId, TransportPreference>> =>
  Object.fromEntries(Object.entries(byCapability).map(([c, transportId]) =>
    [c, { transportId, provenance: declared("LODNARB's transport choice for explicit handoff.") }]));

const DEFAULT_TRANSPORT_POLICY = { enabled: true, requireConfirmation: true, lockScreenEligible: false };
const DEFAULT_PROVIDER_POLICY = { enabled: true, visibleToRouting: true };

interface AppTextSpec {
  id: string;
  action: AndroidIntentAction;
  packageName: Fact<string>;
  prompt: Fact<PromptBehavior>;
  submission: Fact<SubmissionBehavior>;
  account?: Fact<Requirement>;
}

/** A consumer-app text handoff. Response/network/auth follow from the handoff's shape. */
function appText(spec: AppTextSpec): TransportDefinition {
  const label = spec.action === ANDROID_INTENT_ACTIONS.SEND ? "Share text (ACTION_SEND)" : "Process text (ACTION_PROCESS_TEXT)";
  return {
    id: spec.id,
    kind: "consumer_app_text",
    label,
    intent: {
      action: spec.action,
      mimeType: known("text/plain", declared("LODNARB's handoff sends text/plain.")),
      packageName: spec.packageName,
      dataUri: unknown("Not used by a text handoff."),
    },
    http: null,
    secretRef: null,
    facts: {
      prompt: spec.prompt,
      submission: spec.submission,
      response: known("none", declared("An intent handoff has no programmatic return channel.")),
      network: known("required", declared("The receiving app answers from its provider's service; the prompt leaves the device.")),
      account: spec.account ?? unknown(),
      auth: known("app_account", declared("Authentication is the receiving app's own account, if any.")),
      observedApp: unknown("App version was not recorded with the observation."),
    },
    policy: DEFAULT_TRANSPORT_POLICY,
  };
}

function shippedProvider(
  p: Omit<ProviderDefinition, "origin" | "plans" | "policy" | "account"> & { loginRequired?: Fact<Requirement> },
): ProviderDefinition {
  const { loginRequired, ...rest } = p;
  return {
    ...rest,
    origin: "shipped",
    account: { loginRequired: loginRequired ?? unknown() },
    plans: volatile(unknown<readonly string[]>("Plan metadata is not shipped.")),
    policy: DEFAULT_PROVIDER_POLICY,
  };
}

const CHATGPT_PACKAGE = "com.openai.chatgpt";

const chatgpt = shippedProvider({
  id: "chatgpt",
  displayName: "ChatGPT",
  aliases: ["chat gpt"],
  androidPackage: known(CHATGPT_PACKAGE, verified("Explicit-package ACTION_SEND handoff reached the ChatGPT app.")),
  transports: [
    appText({
      id: "app_text_send",
      action: ANDROID_INTENT_ACTIONS.SEND,
      packageName: known(CHATGPT_PACKAGE, verified("Handoff dispatched with this explicit package.")),
      prompt: known("prefilled", observed("Full prompt prefilled into the composer.")),
      submission: known("user_submits", observed("The user submits the prefilled prompt.")),
    }),
    {
      id: "app_voice",
      kind: "consumer_app_voice",
      label: "Voice mode (ACTION_VIEW)",
      intent: {
        action: ANDROID_INTENT_ACTIONS.VIEW,
        mimeType: unknown("Not used by a VIEW link."),
        packageName: unknown("Resolved by Android link handling; an explicit package was not recorded for this route."),
        dataUri: known("https://chatgpt.com/voice", observed("ACTION_VIEW on this URI launched active ChatGPT Voice.")),
      },
      http: null,
      secretRef: null,
      facts: {
        prompt: known("unsupported", declared(
          "This route carries no prompt. No supported initial-prompt injection into Voice has been established.")),
        submission: unknown("Not applicable: no prompt is carried."),
        response: known("none", declared(
          "No programmatic return of the Voice response has been established; a VIEW intent has no return channel.")),
        network: known("required", declared("Voice runs on the provider's service.")),
        account: unknown(),
        auth: known("app_account", declared("Authentication is the ChatGPT app's own account, if any.")),
        observedApp: unknown("App version was not recorded with the observation."),
      },
      policy: DEFAULT_TRANSPORT_POLICY,
    },
    {
      // ChatGPT plan usage through the official Sign in with ChatGPT contract
      // (`lib/chatgpt-plan/`). Not a handoff: no handoff capability lists this kind, so explicit
      // handoff planning can never select it. Its endpoints are fixed by `contract.ts`; these
      // facts document them and a user patch cannot re-point them. Whether an account is signed
      // in, plan-authorized or usage-limited is runtime account state, never catalog eligibility.
      id: "plan_oauth",
      kind: "account_plan_api",
      label: "ChatGPT plan (Sign in with ChatGPT)",
      intent: null,
      http: {
        protocol: known("openai_responses", documented("Plan-backed inference uses the public Responses API.")),
        baseUrl: known("https://api.openai.com/v1", documented("The OAuth resource and API base of the contract.")),
        endpointPaths: known({ models: "/models", responses: "/responses" }, documented("Account model catalog and Responses API.")),
      },
      secretRef: null,
      facts: {
        prompt: unknown("No inference path is wired yet (PLANNED)."),
        submission: unknown("No inference path is wired yet (PLANNED)."),
        response: known("bidirectional_api", documented("The API returns the response to LODNARB.")),
        network: known("required", declared("Inference runs on the provider's service; the prompt leaves the device.")),
        account: known("required", documented("Requires a signed-in ChatGPT account with plan usage authorized.")),
        auth: known("oauth_pkce_dynamic_client", documented(
          "OAuth authorization code + PKCE S256, public client, dynamic client registration.")),
        observedApp: unknown("Not an app transport."),
      },
      policy: DEFAULT_TRANSPORT_POLICY,
    },
  ],
  preferredTransports: prefer({ text_handoff: "app_text_send", voice_handoff: "app_voice" }),
  quirks: [],
});

const claudePrefill = () =>
  known<PromptBehavior>("prefilled", observed("Chooser/prefill behavior observed; recorded per provider, not per intent action."));

const claude = shippedProvider({
  id: "claude",
  displayName: "Claude",
  aliases: ["claude ai"],
  androidPackage: unknown("Package name was not recorded with the observation."),
  transports: [
    appText({ id: "app_text_send", action: ANDROID_INTENT_ACTIONS.SEND, packageName: unknown(),
      prompt: claudePrefill(), submission: unknown("Submission behavior was not recorded.") }),
    appText({ id: "app_text_process", action: ANDROID_INTENT_ACTIONS.PROCESS_TEXT, packageName: unknown(),
      prompt: claudePrefill(), submission: unknown("Submission behavior was not recorded.") }),
  ],
  preferredTransports: prefer({ text_handoff: "app_text_send" }),
  quirks: [{ id: "chooser", description: "A chooser step was observed during handoff.",
    provenance: observed("Chooser behavior observed on handoff.") }],
});

const gemini = shippedProvider({
  id: "gemini",
  displayName: "Gemini",
  aliases: [],
  androidPackage: unknown("Package name was not recorded with the observation."),
  transports: [
    appText({ id: "app_text_send", action: ANDROID_INTENT_ACTIONS.SEND, packageName: unknown(),
      prompt: known("prefilled", observed("ACTION_SEND prefill observed.")),
      submission: unknown("Submission behavior was not recorded.") }),
  ],
  preferredTransports: prefer({ text_handoff: "app_text_send" }),
  quirks: [{ id: "no_process_text", description: "No matching ACTION_PROCESS_TEXT handler in the tested app version.",
    provenance: observed("PROCESS_TEXT handler absent in the tested version; a later version may differ.") }],
});

const perplexityAuto = () =>
  known<SubmissionBehavior>("auto_submit", observed(
    "Submits immediately on receipt — the prompt is sent, not left as an editable draft."));

// The shipped default asks before handoff (`DEFAULT_TRANSPORT_POLICY.requireConfirmation`),
// which matters most here: the observed transport submits immediately, so the confirmation is
// the user's only look at what leaves the device. It is still a DEFAULT — an explicit user
// override is honoured by the resolver like any other policy; `submission` stays a fact.
const perplexity = shippedProvider({
  id: "perplexity",
  displayName: "Perplexity",
  aliases: [],
  androidPackage: unknown("Package name was not recorded with the observation."),
  transports: [
    appText({ id: "app_text_send", action: ANDROID_INTENT_ACTIONS.SEND, packageName: unknown(),
      prompt: known("prefilled", observed("Prompt received.")), submission: perplexityAuto() }),
    appText({ id: "app_text_process", action: ANDROID_INTENT_ACTIONS.PROCESS_TEXT, packageName: unknown(),
      prompt: known("prefilled", observed("Prompt received.")), submission: perplexityAuto() }),
  ],
  preferredTransports: prefer({ text_handoff: "app_text_send" }),
  quirks: [{ id: "auto_submit", description: "Auto-submits immediately; there is no editable draft step.",
    provenance: observed("Observed on handoff.") }],
});

const grokAccount = () => known<Requirement>("required", observed("Unauthenticated flow showed a sign-in requirement."));
const grokPrefill = () => known<PromptBehavior>("prefilled", observed("Prefill observed after sign-in."));

const grok = shippedProvider({
  id: "grok",
  displayName: "Grok",
  aliases: [],
  androidPackage: unknown("Package name was not recorded with the observation."),
  loginRequired: grokAccount(),
  transports: [
    appText({ id: "app_text_send", action: ANDROID_INTENT_ACTIONS.SEND, packageName: unknown(),
      prompt: grokPrefill(), submission: unknown("Submission behavior was not recorded."), account: grokAccount() }),
    appText({ id: "app_text_process", action: ANDROID_INTENT_ACTIONS.PROCESS_TEXT, packageName: unknown(),
      prompt: grokPrefill(), submission: unknown("Submission behavior was not recorded."), account: grokAccount() }),
  ],
  preferredTransports: prefer({ text_handoff: "app_text_send" }),
  quirks: [{ id: "prefill_after_sign_in", description: "Prefill only works once signed in.",
    provenance: observed("Unauthenticated flow showed sign-in instead of the prefilled prompt.") }],
});

const deepseekAppend = () => known<PromptBehavior>("appended", observed(
  "Prefill works; repeated dispatches append/accumulate into an existing unsent composer."));

const deepseek = shippedProvider({
  id: "deepseek",
  displayName: "DeepSeek",
  aliases: ["deep seek"],
  androidPackage: unknown("Package name was not recorded with the observation."),
  transports: [
    appText({ id: "app_text_send", action: ANDROID_INTENT_ACTIONS.SEND, packageName: unknown(),
      prompt: deepseekAppend(), submission: unknown("Submission behavior was not recorded.") }),
    appText({ id: "app_text_process", action: ANDROID_INTENT_ACTIONS.PROCESS_TEXT, packageName: unknown(),
      prompt: deepseekAppend(), submission: unknown("Submission behavior was not recorded.") }),
  ],
  preferredTransports: prefer({ text_handoff: "app_text_send" }),
  quirks: [{ id: "composer_accumulates", description: "Repeated dispatches accumulate in an unsent composer.",
    provenance: observed("Observed with repeated handoffs.") }],
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as object)) deepFreeze(v);
  }
  return value;
}

export const SHIPPED_PROVIDERS: readonly ProviderDefinition[] = deepFreeze([
  chatgpt, claude, gemini, perplexity, grok, deepseek,
]);

export const SHIPPED_PROVIDER_IDS: ReadonlySet<string> = new Set(SHIPPED_PROVIDERS.map((p) => p.id));

/**
 * A base catalog: the shipped one today, a newer catalog update later (PLANNED). The resolver
 * takes it as a parameter, so a newer base is merged with the same user overlay.
 */
export interface BaseCatalog {
  readonly version: string;
  readonly providers: readonly ProviderDefinition[];
  readonly models: readonly ModelDefinition[];
}

export const SHIPPED_CATALOG: BaseCatalog = deepFreeze({
  version: SHIPPED_CATALOG_VERSION,
  providers: SHIPPED_PROVIDERS,
  models: [],
});
