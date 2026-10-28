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
import type { CustomModelRecord, CustomProviderRecord, CustomTemplateId, CustomTransportRecord, ModelOwner } from "./records";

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
        return [http("openai_chat_completions", input, { chat: "/v1/chat/completions", models: "/v1/models" }, "none")];
      case "anthropic_messages_api":
        return [http("anthropic_messages", input, { messages: "/v1/messages" }, "none")];
      case "generic_json_http":
        return [http("generic_json", input, { generate: "/" }, "none")];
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
