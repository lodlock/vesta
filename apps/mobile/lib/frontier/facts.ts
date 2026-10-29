// Constructors for provenance-carrying facts. Pure.

import type { Fact, Provenance, ProvenanceSource, ProvenanceStatus, VolatileFact } from "./types";

export function provenance(
  source: ProvenanceSource,
  status: ProvenanceStatus,
  extra: Partial<Omit<Provenance, "source" | "status">> = {},
): Provenance {
  return {
    source,
    status,
    verifiedAt: extra.verifiedAt ?? null,
    appVersion: extra.appVersion ?? null,
    catalogVersion: extra.catalogVersion ?? null,
    notes: extra.notes ?? null,
  };
}

export const known = <T>(value: T, p: Provenance): Fact<T> => ({ state: "known", value, provenance: p });
export const unknownFact = <T>(p: Provenance): Fact<T> => ({ state: "unknown", provenance: p });

export function volatile<T>(
  fact: Fact<T>,
  observedAt: string | null = null,
  staleAfter: string | null = null,
): VolatileFact<T> {
  return { ...fact, observedAt, staleAfter };
}

/** The value of a known fact, or `undefined` — never a fabricated default. */
export const factValue = <T>(f: Fact<T>): T | undefined => (f.state === "known" ? f.value : undefined);

/**
 * Whether a volatile value is past its `staleAfter`. Unknown freshness is not stale.
 * Informational only: a stale record never makes anything unusable by itself.
 */
export function isStale(f: VolatileFact<unknown>, nowMs: number): boolean {
  if (f.staleAfter === null) return false;
  const t = Date.parse(f.staleAfter);
  return Number.isFinite(t) && nowMs >= t;
}
