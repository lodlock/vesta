/**
 * UI state for Settings → Frontier providers → ChatGPT plan. Thin: every decision lives in
 * `lib/chatgpt-plan/`; this holds what the screen shows and runs one user action at a time.
 *
 * Nothing here routes a chat turn or touches any other provider transport. Checkpoint A has no
 * inference path (PLANNED); this is the account/sign-in/model-picker foundation only.
 */

import { create } from "zustand";

import { chatGptAuthAvailable } from "../native/chatgpt-auth";
import { pickerModels, selectedModelStatus, type DiscoveryResult, type SelectedModelStatus } from "../chatgpt-plan/models";
import {
  getActiveProfileId,
  listCachedModels,
  listProfiles,
  setActiveProfileId,
  setSelectedModel,
  type CachedModel,
  type ChatGptProfile,
} from "../chatgpt-plan/profiles";
import { chatGptPlanServices, refreshChatGptModels } from "../chatgpt-plan/service";
import type { SignInRequest, SignInResult } from "../chatgpt-plan/signin";
import type { SignOutResult } from "../chatgpt-plan/credentials";
import { recordChatGptPlanTrace } from "../chatgpt-plan/trace";

export interface ProfileView {
  readonly profile: ChatGptProfile;
  /** All cached entries, server order. */
  readonly models: readonly CachedModel[];
  /** `visibility == "list"` only, server order. */
  readonly listed: readonly CachedModel[];
  readonly selected: SelectedModelStatus;
}

export type SignInUiState =
  | { readonly kind: "idle" }
  | { readonly kind: "in_progress"; readonly request: SignInRequest };

interface ChatGptPlanState {
  readonly available: boolean;
  readonly loaded: boolean;
  readonly profiles: readonly ProfileView[];
  readonly activeProfileId: string | null;
  readonly signIn: SignInUiState;
  readonly lastSignIn: SignInResult | null;
  readonly lastSignOut: { readonly profileId: string; readonly result: SignOutResult } | null;
  readonly lastDiscovery: { readonly profileId: string; readonly result: DiscoveryResult } | null;
  readonly busy: boolean;
  readonly error: string | null;

  load(): Promise<void>;
  startSignIn(request: SignInRequest): Promise<void>;
  cancelSignIn(): Promise<void>;
  signOut(profileId: string): Promise<void>;
  setActive(profileId: string): Promise<void>;
  refreshModels(profileId: string): Promise<void>;
  selectModel(profileId: string, slug: string): Promise<void>;
}

async function readProfiles(): Promise<{ profiles: ProfileView[]; activeProfileId: string | null }> {
  const rows = await listProfiles();
  const profiles = await Promise.all(rows.map(async (profile) => {
    const models = await listCachedModels(profile.id);
    return { profile, models, listed: pickerModels(models), selected: selectedModelStatus(profile, models) };
  }));
  return { profiles, activeProfileId: await getActiveProfileId() };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const useChatGptPlanStore = create<ChatGptPlanState>((set, get) => {
  /** Runs one action, then rereads profiles so the screen reflects stored state, not intent. */
  const act = async (fn: () => Promise<void>) => {
    if (get().busy) return;
    set({ busy: true, error: null });
    try {
      await fn();
    } catch (err) {
      set({ error: message(err) });
    } finally {
      try {
        set({ ...(await readProfiles()), loaded: true });
      } catch (err) {
        set({ error: message(err) });
      }
      set({ busy: false });
    }
  };

  return {
    available: false,
    loaded: false,
    profiles: [],
    activeProfileId: null,
    signIn: { kind: "idle" },
    lastSignIn: null,
    lastSignOut: null,
    lastDiscovery: null,
    busy: false,
    error: null,

    async load() {
      set({ available: chatGptAuthAvailable() });
      try {
        set({ ...(await readProfiles()), loaded: true });
      } catch (err) {
        set({ error: message(err), loaded: true });
      }
    },

    // Not under `act`: a sign-in waits on the browser for minutes, and Cancel must stay usable.
    async startSignIn(request) {
      if (get().signIn.kind === "in_progress") return;
      set({ signIn: { kind: "in_progress", request }, error: null, lastSignIn: null });
      let result: SignInResult | null = null;
      try {
        result = await chatGptPlanServices().signIn.signIn(request);
        set({ lastSignIn: result });
      } catch (err) {
        set({ error: message(err) });
      } finally {
        set({ signIn: { kind: "idle" } });
      }
      if (result?.kind === "signed_in" && result.planState === "granted") {
        await get().refreshModels(result.profileId);
      } else {
        await get().load();
      }
    },

    async cancelSignIn() {
      try {
        await chatGptPlanServices().signIn.cancel();
      } catch (err) {
        set({ error: message(err) });
      }
    },

    signOut(profileId) {
      return act(async () => {
        const result = await chatGptPlanServices().credentials.signOut(profileId);
        set({ lastSignOut: { profileId, result } });
      });
    },

    setActive(profileId) {
      return act(async () => {
        await setActiveProfileId(profileId);
        recordChatGptPlanTrace({ event: "active_profile", profileId, outcome: "selected" });
        const p = (await listProfiles()).find((x) => x.id === profileId);
        // Model choices follow the active account.
        if (p && p.planState === "granted" && p.credentialState === "present") {
          set({ lastDiscovery: { profileId, result: await refreshChatGptModels(profileId) } });
        }
      });
    },

    refreshModels(profileId) {
      return act(async () => {
        set({ lastDiscovery: { profileId, result: await refreshChatGptModels(profileId) } });
      });
    },

    selectModel(profileId, slug) {
      return act(async () => {
        const view = get().profiles.find((v) => v.profile.id === profileId);
        // Only a model the account currently lists can be chosen.
        if (!view?.listed.some((m) => m.slug === slug)) throw new Error("That model is not offered by this account.");
        await setSelectedModel(profileId, slug, Date.now());
      });
    },
  };
});
