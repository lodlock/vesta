/**
 * Typed stubs for user-created providers. Pure.
 *
 * A template only pre-fills a record; it is validated exactly like a hand-written one when it
 * is stored, so a template with a missing package/URL is refused rather than saved half-made.
 * Endpoint paths are the protocol's own conventional paths and remain user-editable. Nothing
 * here calls a network (API execution is PLANNED), and no template carries a secret:
 * `secretRef` stays `null` until a secure store exists.
 */

import {
  ANDROID_INTENT_ACTIONS,
  type ApiProtocol,
  type AuthMethod,
  type TransportKind,
} from "./types";
import { CatalogError, type CustomModelRecord, type CustomProviderRecord, type CustomTemplateId, type CustomTransportRecord, type ModelOwner } from "./records";

export interface TemplateInput {
  readonly id: string;
  readonly displayName: string;
  /** Required by `android_app_handoff`. */
  readonly packageName?: string;
  /** Required by the HTTP templates (base URL) and `deep_link` (URI). */
  readonly url?: string;
}

export interface CustomTemplate {
  readonly id: CustomTemplateId;
  readonly label: string;
  readonly description: string;
  readonly needs: "packageName" | "url" | null;
}

export const CUSTOM_TEMPLATES: readonly CustomTemplate[] = [
  { id: "openai_compatible_api", label: "OpenAI-compatible API",
    description: "Chat-completions style HTTP server (LAN server, proxy, hosted).", needs: "url" },
  { id: "anthropic_messages_api", label: "Messages-style API",
    description: "Anthropic messages-style HTTP API.", needs: "url" },
  { id: "generic_json_http", label: "Generic JSON HTTP",
    description: "Any JSON-over-HTTP endpoint you describe yourself.", needs: "url" },
  { id: "android_app_handoff", label: "Android app handoff",
    description: "Share text to an installed app by explicit package (ACTION_SEND).", needs: "packageName" },
  { id: "deep_link", label: "Deep link",
    description: "Open a URI; use {prompt} in it to carry the prompt.", needs: "url" },
  { id: "custom_local", label: "Custom / local",
    description: "A local destination with no network; describe it for future use.", needs: null },
];

function transport(
  id: string,
  kind: TransportKind,
  label: string,
  rest: Partial<CustomTransportRecord> & { auth: AuthMethod },
): CustomTransportRecord {
  return {
    id, kind, label,
    intentAction: null, mimeType: null, packageName: null, dataUri: null,
    protocol: null, baseUrl: null, endpointPaths: null,
    secretRef: null,
    prompt: null, submission: null, response: null,
    enabled: true, requireConfirmation: true, lockScreenEligible: false,
    ...rest,
  };
}

/** The conventional endpoint paths each HTTP template stores, relative to the base URL. */
const HTTP_ENDPOINTS = {
  openai_compatible_api: { chat: "/v1/chat/completions", models: "/v1/models" },
  anthropic_messages_api: { messages: "/v1/messages" },
  generic_json_http: { generate: "/" },
} as const satisfies Partial<Record<CustomTemplateId, Record<string, string>>>;

function http(protocol: ApiProtocol, input: TemplateInput, endpointPaths: Record<string, string>, auth: AuthMethod) {
  return transport("http", "custom_http", "HTTP API", {
    protocol, baseUrl: input.url ?? "", endpointPaths, auth, response: "bidirectional_api",
  });
}

/** A draft record; `catalog-store` validates it before anything is written. */
export function customProviderFromTemplate(template: CustomTemplateId, input: TemplateInput): CustomProviderRecord {
  const transports: CustomTransportRecord[] = (() => {
    switch (template) {
      case "openai_compatible_api":
        return [http("openai_chat_completions", input, { ...HTTP_ENDPOINTS.openai_compatible_api }, "none")];
      case "anthropic_messages_api":
        return [http("anthropic_messages", input, { ...HTTP_ENDPOINTS.anthropic_messages_api }, "none")];
      case "generic_json_http":
        return [http("generic_json", input, { ...HTTP_ENDPOINTS.generic_json_http }, "none")];
      case "android_app_handoff":
        return [transport("app_text_send", "consumer_app_text", "Share text (ACTION_SEND)", {
          intentAction: ANDROID_INTENT_ACTIONS.SEND, mimeType: "text/plain", packageName: input.packageName ?? "",
          auth: "app_account", response: "none",
        })];
      case "deep_link":
        return [transport("link", "deep_link", "Open link", {
          intentAction: ANDROID_INTENT_ACTIONS.VIEW, dataUri: input.url ?? "", auth: "none", response: "none",
        })];
      case "custom_local":
        return [transport("local", "local_custom", "Local", { auth: "none" })];
    }
  })();
  return {
    version: 1,
    id: input.id,
    template,
    displayName: input.displayName,
    aliases: [],
    androidPackage: template === "android_app_handoff" ? input.packageName ?? null : null,
    transports,
    enabled: true,
    visibleToRouting: true,
    plans: null,
  };
}

/** Label, example and (only where needed) one helper line for one form field. */
export interface FieldCopy {
  readonly label: string;
  readonly placeholder: string;
  readonly helper?: string;
}

/**
 * What each input of the Add custom provider form means, for one template.
 *
 * Read from this file's own schema rather than written beside the form: `id` is the provider id
 * (`PROVIDER_ID_PATTERN`), `name` its display name, and `extra` is the one value the template
 * `needs` — the HTTP transport's base URL (the endpoint paths above are appended to it), a deep
 * link's URI, or an app handoff's package. `extra` is null when the template needs nothing more.
 * Every field is required: the record is refused without it.
 */
export function templateFormCopy(template: CustomTemplateId): { id: FieldCopy; name: FieldCopy; extra: FieldCopy | null } {
  const id: FieldCopy = {
    label: "Provider ID",
    placeholder: template === "openai_compatible_api" ? "lan-lmstudio" : template === "android_app_handoff" ? "my-notes-app" : "my-provider",
    helper: "LODNARB's internal id: 2–48 characters, lowercase letters, digits, - or _, starting with a letter.",
  };
  const name: FieldCopy = {
    label: "Display name",
    placeholder: template === "openai_compatible_api" ? "Living-room LM Studio" : template === "android_app_handoff" ? "My notes app" : "My provider",
  };
  const paths = (t: keyof typeof HTTP_ENDPOINTS) => Object.values(HTTP_ENDPOINTS[t]).join(" and ");
  switch (template) {
    case "openai_compatible_api":
      return { id, name, extra: {
        label: "Base URL",
        placeholder: "http://192.168.1.10:1234",
        helper: `The server root, without /v1: requests go to ${paths("openai_compatible_api")}. http:// is allowed for a server on your network.`,
      } };
    case "anthropic_messages_api":
      return { id, name, extra: {
        label: "Base URL",
        placeholder: "https://api.example.com",
        helper: `The server root, without /v1: requests go to ${paths("anthropic_messages_api")}.`,
      } };
    case "generic_json_http":
      return { id, name, extra: {
        label: "Base URL",
        placeholder: "http://192.168.1.10:8080",
        helper: `The endpoint path is ${paths("generic_json_http")}. No credentials, query or #fragment in the URL.`,
      } };
    case "deep_link":
      return { id, name, extra: {
        label: "Link URI",
        placeholder: "myapp://ask?q={prompt}",
        helper: "An absolute URI (not http://). {prompt} is replaced with the prompt text.",
      } };
    case "android_app_handoff":
      return { id, name, extra: {
        label: "Android package",
        placeholder: "com.example.notes",
        helper: "The installed app's package name. The prompt is shared to it as text.",
      } };
    case "custom_local":
      return { id, name, extra: null };
  }
}

export type TemplateFormField = "id" | "name" | "extra";

/** What the Add custom provider form shows after a refused Create: per field, and one form-level line. */
export interface TemplateFormErrors {
  readonly fields: Partial<Record<TemplateFormField, string>>;
  readonly form: string | null;
}

/** The record paths each form field fills (`customProviderFromTemplate`). */
function fieldForPath(path: string): TemplateFormField | null {
  if (path === "provider.id") return "id";
  if (path === "provider.displayName") return "name";
  if (path === "provider.androidPackage" || /^provider\.transports\[0\]\.(baseUrl|dataUri|packageName)$/.test(path)) return "extra";
  return null;
}

/** One friendly sentence for one refused field. `message` is the checker's own wording; `value` is what was submitted. */
function friendlyFieldError(template: CustomTemplateId, field: TemplateFormField, value: string, message: string): string {
  const copy = templateFormCopy(template)[field];
  const label = copy?.label ?? "This field";
  const example = copy?.placeholder;
  if (!value) return field === "extra" && example ? `${label} is required. Example: ${example}` : `${label} is required.`;
  const tooLong = /at most (\d+) characters/.exec(message);
  if (tooLong) return `${label} must be at most ${Number(tooLong[1]).toLocaleString("en-US")} characters.`;
  if (field === "id") {
    // The rule itself is PROVIDER_ID_PATTERN; these only say which part of it the value missed.
    if (value.length < 2) return "Provider ID must be at least 2 characters.";
    if (value.length > 48) return "Provider ID must be at most 48 characters.";
    return "Use lowercase letters, numbers, - or _, starting with a letter.";
  }
  if (field === "extra") {
    if (message.includes("Android package name")) {
      return `Enter a package name like ${example ?? "com.example.app"}: letters, digits and _, in parts separated by dots.`;
    }
    if (message.includes("http(s) URL")) {
      if (!/^https?:\/\//i.test(value)) return `Start with http:// or https://, for example ${example}`;
      if (/[?#]/.test(value)) return `${label} cannot contain a query (?…) or fragment (#…).`;
      return `Enter a full URL such as ${example}`;
    }
    if (message.includes("credentials")) return `${label} cannot contain a user name or password (the part before @).`;
    if (message.includes("must use https")) return `${label} must start with https://.`;
    if (message.includes("loopback")) return `${label} must be a local address (localhost or 127.0.0.1).`;
    if (message.includes("absolute URI")) return `Enter a full URI with a scheme, for example ${example}`;
    const scheme = /refused scheme "([^"]+)"/.exec(message);
    if (scheme) return `Links starting with ${scheme[1]} are not allowed here.`;
    if (message.includes("cleartext http")) return `${label} cannot use http://.`;
  }
  return `${label} is not valid.`;
}

/**
 * Friendly, per-field errors for a Create the catalog refused, or null when `err` is not a form
 * problem (a storage failure, say) and should be reported as it is.
 *
 * The catalog's validation stays the only authority on what is valid: this runs after it has
 * refused, and only says which field and why. Raw checker messages (regexes, record paths) never
 * reach the user; an issue this cannot place on a field becomes one generic form-level line.
 */
export function templateFormErrors(
  template: CustomTemplateId,
  input: Readonly<Record<TemplateFormField, string>>,
  err: unknown,
): TemplateFormErrors | null {
  if (!(err instanceof CatalogError)) return null;
  if (err.code === "id_collision") {
    // Only the id (the form sets no aliases) can collide on a create.
    return { fields: { id: "Another provider already uses this Provider ID. Choose a different one." }, form: null };
  }
  if (err.code !== "invalid") return null;
  const fields: Partial<Record<TemplateFormField, string>> = {};
  let unplaced = false;
  for (const issue of err.issues) {
    const field = fieldForPath(issue.path);
    if (!field) unplaced = true;
    else fields[field] ??= friendlyFieldError(template, field, input[field], issue.message);
  }
  if (!err.issues.length) unplaced = true;
  return { fields, form: unplaced ? "This provider could not be created from these values. Check the fields and try again." : null };
}

/**
 * A user-created model stub, attached to a shipped or user-created provider: every capability
 * unknown until declared.
 */
export function customModelStub(
  provider: ModelOwner,
  input: { id: string; displayName: string; contextWindowTokens?: number | null },
): CustomModelRecord {
  return {
    version: 1,
    providerId: provider.id,
    id: input.id,
    displayName: input.displayName,
    aliases: [],
    capabilities: {},
    inputModalities: null,
    outputModalities: null,
    contextWindowTokens: input.contextWindowTokens ?? null,
    maxOutputTokens: null,
    transportIds: provider.transports.map((t) => t.id),
    routingPreference: "neutral",
    usageExamples: [],
    enabled: true,
    visibleToRouting: true,
  };
}
