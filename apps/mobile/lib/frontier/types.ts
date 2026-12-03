/**
 * Frontier provider + model catalog — the data model.
 *
 * Pure types and small constant tables. No I/O. See `docs/frontier-provider-catalog.md`.
 *
 * ## Distinctions this module exists to keep
 *
 *   provider != model          a provider owns transports; a model belongs to a provider
 *   capability != transport    "can do tools" is a model fact; "reached by ACTION_SEND" is a
 *                              transport fact
 *   catalog fact != policy     a FACT says what a destination does (with provenance); a POLICY
 *                              says what the user allows LODNARB to do with it (tri-state)
 *   shipped base != override   the base is immutable source data; user choices are a patch
 *   capability != authority    nothing here grants a device action. A provider claiming
 *                              `tool_calling` only means its OUTPUT may contain proposals, and
 *                              those still go through the Action Registry, grounding,
 *                              admission, permission and confirmation like any other proposal.
 *   catalog != thread routing  per-conversation routing intent lives on the conversation
 *                              row (`lib/models/thread-routing.ts`), never here
 *   consumer app != API        a consumer-app handoff hands a prompt to another app and gets
 *                              nothing back; an API transport is bidirectional
 *   observed != guaranteed     a `device_verified` fact is what one app version did on one
 *                              device, not a provider promise
 */

// ---------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------

export const PROVENANCE_SOURCES = [
  "shipped",
  "provider_documentation",
  "device_verified",
  "app_discovery",
  "user_override",
  "custom",
  "imported",
  "future_catalog_update",
] as const;
export type ProvenanceSource = (typeof PROVENANCE_SOURCES)[number];

export const PROVENANCE_STATUSES = ["declared", "observed", "verified", "unknown"] as const;
export type ProvenanceStatus = (typeof PROVENANCE_STATUSES)[number];

export interface Provenance {
  readonly source: ProvenanceSource;
  readonly status: ProvenanceStatus;
  /** ISO-8601 date (or date-time) the fact was verified/observed, when recorded. */
  readonly verifiedAt: string | null;
  /** Version of the third-party app the fact was observed on, when recorded. */
  readonly appVersion: string | null;
  /** Catalog version that carried the fact, when it came from a catalog. */
  readonly catalogVersion: string | null;
  readonly notes: string | null;
}

/**
 * A catalog fact. `unknown` is a first-class state: an unestablished fact is never given a
 * default value, so `false`/`0`/`null` always means somebody actually said so.
 */
export type Fact<T> =
  | { readonly state: "known"; readonly value: T; readonly provenance: Provenance }
  | { readonly state: "unknown"; readonly provenance: Provenance };

/**
 * Commercial metadata (plans, pricing, quotas, endpoint versions, availability) that goes
 * stale. Staleness informs presentation/preference; it never makes a transport unusable by
 * itself — operational availability is decided by actual transport/auth/runtime checks.
 */
export type VolatileFact<T> = Fact<T> & {
  /** ISO-8601 instant the value was observed. */
  readonly observedAt: string | null;
  /** ISO-8601 instant after which the value should be treated as stale. */
  readonly staleAfter: string | null;
};

// ---------------------------------------------------------------------------
// User policy: tri-state
// ---------------------------------------------------------------------------

/**
 * An override of a boolean POLICY. `inherit` is the absence of an override and is never
 * persisted — it is the explicit way to say "clear it". Absence never means `false`.
 */
export type TriState = "inherit" | "enabled" | "disabled";
/** What a patch may persist for a tri-state field: only an explicit choice. */
export type ExplicitToggle = Exclude<TriState, "inherit">;

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

export const TRANSPORT_KINDS = [
  /** Hand a text prompt to an installed consumer app (ACTION_SEND / PROCESS_TEXT). */
  "consumer_app_text",
  /** Open a consumer app's own voice mode. */
  "consumer_app_voice",
  /** A provider's API, reached with the user's own key (BYOK). PLANNED execution. */
  "api",
  /**
   * A provider's API billed to the user's own consumer PLAN, authorized by the provider's
   * official account sign-in (e.g. Sign in with ChatGPT). Distinct from `api` (BYOK): a
   * different billing and trust mode, never silently substituted for it. Shipped-only: its
   * endpoints are fixed by the provider contract and cannot be re-pointed by a user record or
   * patch. Not a handoff. Sign-in/runtime availability is never catalog eligibility.
   */
  "account_plan_api",
  /** A user-defined HTTP endpoint (LAN server, proxy, self-hosted). PLANNED execution. */
  "custom_http",
  /** Open a URI only; no prompt transfer unless the template carries one. */
  "deep_link",
  /** A local/custom destination with no network. PLANNED execution. */
  "local_custom",
] as const;
export type TransportKind = (typeof TRANSPORT_KINDS)[number];

/**
 * The ONLY Android intent actions a catalog record can name, per transport kind. A record
 * cannot widen this: `android.intent.action.CALL`, `SENDTO`, arbitrary component launches and
 * the like are not expressible. Device actions belong to the Action Registry.
 */
export const ANDROID_INTENT_ACTIONS = {
  SEND: "android.intent.action.SEND",
  PROCESS_TEXT: "android.intent.action.PROCESS_TEXT",
  VIEW: "android.intent.action.VIEW",
} as const;
export type AndroidIntentAction = (typeof ANDROID_INTENT_ACTIONS)[keyof typeof ANDROID_INTENT_ACTIONS];

export const INTENT_ACTIONS_BY_KIND: Readonly<Record<TransportKind, readonly AndroidIntentAction[]>> = {
  consumer_app_text: [ANDROID_INTENT_ACTIONS.SEND, ANDROID_INTENT_ACTIONS.PROCESS_TEXT],
  consumer_app_voice: [ANDROID_INTENT_ACTIONS.VIEW],
  deep_link: [ANDROID_INTENT_ACTIONS.VIEW],
  api: [],
  account_plan_api: [],
  custom_http: [],
  local_custom: [],
};

/** How the prompt arrives at the destination. */
export type PromptBehavior =
  /** Placed in the destination's composer as an editable draft. */
  | "prefilled"
  /** The transport carries no prompt (e.g. opening voice mode). */
  | "unsupported"
  /** Appended to whatever unsent text the composer already holds. */
  | "appended";
/** Who submits the prompt once it arrives. `auto_submit` is NOT an editable draft. */
export type SubmissionBehavior = "user_submits" | "auto_submit";
/** Whether LODNARB can programmatically receive the answer. */
export type ResponseBehavior = "none" | "bidirectional_api";
export type Requirement = "required" | "not_required";

export const API_PROTOCOLS = ["openai_chat_completions", "openai_responses", "anthropic_messages", "generic_json"] as const;
export type ApiProtocol = (typeof API_PROTOCOLS)[number];

/**
 * `oauth_pkce_dynamic_client`: OAuth 2.0 authorization code + PKCE (S256), public client (no
 * secret), with dynamic client registration — the client id is ISSUED on first authorization.
 * Credentials belong to an account profile (`lib/chatgpt-plan/`), never to a catalog record.
 */
export const AUTH_METHODS = ["none", "bearer_token", "api_key_header", "app_account", "oauth_pkce_dynamic_client"] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];

/**
 * Reference to a secret held by a secure store. PLANNED: LODNARB has no secure secret store
 * yet, so validation accepts only `null` here. A secret value is never a catalog field.
 */
export interface SecretReference {
  readonly kind: "secure_store";
  readonly refId: string;
}

export interface AndroidIntentFacts {
  readonly action: AndroidIntentAction;
  readonly mimeType: Fact<string>;
  readonly packageName: Fact<string>;
  /** URI (or `{prompt}` template) for VIEW intents. */
  readonly dataUri: Fact<string>;
}

export interface HttpEndpointFacts {
  readonly protocol: Fact<ApiProtocol>;
  readonly baseUrl: Fact<string>;
  /** Named endpoint paths, e.g. `{ chat: "/v1/chat/completions" }`. */
  readonly endpointPaths: Fact<Readonly<Record<string, string>>>;
}

/** Facts about a transport: what it does, with provenance. */
export interface TransportFacts {
  readonly prompt: Fact<PromptBehavior>;
  readonly submission: Fact<SubmissionBehavior>;
  readonly response: Fact<ResponseBehavior>;
  readonly network: Fact<Requirement>;
  readonly account: Fact<Requirement>;
  readonly auth: Fact<AuthMethod>;
  readonly observedApp: Fact<{ readonly packageName: string; readonly versionName: string | null }>;
}

/** User-adjustable defaults for a transport. Every one is a tri-state when overridden. */
export interface TransportPolicyDefaults {
  readonly enabled: boolean;
  readonly requireConfirmation: boolean;
  readonly lockScreenEligible: boolean;
}

export interface TransportDefinition {
  readonly id: string;
  readonly kind: TransportKind;
  readonly label: string;
  readonly intent: AndroidIntentFacts | null;
  readonly http: HttpEndpointFacts | null;
  readonly secretRef: SecretReference | null;
  readonly facts: TransportFacts;
  readonly policy: TransportPolicyDefaults;
}

// ---------------------------------------------------------------------------
// Explicit handoff capabilities
// ---------------------------------------------------------------------------

/**
 * What an EXPLICIT provider handoff asks a provider to do ("Ask ChatGPT …", "Open ChatGPT
 * Voice"). A capability is not a transport: each one is served by transports of the kinds
 * listed here, and the catalog decides which transport (see `preferredTransports`).
 */
export const HANDOFF_CAPABILITIES = ["text_handoff", "voice_handoff"] as const;
export type HandoffCapabilityId = (typeof HANDOFF_CAPABILITIES)[number];

export const TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY: Readonly<Record<HandoffCapabilityId, readonly TransportKind[]>> = {
  text_handoff: ["consumer_app_text"],
  voice_handoff: ["consumer_app_voice"],
};

/**
 * Which transport serves a handoff capability when more than one could. Catalog data with its
 * own provenance, so selection never depends on array or row order. A user steers selection by
 * disabling a transport (an ordinary policy override), not by editing this.
 */
export interface TransportPreference {
  readonly transportId: string;
  readonly provenance: Provenance;
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

export const MODEL_CAPABILITIES = [
  "streaming",
  "tool_calling",
  "vision",
  "audio_input",
  "reasoning",
  "structured_output",
] as const;
export type ModelCapabilityId = (typeof MODEL_CAPABILITIES)[number];

export const MODALITIES = ["text", "image", "audio", "file"] as const;
export type Modality = (typeof MODALITIES)[number];

export type RoutingPreference = "prefer" | "neutral" | "avoid";

export interface RoutingHints {
  readonly preference: RoutingPreference;
  readonly usageExamples: readonly string[];
}

export interface ModelDefinition {
  readonly id: string;
  readonly providerId: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly capabilities: Readonly<Record<ModelCapabilityId, Fact<boolean>>>;
  readonly inputModalities: Fact<readonly Modality[]>;
  readonly outputModalities: Fact<readonly Modality[]>;
  readonly contextWindowTokens: Fact<number>;
  readonly maxOutputTokens: Fact<number>;
  /** Transport ids of the owning provider this model is reachable through. */
  readonly transportIds: readonly string[];
  readonly routing: RoutingHints;
  /** Plans the model is available on — volatile. */
  readonly plans: VolatileFact<readonly string[]>;
  readonly policy: { readonly enabled: boolean; readonly visibleToRouting: boolean };
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export type ProviderOrigin = "shipped" | "custom";

export interface ProviderDefinition {
  readonly id: string;
  readonly origin: ProviderOrigin;
  readonly displayName: string;
  readonly aliases: readonly string[];
  /** The provider's Android app identity, when one is established. */
  readonly androidPackage: Fact<string>;
  readonly transports: readonly TransportDefinition[];
  readonly account: {
    readonly loginRequired: Fact<Requirement>;
  };
  /** Subscription/plan metadata — volatile. */
  readonly plans: VolatileFact<readonly string[]>;
  /** Behavioral quirks, each with its own provenance. */
  readonly quirks: readonly { readonly id: string; readonly description: string; readonly provenance: Provenance }[];
  readonly policy: { readonly enabled: boolean; readonly visibleToRouting: boolean };
  /** Absent means no preference: selection then needs exactly one eligible candidate. */
  readonly preferredTransports?: Readonly<Partial<Record<HandoffCapabilityId, TransportPreference>>>;
}

/**
 * A future routing destination. Defined here so the catalog's identities are shaped for it;
 * nothing routes on it yet (PLANNED). Never persisted by the catalog.
 */
export interface ProviderTarget {
  readonly providerId: string;
  readonly modelId?: string;
  readonly transportId: string;
  readonly capabilityId?: ModelCapabilityId;
}

/**
 * Configuration scope. Only `global` exists; a device-specific overlay (`{ kind: "device" }`)
 * is PLANNED and the storage key already carries a scope so it can be added without a
 * migration of existing rows. Thread routing is NOT a catalog scope.
 */
export type CatalogScope = { readonly kind: "global" };
export const GLOBAL_SCOPE: CatalogScope = { kind: "global" };
