// Chats and the list of fallbacks that still name GenieX for a model that now runs on the app's own
// engines. Where the entry is the same, the choice moves to the matching mode. Everything else stays
// as it was saved, and the screens say what is missing.

import { ggufWays } from "../compute/all-ways";
import { replacesGenieX } from "../bigmoe/variant";
import { getDatabase } from "../storage/database";
import { useThreadRoutingStore } from "../store/thread-routing-store";
import type { GgufWays } from "./execution-planner";
import {
  FALLBACK_LANES, emptyFallbackSlots, fallbackLane, fallbackSelection, type FallbackSelection, type FallbackSlots,
} from "./fallback-profile";
import { getFallbackProfile, setFallbackProfile } from "./fallback-profile-settings";
import { parseThreadRouting } from "./thread-routing";
import type { InstalledModel } from "./types";

/** The same model in the matching mode, or null when there is none and the choice stays. */
export function movedSelection(
  saved: FallbackSelection, installed: readonly InstalledModel[], ways: Readonly<Record<string, GgufWays>>,
): FallbackSelection | null {
  if (saved.model.backend !== "geniex_llama_cpp") return null;
  const row = installed.find((m) => m.id === saved.model.id);
  if (!row || (row.backend !== "bigmoe" && row.backend !== "llama_cpp")) return null;
  if (saved.model.sha256 && row.sha256 && saved.model.sha256 !== row.sha256) return null;
  const way = ways[row.id]?.ways.find((w) => w.computeUnit === saved.computeUnit);
  return way ? fallbackSelection(row, way) : null;
}

/** Runs at the start and after a takeover. Without a GenieX entry it only reads. */
export async function moveSavedTargets(): Promise<void> {
  if (!replacesGenieX()) return;
  try {
    const db = await getDatabase();
    const chats = await db.getAllAsync<{ id: string; routing_override: string }>(
      "SELECT id, routing_override FROM conversations WHERE routing_override LIKE '%geniex_llama_cpp%'");
    const profile = await getFallbackProfile().catch(() => null);
    const inProfile = [profile?.custom, profile?.customThen].some((slots) =>
      slots && Object.values(slots).some((s) => s?.model.backend === "geniex_llama_cpp"));
    if (!chats.length && !inProfile) return;

    const { listInstalled } = require("./model-registry") as typeof import("./model-registry");
    const installed = await listInstalled();
    const ways = await ggufWays(installed);
    const move = (s: FallbackSelection) => movedSelection(s, installed, ways);

    for (const chat of chats) {
      const state = parseThreadRouting(chat.routing_override);
      if (state.kind !== "override") continue;
      const selection = move(state.override.target.selection);
      const lane = selection && laneOf(selection);
      if (selection && lane) {
        await useThreadRoutingStore.getState().setOverride(chat.id, { ...state.override, target: { lane, selection } });
      }
    }
    if (profile && inProfile) {
      const custom = movedSlots(profile.custom, move);
      const customThen = profile.customThen && movedSlots(profile.customThen, move);
      if (JSON.stringify([custom, customThen]) !== JSON.stringify([profile.custom, profile.customThen])) {
        await setFallbackProfile({ ...profile, custom, ...(customThen ? { customThen } : {}) });
      }
    }
  } catch (err) {
    console.warn("[models] saved GenieX choices not moved:", err);
  }
}

const laneOf = (s: FallbackSelection) => fallbackLane({ backend: s.model.backend, computeUnit: s.computeUnit });

function movedSlots(slots: FallbackSlots, move: (s: FallbackSelection) => FallbackSelection | null): FallbackSlots {
  const out = emptyFallbackSlots();
  const moved = FALLBACK_LANES.map((lane) => ({ lane, saved: slots[lane], to: slots[lane] && move(slots[lane]!) }));
  for (const { lane, saved, to } of moved) if (!to) out[lane] = saved;
  // A place the user has filled is not taken: then the old entry stays where it is.
  for (const { lane, saved, to } of moved) {
    if (!to) continue;
    const target = laneOf(to)!;
    if (out[target] === null) out[target] = to;
    else out[lane] ??= saved;
  }
  return out;
}
