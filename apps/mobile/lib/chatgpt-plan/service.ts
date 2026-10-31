/**
 * The device wiring of the ChatGPT-plan foundation: real `fetch`, the native bridge, the system
 * browser, the clock. Everything with logic lives in the modules it composes, which take these
 * as parameters and are tested without a device.
 *
 * Sign-in, profiles, secure credentials, refresh, sign-out, model discovery, and the remote chat
 * turn (`runPlanTurnOnDevice`), which streams through `expo/fetch`: React Native's own `fetch`
 * does not expose a readable response body.
 */

import { Linking } from "react-native";
import { v4 as uuid } from "uuid";

import { nativeSecretStore, nativeSignInPort, nativeVerifyRs256 } from "../native/chatgpt-auth";
import { createCredentialManager, type CredentialManager } from "./credentials";
import { discoverModels, type DiscoveryResult } from "./models";
import { runChatGptPlanTurn, type PlanTurnArgs, type PlanTurnResult, type StreamingFetch } from "./plan-turn";
import { createOidcClient, type FetchLike, type OidcClient } from "./oidc";
import { defaultRandomBytes } from "./pkce";
import { createSignInCoordinator, type SignInCoordinator } from "./signin";

interface Services {
  readonly oidc: OidcClient;
  readonly credentials: CredentialManager;
  readonly signIn: SignInCoordinator;
  readonly fetch: FetchLike;
}

let services: Services | null = null;

export function chatGptPlanServices(): Services {
  if (services) return services;
  const fetchImpl: FetchLike = (url, init) => fetch(url, init);
  const now = () => Date.now();
  const oidc = createOidcClient(fetchImpl, nativeVerifyRs256, now);
  const credentials = createCredentialManager({
    store: nativeSecretStore,
    fetch: fetchImpl,
    now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    discovery: () => oidc.discovery(),
  });
  const signIn = createSignInCoordinator({
    native: nativeSignInPort,
    // The system browser, after the listener is up (signin.ts starts it first).
    openBrowser: async (url) => {
      await Linking.openURL(url);
    },
    fetch: fetchImpl,
    oidc,
    credentials,
    now,
    random: defaultRandomBytes,
    newProfileId: () => uuid(),
  });
  services = { oidc, credentials, signIn, fetch: fetchImpl };
  return services;
}

export function refreshChatGptModels(profileId: string): Promise<DiscoveryResult> {
  const s = chatGptPlanServices();
  return discoverModels({ fetch: s.fetch, credentials: s.credentials, now: () => Date.now() }, profileId);
}

/** One ChatGPT-plan chat turn on the device: the shared credential manager, streaming fetch. */
export function runPlanTurnOnDevice(args: PlanTurnArgs): Promise<PlanTurnResult> {
  const s = chatGptPlanServices();
  // Required lazily: `expo/fetch` is a native module, and nothing else in the graph needs it.
  const { fetch: expoFetch } = require("expo/fetch") as typeof import("expo/fetch");
  const streamingFetch: StreamingFetch = (url, init) => expoFetch(url, init);
  return runChatGptPlanTurn(
    {
      fetch: streamingFetch,
      credentials: s.credentials,
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    args,
  );
}
