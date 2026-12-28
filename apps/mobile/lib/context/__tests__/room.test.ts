import { contextRoom } from "../room";

const said = (role: string, content: string, promptTokens?: number) =>
  ({ role, content, ...(promptTokens === undefined ? {} : { generation: { promptTokens } }) });

it("a new chat counts the instructions and the draft, and keeps room for the answer", () => {
  expect(contextRoom({ context: 4096, messages: [], draft: "", promptChars: 300 }))
    .toEqual({ context: 4096, used: 108, draft: 0, answer: 1024, left: 2964, counted: false });
  expect(contextRoom({ context: 16_384, messages: [], draft: "x".repeat(3000), promptChars: 300 }))
    .toMatchObject({ draft: 1008, answer: 2048, left: 16_384 - 108 - 1008 - 2048 });
});

it("starts from the engine's own count and adds only what came after it", () => {
  const messages = [said("user", "a".repeat(9000)), said("assistant", "b".repeat(300), 900), said("user", "c".repeat(30))];
  expect(contextRoom({ context: 8192, messages, draft: "", promptChars: 9999 }))
    .toMatchObject({ used: 900 + 108 + 18, counted: true });
});

it("says by how much a text is too long", () => {
  expect(contextRoom({ context: 4096, messages: [], draft: "x".repeat(12_000), promptChars: 0 }).left).toBeLessThan(0);
});
