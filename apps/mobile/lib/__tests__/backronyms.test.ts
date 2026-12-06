const mockStore = new Map<string, string>();
jest.mock("../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockStore.get(k) ?? null),
  setConfig: jest.fn(async (k: string, v: string) => {
    mockStore.set(k, v);
  }),
}));

import {
  BACKRONYMS,
  BACKRONYM_BAG_KEY,
  drawFromBag,
  freshBag,
  nextBackronym,
  parseBag,
} from "../backronyms";

/** Initials of the capitalised words, hyphenated parts counted separately. */
function initials(line: string): string {
  return line
    .replace(/[,;]/g, "")
    .split(/[\s-]+/)
    .filter((w) => /^[A-Z]/.test(w))
    .map((w) => w[0])
    .join("");
}

describe("the owner's backronym catalog", () => {
  it("has the 59 supplied entries, none duplicated", () => {
    expect(BACKRONYMS).toHaveLength(59);
    expect(new Set(BACKRONYMS).size).toBe(BACKRONYMS.length);
  });
  it("every entry spells LODNARB", () => {
    for (const line of BACKRONYMS) expect([line, initials(line)]).toEqual([line, "LODNARB"]);
  });
});

describe("the shuffle bag", () => {
  it("a fresh bag is a permutation of the catalog", () => {
    expect([...freshBag()].sort()).toEqual([...BACKRONYMS].sort());
  });

  it("shows every line once before any repeats", () => {
    let bag: string[] | null = null;
    let last: string | null = null;
    const seen: string[] = [];
    for (let i = 0; i < BACKRONYMS.length; i++) {
      const d = drawFromBag(bag, last);
      seen.push(d.line);
      bag = d.rest;
      last = d.line;
    }
    expect(new Set(seen).size).toBe(BACKRONYMS.length);
    expect(bag).toEqual([]);
  });

  it("a refill never starts with the line just shown", () => {
    // rng 0.999… makes Fisher–Yates the identity, so the fresh bag starts with entry 0.
    const d = drawFromBag([], BACKRONYMS[0], () => 0.9999);
    expect(d.line).not.toBe(BACKRONYMS[0]);
    expect(d.rest).toContain(BACKRONYMS[0]);
  });

  it("a stored bag drops unknown or malformed entries", () => {
    expect(parseBag(JSON.stringify(["not in the catalog", BACKRONYMS[3], 7]))).toEqual([BACKRONYMS[3]]);
    expect(parseBag("{")).toBeNull();
    expect(parseBag(JSON.stringify({}))).toBeNull();
    expect(parseBag(JSON.stringify(["gone"]))).toBeNull();
    expect(parseBag(null)).toBeNull();
  });

  it("persists the bag across draws", async () => {
    mockStore.clear();
    const first = await nextBackronym();
    const stored = JSON.parse(mockStore.get(BACKRONYM_BAG_KEY)!);
    expect(stored).toHaveLength(BACKRONYMS.length - 1);
    expect(stored).not.toContain(first);
    const second = await nextBackronym();
    expect(second).not.toBe(first);
    expect(JSON.parse(mockStore.get(BACKRONYM_BAG_KEY)!)).toHaveLength(BACKRONYMS.length - 2);
  });
});
