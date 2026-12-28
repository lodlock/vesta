// The engine's stream of figures: split pieces, other events, and -1 for "not measured".

import { BigMoeEngine } from "../../bigmoe/engine";

it("tells every token's figures and nothing else", async () => {
  const text = 'event: state\ndata: {"state":"ready"}\n\n: ping\n\nevent: token\ndata: {"wall_ms":120.5,"cpu_ms":800,"read_mib":3,"rss_mib":6000,"cache_budget_mib":2048,"cache_hit_pct":-1}\n\n';
  const pieces = [text.slice(0, 70), text.slice(70)].map((p) => new TextEncoder().encode(p));
  const fetch = jest.fn(async () => ({
    status: 200, text: async () => "",
    body: { getReader: () => ({ read: async () => (pieces.length ? { done: false, value: pieces.shift() } : { done: true }) }) },
  }));
  const engine = new BigMoeEngine({ fetch } as never);
  const seen: object[] = [];
  await engine.watch((f) => seen.push(f), new AbortController().signal);
  expect(fetch).not.toHaveBeenCalled();
  Object.assign(engine, { access: { root: "http://127.0.0.1:1", headers: { Authorization: "Bearer x" } } });
  await engine.watch((f) => seen.push(f), new AbortController().signal);
  expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:1/api/events", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer x" }) }));
  expect(seen).toEqual([{ wallMs: 120.5, cpuMs: 800, readMib: 3, memoryMib: 6000, cacheMib: 2048, cacheHitPct: null, cpuTempC: null }]);
});
