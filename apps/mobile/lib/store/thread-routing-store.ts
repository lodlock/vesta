/**
 * Per-conversation routing state: the thread routing override, hydrated from
 * the conversation row, and the one place it is written.
 *
 * Its own store rather than fields on `chat-store` for the same structural
 * reason `fallback-consent-store` is: the fallback executor's device ports
 * write a thread choice from INSIDE a generation, and they cannot import
 * `chat-store`, which imports the orchestrator, which imports them. This
 * module imports only storage and the pure model.
 *
 * What it is NOT: the global selection (`models.is_active`), the fallback
 * profile, or the sticky-fallback claim. Setting or clearing an override here
 * writes `conversations.routing_override` for ONE conversation and nothing
 * else — held by `__tests__/chat-store-thread-routing.test.ts`.
 */

import { create } from "zustand";
import {
  getConversationRoutingOverride,
  setConversationRoutingOverride,
} from "../storage/database";
import {
  DEFAULT_THREAD_ROUTING,
  parseThreadRouting,
  routingStateFor,
  serializeThreadOverride,
  storedOverrideLabel,
  type StoredThreadOverride,
  type ThreadRoutingState,
} from "../models/thread-routing";

/** One override change, for Diagnostics. Process-local; bounded. */
export interface ThreadRoutingChange {
  at: number;
  conversationId: string;
  kind: "set" | "cleared";
  /** The target set, or the one that was removed. Null when nothing was. */
  label: string | null;
  origin: StoredThreadOverride["origin"] | null;
}

const MAX_CHANGES = 8;

interface ThreadRoutingStoreState {
  /** Hydrated routing per conversation id. Absent = not read yet. */
  byConversation: Record<string, ThreadRoutingState>;
  changes: ThreadRoutingChange[];
  /** Read a conversation's routing from its row (always re-reads). */
  hydrate: (conversationId: string) => Promise<ThreadRoutingState>;
  /** Make `override` this conversation's routing, durably. */
  setOverride: (conversationId: string, override: StoredThreadOverride) => Promise<void>;
  /** Return this conversation to default routing, durably. */
  clearOverride: (conversationId: string) => Promise<void>;
  /** A brand-new conversation with no row yet: default, no read. */
  markFresh: (conversationId: string) => void;
}

export const useThreadRoutingStore = create<ThreadRoutingStoreState>((set, get) => {
  const note = (change: ThreadRoutingChange) =>
    set((s) => ({ changes: [change, ...s.changes].slice(0, MAX_CHANGES) }));
  const put = (conversationId: string, state: ThreadRoutingState) =>
    set((s) => ({ byConversation: { ...s.byConversation, [conversationId]: state } }));

  return {
    byConversation: {},
    changes: [],

    hydrate: async (conversationId) => {
      let state: ThreadRoutingState;
      try {
        state = parseThreadRouting(await getConversationRoutingOverride(conversationId));
      } catch (err) {
        // A storage read that fails is NOT a statement that the conversation
        // has no override: the row may hold one, and routing the turn to the
        // global primary would silently run a model the user did not choose
        // for this thread. So it is `unreadable` — the turn is refused with
        // the reason and nothing is substituted — and `readFailed` marks it
        // for a re-read on the next turn (`threadRoutingFor`). The stored
        // value is never touched; Change and Return to default stay offered.
        console.warn("[thread-routing] could not read the conversation's routing:", err);
        state = {
          kind: "unreadable",
          reason: `the storage read failed: ${err instanceof Error ? err.message : String(err)}`,
          readFailed: true,
        };
      }
      put(conversationId, state);
      return state;
    },

    setOverride: async (conversationId, override) => {
      await setConversationRoutingOverride(conversationId, serializeThreadOverride(override));
      put(conversationId, routingStateFor(override));
      note({
        at: Date.now(),
        conversationId,
        kind: "set",
        label: storedOverrideLabel(override),
        origin: override.origin,
      });
    },

    clearOverride: async (conversationId) => {
      const before = get().byConversation[conversationId];
      await setConversationRoutingOverride(conversationId, null);
      put(conversationId, DEFAULT_THREAD_ROUTING);
      note({
        at: Date.now(),
        conversationId,
        kind: "cleared",
        label: before?.kind === "override" || before?.kind === "chatgpt_plan" ? storedOverrideLabel(before.override) : null,
        origin: before?.kind === "override" || before?.kind === "chatgpt_plan" ? before.override.origin : null,
      });
    },

    markFresh: (conversationId) => put(conversationId, DEFAULT_THREAD_ROUTING),
  };
});

/** The cached routing for a conversation, or null when it has not been read. */
export function cachedThreadRouting(conversationId: string): ThreadRoutingState | null {
  return useThreadRoutingStore.getState().byConversation[conversationId] ?? null;
}

/**
 * The routing, reading the row when it has not been read yet — or when the
 * last read FAILED, which is retried rather than trusted.
 */
export async function threadRoutingFor(conversationId: string): Promise<ThreadRoutingState> {
  const cached = cachedThreadRouting(conversationId);
  if (cached && !(cached.kind === "unreadable" && cached.readFailed)) return cached;
  return useThreadRoutingStore.getState().hydrate(conversationId);
}

/** Tests only. */
export function __resetThreadRoutingStoreForTests(): void {
  useThreadRoutingStore.setState({ byConversation: {}, changes: [] });
}
