// A router session gate for tests that are about something downstream of it.
//
// `routeRequest` fails closed with no gate registered, so a suite about the screen,
// the orchestrator or a backend adapter registers one that admits every request and
// accepts every answer. The gate's own behaviour is tested in session-gate.test.ts
// and in lib/router-lifecycle/__tests__/session.test.ts — not by these.

import { setRouterSessionGate, type RouterSessionGate } from "../session-gate";

export function admitEverySession(): { admit: jest.Mock; settle: jest.Mock } {
  const admit = jest.fn(async (backend: string) => ({
    ok: true as const,
    ticket: { backend, generation: 1 },
  }));
  const settle = jest.fn(() => ({ ok: true as const }));
  setRouterSessionGate({ admit, settle } as unknown as RouterSessionGate);
  return { admit, settle };
}
