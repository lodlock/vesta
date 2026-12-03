/**
 * The persisted USER layer of the frontier catalog: patch and custom-record shapes, and their
 * strict validators. Pure.
 *
 * ## Schema policy
 *
 * - Every persisted shape carries `version: 1`. An unrecognised version is refused, never
 *   half-read.
 * - Unknown keys are REFUSED, not dropped. A field this build does not understand might be a
 *   restriction the user set; silently discarding it would widen what LODNARB does.
 * - Capabilities, modalities, transport kinds, intent actions, protocols and auth methods are
 *   closed enums. A record cannot name a new one.
 * - A patch stores only explicit choices. `inherit` is never written: it is the absence of the
 *   key, and the helpers in `overrides.ts` delete the key when asked to inherit.
 * - No field holds a secret. `secretRef` must be `null` until a secure store exists (PLANNED).
 */

import {
  API_PROTOCOLS,
  AUTH_METHODS,
  INTENT_ACTIONS_BY_KIND,
  MODALITIES,
  MODEL_CAPABILITIES,
  TRANSPORT_KINDS,
  type AndroidIntentAction,
  type ApiProtocol,
  type AuthMethod,
  type ExplicitToggle,
  type Modality,
  type ModelCapabilityId,
  type PromptBehavior,
  type ProviderDefinition,
  type ResponseBehavior,
  type RoutingPreference,
  type SubmissionBehavior,
  type TransportKind,
} from "./types";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** User override of one transport of a shipped provider. Every key optional = inherit. */
export interface TransportPatch {
  readonly enabled?: ExplicitToggle;
  readonly requireConfirmation?: ExplicitToggle;
  readonly lockScreenEligible?: ExplicitToggle;
  /** The user asserts the transport does not work for them. Cleared = inherit. */
  readonly markedUnavailable?: { readonly note: string | null };
  /** Advanced: point the handoff at a different package (e.g. a beta build). */
  readonly packageName?: string;
  /** Advanced: a different VIEW URI. */
  readonly dataUri?: string;
  readonly baseUrl?: string;
}

/** User override of one model of a shipped provider. */
export interface ModelPatch {
  readonly enabled?: ExplicitToggle;
  readonly visibleToRouting?: ExplicitToggle;
  readonly aliases?: readonly string[];
  readonly contextWindowTokens?: number;
  readonly usageExamples?: readonly string[];
  readonly routingPreference?: RoutingPreference;
  readonly capabilities?: Readonly<Partial<Record<ModelCapabilityId, ExplicitToggle>>>;
}

export interface PlansOverride {
  readonly values: readonly string[];
  readonly observedAt: string | null;
  readonly staleAfter: string | null;
}

/** The whole user override of one SHIPPED provider. */
export interface ProviderPatch {
  readonly version: 1;
  readonly displayName?: string;
  readonly aliases?: readonly string[];
  readonly enabled?: ExplicitToggle;
  readonly visibleToRouting?: ExplicitToggle;
  readonly androidPackage?: string;
  readonly plans?: PlansOverride;
  readonly transports?: Readonly<Record<string, TransportPatch>>;
  readonly models?: Readonly<Record<string, ModelPatch>>;
}

export const CUSTOM_TEMPLATE_IDS = [
  "openai_compatible_api",
  "anthropic_messages_api",
  "generic_json_http",
  "android_app_handoff",
  "deep_link",
  "custom_local",
] as const;
export type CustomTemplateId = (typeof CUSTOM_TEMPLATE_IDS)[number];

/** A user-created transport. `null` means unknown/not declared, never a default. */
export interface CustomTransportRecord {
  readonly id: string;
  readonly kind: TransportKind;
  readonly label: string;
  readonly intentAction: AndroidIntentAction | null;
  readonly mimeType: string | null;
  readonly packageName: string | null;
  readonly dataUri: string | null;
  readonly protocol: ApiProtocol | null;
  readonly baseUrl: string | null;
  readonly endpointPaths: Readonly<Record<string, string>> | null;
  readonly auth: AuthMethod;
  readonly secretRef: null;
  readonly prompt: PromptBehavior | null;
  readonly submission: SubmissionBehavior | null;
  readonly response: ResponseBehavior | null;
  readonly enabled: boolean;
  readonly requireConfirmation: boolean;
  readonly lockScreenEligible: boolean;
}

export interface CustomProviderRecord {
  readonly version: 1;
  readonly id: string;
  readonly template: CustomTemplateId;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly androidPackage: string | null;
  readonly transports: readonly CustomTransportRecord[];
  readonly enabled: boolean;
  readonly visibleToRouting: boolean;
  readonly plans: PlansOverride | null;
}

export interface CustomModelRecord {
  readonly version: 1;
  /** A shipped OR user-created provider id. The shipped provider itself is never modified. */
  readonly providerId: string;
  readonly id: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  /** Absent capability = unknown. */
  readonly capabilities: Readonly<Partial<Record<ModelCapabilityId, boolean>>>;
  readonly inputModalities: readonly Modality[] | null;
  readonly outputModalities: readonly Modality[] | null;
  readonly contextWindowTokens: number | null;
  readonly maxOutputTokens: number | null;
  readonly transportIds: readonly string[];
  readonly routingPreference: RoutingPreference;
  readonly usageExamples: readonly string[];
  readonly enabled: boolean;
  readonly visibleToRouting: boolean;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type CatalogErrorCode =
  | "invalid"
  | "shipped_immutable"
  | "id_collision"
  | "not_found"
  | "has_models"
  | "override_unreadable"
  | "unsupported_scope";

export class CatalogError extends Error {
  readonly code: CatalogErrorCode;
  readonly issues: readonly ValidationIssue[];
  constructor(code: CatalogErrorCode, message: string, issues: readonly ValidationIssue[] = []) {
    super(issues.length ? `${message}: ${issues.map((i) => `${i.path} ${i.message}`).join("; ")}` : message);
    this.name = "CatalogError";
    this.code = code;
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------
// Primitive checks
// ---------------------------------------------------------------------------

export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/;
export const TRANSPORT_ID_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/;
export const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
export const ANDROID_PACKAGE_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const MAX_ALIASES = 16;
const MAX_TEXT = 200;

/**
 * URI schemes a catalog record may never name. Each one is either a device action the Action
 * Registry owns (dial, message, mail), a way to address local content, or a way to smuggle an
 * arbitrary intent/component past this module's closed action table.
 */
export const REFUSED_URI_SCHEMES: ReadonlySet<string> = new Set([
  "intent", "android-app", "file", "content", "javascript", "data", "about",
  "tel", "sms", "smsto", "mms", "mmsto", "mailto", "geo", "market",
]);

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function normalizeAlias(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

class Checker {
  readonly issues: ValidationIssue[] = [];
  fail(path: string, message: string): void {
    this.issues.push({ path, message });
  }
  object(v: unknown, path: string, allowed: readonly string[]): Record<string, unknown> | null {
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      this.fail(path, "must be an object");
      return null;
    }
    for (const k of Object.keys(v)) if (!allowed.includes(k)) this.fail(`${path}.${k}`, "is not a recognised field");
    return v as Record<string, unknown>;
  }
  text(v: unknown, path: string, max = MAX_TEXT): string | undefined {
    if (typeof v !== "string" || !v.trim()) return void this.fail(path, "must be a non-empty string");
    if (v.length > max) return void this.fail(path, `must be at most ${max} characters`);
    return v.trim();
  }
  nullableText(v: unknown, path: string, max = MAX_TEXT): string | null | undefined {
    return v === null ? null : this.text(v, path, max);
  }
  bool(v: unknown, path: string): boolean | undefined {
    if (typeof v !== "boolean") return void this.fail(path, "must be true or false");
    return v;
  }
  oneOf<T extends string>(v: unknown, values: readonly T[], path: string): T | undefined {
    if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
      return void this.fail(path, `must be one of ${values.join(", ")}`);
    }
    return v as T;
  }
  nullableOneOf<T extends string>(v: unknown, values: readonly T[], path: string): T | null | undefined {
    return v === null ? null : this.oneOf(v, values, path);
  }
  toggle(v: unknown, path: string): ExplicitToggle | undefined {
    return this.oneOf(v, ["enabled", "disabled"] as const, path);
  }
  positiveInt(v: unknown, path: string): number | undefined {
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0 || v > 100_000_000) {
      return void this.fail(path, "must be a positive integer");
    }
    return v;
  }
  nullablePositiveInt(v: unknown, path: string): number | null | undefined {
    return v === null ? null : this.positiveInt(v, path);
  }
  id(v: unknown, pattern: RegExp, path: string): string | undefined {
    if (typeof v !== "string" || !pattern.test(v)) return void this.fail(path, `must match ${pattern}`);
    return v;
  }
  stringList(v: unknown, path: string, max: number, normalize?: (s: string) => string): string[] | undefined {
    if (!Array.isArray(v)) return void this.fail(path, "must be a list");
    if (v.length > max) return void this.fail(path, `must have at most ${max} entries`);
    const out: string[] = [];
    v.forEach((s, i) => {
      const t = this.text(s, `${path}[${i}]`);
      if (t === undefined) return;
      const n = normalize ? normalize(t) : t;
      if (out.includes(n)) this.fail(`${path}[${i}]`, "is a duplicate");
      else out.push(n);
    });
    return out;
  }
  aliases(v: unknown, path: string): string[] | undefined {
    return this.stringList(v, path, MAX_ALIASES, normalizeAlias);
  }
  packageName(v: unknown, path: string): string | undefined {
    if (typeof v !== "string" || !ANDROID_PACKAGE_PATTERN.test(v) || v.length > 200) {
      return void this.fail(path, "must be an Android package name");
    }
    return v;
  }
  isoInstant(v: unknown, path: string): string | null | undefined {
    if (v === null) return null;
    if (typeof v !== "string" || !Number.isFinite(Date.parse(v))) return void this.fail(path, "must be an ISO-8601 date");
    return v;
  }
  /** A VIEW URI: a real scheme, none of the refused ones. `{prompt}` may appear as a template. */
  viewUri(v: unknown, path: string): string | undefined {
    const s = this.text(v, path, 2000);
    if (s === undefined) return undefined;
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(s);
    if (!m) return void this.fail(path, "must be an absolute URI");
    const scheme = m[1].toLowerCase();
    if (REFUSED_URI_SCHEMES.has(scheme)) return void this.fail(path, `uses refused scheme "${scheme}:"`);
    if (scheme === "http") return void this.fail(path, "must not use cleartext http");
    return s;
  }
  /** An HTTP base URL: no credentials, query or fragment — a secret has nowhere to hide. */
  baseUrl(v: unknown, path: string, opts: { allowHttp: boolean; loopbackOnly?: boolean }): string | undefined {
    const s = this.text(v, path, 2000);
    if (s === undefined) return undefined;
    const m = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(s);
    if (!m) return void this.fail(path, "must be an http(s) URL with no query or fragment");
    if (m[2].includes("@")) return void this.fail(path, "must not carry credentials");
    if (m[1].toLowerCase() === "http" && !opts.allowHttp) return void this.fail(path, "must use https");
    if (opts.loopbackOnly) {
      const host = m[2].replace(/:\d+$/, "").toLowerCase();
      if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return void this.fail(path, "must be a loopback address");
    }
    return s;
  }
  endpointPaths(v: unknown, path: string): Record<string, string> | undefined {
    const o = this.object(v, path, Object.keys(isRecord(v) ? v : {}));
    if (!o) return undefined;
    const keys = Object.keys(o);
    if (!keys.length) return void this.fail(path, "must name at least one endpoint");
    const out: Record<string, string> = {};
    for (const k of keys) {
      if (!/^[a-z][a-z0-9_]{0,31}$/.test(k)) this.fail(`${path}.${k}`, "is not a valid endpoint name");
      const p = o[k];
      if (typeof p !== "string" || !/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/{}-]*$/.test(p) || p.length > 500) {
        this.fail(`${path}.${k}`, "must be a path starting with / and no query");
      } else out[k] = p;
    }
    return out;
  }
  plans(v: unknown, path: string): PlansOverride | undefined {
    const o = this.object(v, path, ["values", "observedAt", "staleAfter"]);
    if (!o) return undefined;
    const values = this.stringList(o.values, `${path}.values`, 32);
    const observedAt = this.isoInstant(o.observedAt, `${path}.observedAt`);
    const staleAfter = this.isoInstant(o.staleAfter, `${path}.staleAfter`);
    if (values === undefined || observedAt === undefined || staleAfter === undefined) return undefined;
    return { values, observedAt, staleAfter };
  }
  throwIfAny(message: string): void {
    if (this.issues.length) throw new CatalogError("invalid", message, this.issues);
  }
}

// ---------------------------------------------------------------------------
// Patch validation
// ---------------------------------------------------------------------------

const TRANSPORT_PATCH_KEYS = ["enabled", "requireConfirmation", "lockScreenEligible", "markedUnavailable",
  "packageName", "dataUri", "baseUrl"] as const;
const MODEL_PATCH_KEYS = ["enabled", "visibleToRouting", "aliases", "contextWindowTokens", "usageExamples",
  "routingPreference", "capabilities"] as const;
const PROVIDER_PATCH_KEYS = ["version", "displayName", "aliases", "enabled", "visibleToRouting", "androidPackage",
  "plans", "transports", "models"] as const;

function checkTransportPatch(c: Checker, v: unknown, path: string, kind: TransportKind | null): TransportPatch {
  const o = c.object(v, path, TRANSPORT_PATCH_KEYS);
  if (!o) return {};
  const out: { -readonly [K in keyof TransportPatch]: TransportPatch[K] } = {};
  for (const k of ["enabled", "requireConfirmation", "lockScreenEligible"] as const) {
    if (o[k] !== undefined) out[k] = c.toggle(o[k], `${path}.${k}`);
  }
  if (o.markedUnavailable !== undefined) {
    const m = c.object(o.markedUnavailable, `${path}.markedUnavailable`, ["note"]);
    if (m) {
      const note = c.nullableText(m.note ?? null, `${path}.markedUnavailable.note`);
      if (note !== undefined) out.markedUnavailable = { note };
    }
  }
  const intentKind = kind !== null && INTENT_ACTIONS_BY_KIND[kind].length > 0;
  // Not `account_plan_api`: its endpoints are the provider contract's, never a user's.
  const httpKind = kind === "api" || kind === "custom_http" || kind === "local_custom";
  if (o.packageName !== undefined) {
    if (kind !== null && !intentKind) c.fail(`${path}.packageName`, "does not apply to this transport kind");
    else out.packageName = c.packageName(o.packageName, `${path}.packageName`);
  }
  if (o.dataUri !== undefined) {
    if (kind !== null && kind !== "consumer_app_voice" && kind !== "deep_link") {
      c.fail(`${path}.dataUri`, "does not apply to this transport kind");
    } else out.dataUri = c.viewUri(o.dataUri, `${path}.dataUri`);
  }
  if (o.baseUrl !== undefined) {
    if (kind !== null && !httpKind) c.fail(`${path}.baseUrl`, "does not apply to this transport kind");
    else out.baseUrl = c.baseUrl(o.baseUrl, `${path}.baseUrl`, { allowHttp: kind !== "api", loopbackOnly: kind === "local_custom" });
  }
  return out;
}

function checkModelPatch(c: Checker, v: unknown, path: string): ModelPatch {
  const o = c.object(v, path, MODEL_PATCH_KEYS);
  if (!o) return {};
  const out: { -readonly [K in keyof ModelPatch]: ModelPatch[K] } = {};
  if (o.enabled !== undefined) out.enabled = c.toggle(o.enabled, `${path}.enabled`);
  if (o.visibleToRouting !== undefined) out.visibleToRouting = c.toggle(o.visibleToRouting, `${path}.visibleToRouting`);
  if (o.aliases !== undefined) out.aliases = c.aliases(o.aliases, `${path}.aliases`);
  if (o.contextWindowTokens !== undefined) out.contextWindowTokens = c.positiveInt(o.contextWindowTokens, `${path}.contextWindowTokens`);
  if (o.usageExamples !== undefined) out.usageExamples = c.stringList(o.usageExamples, `${path}.usageExamples`, 32);
  if (o.routingPreference !== undefined) {
    out.routingPreference = c.oneOf(o.routingPreference, ["prefer", "neutral", "avoid"] as const, `${path}.routingPreference`);
  }
  if (o.capabilities !== undefined) {
    const caps = c.object(o.capabilities, `${path}.capabilities`, MODEL_CAPABILITIES);
    if (caps) {
      const cOut: Partial<Record<ModelCapabilityId, ExplicitToggle>> = {};
      for (const k of Object.keys(caps) as ModelCapabilityId[]) {
        if ((MODEL_CAPABILITIES as readonly string[]).includes(k)) cOut[k] = c.toggle(caps[k], `${path}.capabilities.${k}`);
      }
      out.capabilities = cOut;
    }
  }
  return out;
}

/** What a patch is checked against when it is WRITTEN. */
export interface PatchBase {
  readonly provider: ProviderDefinition;
  readonly modelIds: readonly string[];
}

/**
 * Validates a provider patch. With `base`, every transport/model it names must exist on that
 * base provider and kind-specific fields must fit the transport's kind (the WRITE rule).
 * Without `base` (reading back), only the shape is checked: an entry naming a transport a
 * newer catalog dropped is kept and reported as orphaned by the resolver rather than erased.
 */
export function parseProviderPatch(v: unknown, base: PatchBase | null): ProviderPatch {
  const c = new Checker();
  const o = c.object(v, "patch", PROVIDER_PATCH_KEYS);
  if (!o) c.throwIfAny("Invalid provider override");
  const r = o as Record<string, unknown>;
  if (r.version !== 1) c.fail("patch.version", "must be 1");
  const out: { -readonly [K in keyof ProviderPatch]: ProviderPatch[K] } = { version: 1 };
  if (r.displayName !== undefined) out.displayName = c.text(r.displayName, "patch.displayName");
  if (r.aliases !== undefined) out.aliases = c.aliases(r.aliases, "patch.aliases");
  if (r.enabled !== undefined) out.enabled = c.toggle(r.enabled, "patch.enabled");
  if (r.visibleToRouting !== undefined) out.visibleToRouting = c.toggle(r.visibleToRouting, "patch.visibleToRouting");
  if (r.androidPackage !== undefined) out.androidPackage = c.packageName(r.androidPackage, "patch.androidPackage");
  if (r.plans !== undefined) out.plans = c.plans(r.plans, "patch.plans");
  if (r.transports !== undefined) {
    const ts = c.object(r.transports, "patch.transports", Object.keys(isRecord(r.transports) ? r.transports : {}));
    if (ts) {
      const tOut: Record<string, TransportPatch> = {};
      for (const [tid, tp] of Object.entries(ts)) {
        const bt = base?.provider.transports.find((t) => t.id === tid);
        if (base && !bt) c.fail(`patch.transports.${tid}`, "names no transport of this provider");
        tOut[tid] = checkTransportPatch(c, tp, `patch.transports.${tid}`, bt?.kind ?? null);
      }
      out.transports = tOut;
    }
  }
  if (r.models !== undefined) {
    const ms = c.object(r.models, "patch.models", Object.keys(isRecord(r.models) ? r.models : {}));
    if (ms) {
      const mOut: Record<string, ModelPatch> = {};
      for (const [mid, mp] of Object.entries(ms)) {
        if (base && !base.modelIds.includes(mid)) c.fail(`patch.models.${mid}`, "names no model of this provider");
        mOut[mid] = checkModelPatch(c, mp, `patch.models.${mid}`);
      }
      out.models = mOut;
    }
  }
  c.throwIfAny("Invalid provider override");
  return out as ProviderPatch;
}

/** A patch with no choices left in it — stored as the absence of a row. */
export function isEmptyPatch(p: ProviderPatch): boolean {
  const { version: _v, transports, models, ...rest } = p;
  const nonEmpty = (o: object | undefined) => !!o && Object.values(o).some((x) => x && Object.keys(x).length > 0);
  return Object.keys(rest).length === 0 && !nonEmpty(transports) && !nonEmpty(models);
}

// ---------------------------------------------------------------------------
// Custom record validation
// ---------------------------------------------------------------------------

const CUSTOM_TRANSPORT_KEYS = ["id", "kind", "label", "intentAction", "mimeType", "packageName", "dataUri",
  "protocol", "baseUrl", "endpointPaths", "auth", "secretRef", "prompt", "submission", "response", "enabled",
  "requireConfirmation", "lockScreenEligible"] as const;

function checkCustomTransport(c: Checker, v: unknown, path: string): CustomTransportRecord | null {
  const o = c.object(v, path, CUSTOM_TRANSPORT_KEYS);
  if (!o) return null;
  const id = c.id(o.id, TRANSPORT_ID_PATTERN, `${path}.id`);
  const kind = c.oneOf(o.kind, TRANSPORT_KINDS, `${path}.kind`);
  const label = c.text(o.label, `${path}.label`);
  const auth = c.oneOf(o.auth, AUTH_METHODS, `${path}.auth`);
  // Plan-billed account APIs carry the provider's own OAuth contract and fixed endpoints.
  // A user record cannot create one: that is how a bearer token would reach a typed-in URL.
  if (kind === "account_plan_api") c.fail(`${path}.kind`, "account_plan_api is shipped-only and cannot be user-defined");
  if (auth === "oauth_pkce_dynamic_client") c.fail(`${path}.auth`, "oauth_pkce_dynamic_client is shipped-only and cannot be user-defined");
  if (o.secretRef !== null) {
    c.fail(`${path}.secretRef`, "must be null: LODNARB has no secure secret store yet (PLANNED); secrets are never catalog fields");
  }
  const prompt = c.nullableOneOf(o.prompt, ["prefilled", "unsupported", "appended"] as const, `${path}.prompt`);
  const submission = c.nullableOneOf(o.submission, ["user_submits", "auto_submit"] as const, `${path}.submission`);
  const response = c.nullableOneOf(o.response, ["none", "bidirectional_api"] as const, `${path}.response`);
  const enabled = c.bool(o.enabled, `${path}.enabled`);
  const requireConfirmation = c.bool(o.requireConfirmation, `${path}.requireConfirmation`);
  const lockScreenEligible = c.bool(o.lockScreenEligible, `${path}.lockScreenEligible`);
  if (!kind) return null;

  const allowedActions = INTENT_ACTIONS_BY_KIND[kind];
  let intentAction: AndroidIntentAction | null = null;
  let mimeType: string | null = null;
  let packageName: string | null = null;
  let dataUri: string | null = null;
  let protocol: ApiProtocol | null = null;
  let baseUrl: string | null = null;
  let endpointPaths: Record<string, string> | null = null;
  const mustBeNull = (k: keyof typeof o) => {
    if (o[k] !== null) c.fail(`${path}.${String(k)}`, `must be null for a ${kind} transport`);
  };

  if (allowedActions.length) {
    intentAction = c.oneOf(o.intentAction, allowedActions, `${path}.intentAction`) ?? null;
    ["protocol", "baseUrl", "endpointPaths"].forEach((k) => mustBeNull(k));
    if (kind === "consumer_app_text") {
      // An explicit package: a custom handoff never goes to "whatever app answers".
      packageName = c.packageName(o.packageName, `${path}.packageName`) ?? null;
      if (o.mimeType !== "text/plain") c.fail(`${path}.mimeType`, "must be text/plain");
      mimeType = "text/plain";
      mustBeNull("dataUri");
    } else {
      dataUri = c.viewUri(o.dataUri, `${path}.dataUri`) ?? null;
      packageName = o.packageName === null ? null : c.packageName(o.packageName, `${path}.packageName`) ?? null;
      mustBeNull("mimeType");
    }
    if (response === "bidirectional_api") c.fail(`${path}.response`, "an intent handoff has no return channel");
    if (auth !== undefined && auth !== "app_account" && auth !== "none") {
      c.fail(`${path}.auth`, "an intent handoff authenticates through the receiving app, if at all");
    }
  } else {
    ["intentAction", "mimeType", "packageName", "dataUri"].forEach((k) => mustBeNull(k));
    if (kind === "local_custom") {
      protocol = c.nullableOneOf(o.protocol, API_PROTOCOLS, `${path}.protocol`) ?? null;
      baseUrl = o.baseUrl === null ? null : c.baseUrl(o.baseUrl, `${path}.baseUrl`, { allowHttp: true, loopbackOnly: true }) ?? null;
      endpointPaths = o.endpointPaths === null ? null : c.endpointPaths(o.endpointPaths, `${path}.endpointPaths`) ?? null;
    } else {
      protocol = c.oneOf(o.protocol, API_PROTOCOLS, `${path}.protocol`) ?? null;
      baseUrl = c.baseUrl(o.baseUrl, `${path}.baseUrl`, { allowHttp: kind === "custom_http" }) ?? null;
      endpointPaths = c.endpointPaths(o.endpointPaths, `${path}.endpointPaths`) ?? null;
    }
    if (auth === "app_account") c.fail(`${path}.auth`, "app_account applies only to app handoffs");
    if (prompt === "appended") c.fail(`${path}.prompt`, "appended applies only to app handoffs");
  }
  if (id === undefined || label === undefined || auth === undefined || prompt === undefined ||
      submission === undefined || response === undefined || enabled === undefined ||
      requireConfirmation === undefined || lockScreenEligible === undefined) return null;
  return { id, kind, label, intentAction, mimeType, packageName, dataUri, protocol, baseUrl, endpointPaths, auth,
    secretRef: null, prompt, submission, response, enabled, requireConfirmation, lockScreenEligible };
}

const CUSTOM_PROVIDER_KEYS = ["version", "id", "template", "displayName", "aliases", "androidPackage",
  "transports", "enabled", "visibleToRouting", "plans"] as const;

export function parseCustomProvider(v: unknown): CustomProviderRecord {
  const c = new Checker();
  const o = c.object(v, "provider", CUSTOM_PROVIDER_KEYS);
  if (!o) c.throwIfAny("Invalid custom provider");
  const r = o as Record<string, unknown>;
  if (r.version !== 1) c.fail("provider.version", "must be 1");
  const id = c.id(r.id, PROVIDER_ID_PATTERN, "provider.id");
  const template = c.oneOf(r.template, CUSTOM_TEMPLATE_IDS, "provider.template");
  const displayName = c.text(r.displayName, "provider.displayName");
  const aliases = c.aliases(r.aliases, "provider.aliases");
  const androidPackage = r.androidPackage === null ? null : c.packageName(r.androidPackage, "provider.androidPackage");
  const enabled = c.bool(r.enabled, "provider.enabled");
  const visibleToRouting = c.bool(r.visibleToRouting, "provider.visibleToRouting");
  const plans = r.plans === null ? null : c.plans(r.plans, "provider.plans");
  const transports: CustomTransportRecord[] = [];
  if (!Array.isArray(r.transports) || r.transports.length === 0) {
    c.fail("provider.transports", "must list at least one transport");
  } else if (r.transports.length > 16) {
    c.fail("provider.transports", "must have at most 16 entries");
  } else {
    r.transports.forEach((t, i) => {
      const parsed = checkCustomTransport(c, t, `provider.transports[${i}]`);
      if (!parsed) return;
      if (transports.some((x) => x.id === parsed.id)) c.fail(`provider.transports[${i}].id`, "is a duplicate");
      transports.push(parsed);
    });
  }
  c.throwIfAny("Invalid custom provider");
  return { version: 1, id: id!, template: template!, displayName: displayName!, aliases: aliases!,
    androidPackage: androidPackage!, transports, enabled: enabled!, visibleToRouting: visibleToRouting!, plans: plans! };
}

const CUSTOM_MODEL_KEYS = ["version", "providerId", "id", "displayName", "aliases", "capabilities",
  "inputModalities", "outputModalities", "contextWindowTokens", "maxOutputTokens", "transportIds",
  "routingPreference", "usageExamples", "enabled", "visibleToRouting"] as const;

/**
 * The provider a user-created model attaches to: a SHIPPED provider (`ProviderDefinition`) or a
 * user-created one (`CustomProviderRecord`). Both satisfy this shape, so a user can add a model
 * the shipped catalog does not know yet without duplicating the shipped provider.
 */
export interface ModelOwner {
  readonly id: string;
  readonly transports: readonly { readonly id: string }[];
}

/** With `provider`, transport ids must name that provider's transports (the write rule). */
export function parseCustomModel(v: unknown, provider: ModelOwner | null): CustomModelRecord {
  const c = new Checker();
  const o = c.object(v, "model", CUSTOM_MODEL_KEYS);
  if (!o) c.throwIfAny("Invalid custom model");
  const r = o as Record<string, unknown>;
  if (r.version !== 1) c.fail("model.version", "must be 1");
  const providerId = c.id(r.providerId, PROVIDER_ID_PATTERN, "model.providerId");
  const id = c.id(r.id, MODEL_ID_PATTERN, "model.id");
  const displayName = c.text(r.displayName, "model.displayName");
  const aliases = c.aliases(r.aliases, "model.aliases");
  const capsObj = c.object(r.capabilities, "model.capabilities", MODEL_CAPABILITIES);
  const capabilities: Partial<Record<ModelCapabilityId, boolean>> = {};
  if (capsObj) {
    for (const k of Object.keys(capsObj) as ModelCapabilityId[]) {
      if ((MODEL_CAPABILITIES as readonly string[]).includes(k)) {
        const b = c.bool(capsObj[k], `model.capabilities.${k}`);
        if (b !== undefined) capabilities[k] = b;
      }
    }
  }
  const modalities = (x: unknown, path: string): Modality[] | null | undefined => {
    if (x === null) return null;
    const list = c.stringList(x, path, MODALITIES.length);
    if (!list) return undefined;
    if (!list.length) return void c.fail(path, "must not be empty (use null for unknown)");
    for (const m of list) if (!(MODALITIES as readonly string[]).includes(m)) c.fail(path, `"${m}" is not a modality`);
    return list as Modality[];
  };
  const inputModalities = modalities(r.inputModalities, "model.inputModalities");
  const outputModalities = modalities(r.outputModalities, "model.outputModalities");
  const contextWindowTokens = c.nullablePositiveInt(r.contextWindowTokens, "model.contextWindowTokens");
  const maxOutputTokens = c.nullablePositiveInt(r.maxOutputTokens, "model.maxOutputTokens");
  const transportIds = c.stringList(r.transportIds, "model.transportIds", 16);
  if (transportIds) {
    if (!transportIds.length) c.fail("model.transportIds", "must name at least one transport");
    if (provider) {
      for (const t of transportIds) {
        if (!provider.transports.some((x) => x.id === t)) c.fail("model.transportIds", `"${t}" is not a transport of ${provider.id}`);
      }
    }
  }
  if (provider && providerId !== undefined && providerId !== provider.id) c.fail("model.providerId", "does not match the provider");
  const routingPreference = c.oneOf(r.routingPreference, ["prefer", "neutral", "avoid"] as const, "model.routingPreference");
  const usageExamples = c.stringList(r.usageExamples, "model.usageExamples", 32);
  const enabled = c.bool(r.enabled, "model.enabled");
  const visibleToRouting = c.bool(r.visibleToRouting, "model.visibleToRouting");
  c.throwIfAny("Invalid custom model");
  return { version: 1, providerId: providerId!, id: id!, displayName: displayName!, aliases: aliases!, capabilities,
    inputModalities: inputModalities!, outputModalities: outputModalities!, contextWindowTokens: contextWindowTokens!,
    maxOutputTokens: maxOutputTokens!, transportIds: transportIds!, routingPreference: routingPreference!,
    usageExamples: usageExamples!, enabled: enabled!, visibleToRouting: visibleToRouting! };
}
