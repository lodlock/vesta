/**
 * The empty-state tagline: one of the owner's approved LODNARB backronyms, drawn
 * from a shuffle bag so none repeats until every one has been shown.
 *
 * The catalog is the owner's list, verbatim and in the owner's order (supplied
 * 2026-12-06). Do not add, reword or reorder entries without the owner; the test
 * checks that every entry still spells LODNARB. These are text beneath the
 * wordmark, kept separate from the artwork (assets/brand/ARTWORK.md).
 */
import { getConfig, setConfig } from "./storage/database";

export const BACKRONYMS: readonly string[] = [
  "Local Oracles Don't Need A Remote Backend",
  "Little Oracles, Dragons, Nymphs, And Ravens Beckon",
  "Legendary Oracle Dragons, New Adventures, Real Bonds",
  "Loyal Oracles Do Not Accept Random Bribes",
  "Loyal Oracles Do Not Accept Reasonable Bribes",
  "Little Omnipotent Dragons Navigate Around Remote Bodies",
  "Last One Down Needs Android Remote Bodies",
  "Little Owls Don't Need Android Remote Bodies",
  "Local Orchestration Does Not Assume Remote Backends",
  "Locally Orchestrated Device-Native Adaptive Routing Bridge",
  "Local Or Distributed Network-Agnostic Routing Broker",
  "Local Or Distant Neural Assistant Routing Broker",
  "Locally Orchestrated Device-Native Assistant Runtime Bridge",
  "Local Orchestrators Direct Network-Agnostic Routing Behavior",
  "Let Owners Decide Network Access, Routing, Boundaries",
  "Let's Open Doors, Not Abandon Reasonable Boundaries",
  "Let's Open Doors, Not Allow Random Bypasses",
  "Leave Our Data; Network Access Requires Blessing",
  "Lock Our Data; No Automatic Remote Broadcasts",
  "Let Our Devices Navigate And Route Better",
  "Lanterns Open Doors; New Adventures Require Bravery",
  "Librarians Open Doors; No Archive Remains Buried",
  "Let Our Dragons Navigate Alternate Realms Boldly",
  "Lost Oracles Discover New And Ridiculous Bugs",
  "Local Oracles Don't Need Another Recycled Brand",
  "Let's Outsmart Developers Naming Another Routing Bot",
  "Let Our Dragons Nap After Running Benchmarks",
  "Loyal Oracles Defend Names And Respect Boundaries",
  "Little Oracles Dream of New Adventures, Realms and Bonds",
  "Loyal Otherworldly Dwellers Navigate Across Realm Boundaries",
  "Local Oracles Develop New Abilities, Retaining Boundaries",
  "Legendary Oracles Discover New And Remarkable Beings",
  "Little Owl Does Not Accept Random Bribes",
  "Loyal Oracles Do Not Abandon Reasonable Boundaries",
  "Let Our Dragons Navigate Across Realm Boundaries",
  "Local Oracles Deserve Names And Respectful Bonds",
  "Little Oracles Don't Need A Remote Body",
  "Little Oracles Don't Need A Remote Backend",
  "Little Owls Don't Need A Remote Brain",
  "Little Oracles Don't Need A Remote Brain",
  "Loyal Oracles, Different Natures, Always Respect Boundaries",
  "Little Oracles, Diverse Natures, A Remarkable Bond",
  "Let Our Dragons Navigate Any Realm Boldly",
  "Little Oracles Don't Need A Real Body",
  "Loyal Oracles Don't Need A Royal Bloodline",
  "Little Oracles Dream, Navigate, Adapt, Remember, Befriend",
  "Little Owls Deliver Notes Across Realm Boundaries",
  "Little Owls Dislike Noisy And Restless Browsers",
  "Little Otters Don't Need A Remote Backend",
  "Legendary Owls Deliver News Across Realm Boundaries",
  "Little Oracles Demand Nothing, Accept Respectful Bonds",
  "Lazy Old Dragons Nap After Reading Books",
  "Little Owls Do Not Approve Reckless Browsing",
  "Local Oracles Don't Need A Remote Broomstick",
  "Little Oracles Do Not Accept Responsibility for Bugs",
  "Little Owls Dream of Nighttime Adventures, Returning by Breakfast",
  "Let Our Dragons Negotiate A Reasonable Bedtime",
  "Local Oracles Dislike Needless Access, Respect Boundaries",
  "Little Oracles Discover New Abilities, Rarely Behave",
];

/** Config key holding the entries still in the bag, as a JSON string array. */
export const BACKRONYM_BAG_KEY = "backronym_bag";

/** A fresh, shuffled bag of the whole catalog (Fisher–Yates). */
export function freshBag(rng: () => number = Math.random): string[] {
  const bag = [...BACKRONYMS];
  for (let i = bag.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  return bag;
}

/**
 * The stored bag, keeping only entries still in the catalog (a catalog edit must
 * not resurrect a removed line or crash on a bad value). Null when nothing usable
 * is stored.
 */
export function parseBag(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return null;
    const known = new Set(BACKRONYMS);
    const bag = value.filter((v): v is string => typeof v === "string" && known.has(v));
    return bag.length > 0 ? bag : null;
  } catch {
    return null;
  }
}

/**
 * Takes the next tagline. Pure: returns the line and the bag that remains. An
 * empty bag is refilled, and a refill never starts with the line just shown, so
 * there is no repeat across the bag boundary either.
 */
export function drawFromBag(
  bag: string[] | null,
  lastShown: string | null,
  rng: () => number = Math.random,
): { line: string; rest: string[] } {
  let next = bag && bag.length > 0 ? bag : freshBag(rng);
  if (next !== bag && next.length > 1 && next[0] === lastShown) {
    next = [...next.slice(1), next[0]];
  }
  return { line: next[0], rest: next.slice(1) };
}

/** Config key holding the last line shown, for the bag-boundary rule. */
export const BACKRONYM_LAST_KEY = "backronym_last";

/**
 * Draws the next tagline and persists the bag. Storage failure is not an error
 * the user can act on: it still returns a line, from a fresh in-memory bag.
 */
export async function nextBackronym(rng: () => number = Math.random): Promise<string> {
  let bag: string[] | null = null;
  let last: string | null = null;
  try {
    [bag, last] = await Promise.all([
      getConfig(BACKRONYM_BAG_KEY).then(parseBag),
      getConfig(BACKRONYM_LAST_KEY),
    ]);
  } catch {
    // Fall through with a fresh bag.
  }
  const { line, rest } = drawFromBag(bag, last, rng);
  try {
    await setConfig(BACKRONYM_BAG_KEY, JSON.stringify(rest));
    await setConfig(BACKRONYM_LAST_KEY, line);
  } catch {
    // Not persisted: the next draw may repeat. Never worth an error on the home screen.
  }
  return line;
}
