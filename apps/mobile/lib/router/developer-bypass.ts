// The one way past the router session gate, as a capability rather than a string.
//
// The developer screen and the on-device eval runner exercise whatever `:router`
// holds right now — including a spike-initialized host — on purpose, with a backend
// they name. Phase 1 let them say so with `session: "developer-bypass"`, a literal
// any file could type or hold in a variable, which a textual boundary test could
// only approximate.
//
// Now the bypass is an object minted here, recognised by identity, and named by a
// holder. `routeRequest` refuses anything that merely looks like one — a cast, a
// copy, a JSON round trip — and the AST boundary test
// (`lib/router/__tests__/boundaries.test.ts`) allows exactly two files to import
// `mintRouterDeveloperBypass`. Normal chat has no route to one: the orchestrator
// passes none, and nothing it imports can mint one.
//
// This is an ARCHITECTURE restriction inside one app, not authentication. Code in
// the same JS runtime is trusted code; what this prevents is the accident — a
// production path quietly reaching the bypass — not an adversary.

declare const developerBypassBrand: unique symbol;

/** Who holds a bypass. Each holder is one file; the boundary test pins which. */
export type RouterDeveloperBypassHolder = "router-spike-screen" | "router-device-eval";

export interface RouterDeveloperBypass {
  readonly [developerBypassBrand]: true;
  readonly holder: RouterDeveloperBypassHolder;
}

const minted = new WeakSet<object>();

/** A bypass for one developer surface. Import-restricted; see the header. */
export function mintRouterDeveloperBypass(holder: RouterDeveloperBypassHolder): RouterDeveloperBypass {
  const bypass = Object.freeze({ holder }) as unknown as RouterDeveloperBypass;
  minted.add(bypass);
  return bypass;
}

/** True only for an object this module minted. */
export function isRouterDeveloperBypass(value: unknown): value is RouterDeveloperBypass {
  return typeof value === "object" && value !== null && minted.has(value);
}
