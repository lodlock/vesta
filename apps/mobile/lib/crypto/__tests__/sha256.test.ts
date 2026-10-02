// SHA-256, against the vectors and against Node.
//
// This digest decides whether a router artifact may be activated. A wrong
// implementation does not fail loudly — it makes a correct artifact look
// tampered with, or, worse, makes two different prompts hash the same. So it is
// pinned three ways: the published FIPS 180-4 vectors, a differential test
// against Node's own `crypto` over awkward inputs, and the block-boundary
// lengths where a padding bug lives.
//
// The differential half is the one that matters most: it is the same comparison
// the build-time tool-surface freeze makes, so an implementation that passed the
// vectors and still disagreed with Node on a multi-byte character would be
// caught here rather than on device.

import { createHash } from "crypto";
import { sha256Utf8, utf8Bytes } from "../sha256";

const node = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("published vectors", () => {
  it.each([
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    ],
  ])("hashes %p", (input, expected) => {
    expect(sha256Utf8(input)).toBe(expected);
  });

  it("hashes a million 'a's", () => {
    expect(sha256Utf8("a".repeat(1000000))).toBe(
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    );
  });
});

describe("agrees with Node over awkward input", () => {
  it.each([
    ["ascii", "Set a timer for 20 minutes."],
    ["two-byte", "Chiama Irene o Tommaso. Caffè, perché, più."],
    ["three-byte", "日本語のテキスト、全角「」も。"],
    ["four-byte", "emoji: 😀🎉🇮🇹 and a ZWJ family 👨‍👩‍👧"],
    ["combining", "é vs é"],
    ["newlines and tabs", "line one\nline\ttwo\r\n"],
    ["json", JSON.stringify({ tool: "set_timer", parameters: { minutes: 20 } })],
    ["lone high surrogate", "before \ud800 after"],
    ["lone low surrogate", "before \udc00 after"],
    ["null byte", "a\u0000b"],
    ["U+FFFD itself", "already � replaced"],
  ])("%s", (_label, input) => {
    expect(sha256Utf8(input)).toBe(node(input));
  });

  it("maps an unpaired surrogate to U+FFFD, exactly as Node does", () => {
    // Not an incidental agreement: both sides must land on the same bytes for
    // the same reason, or a prompt containing one would hash differently on
    // device than in the freeze test.
    expect(sha256Utf8("\ud800")).toBe(sha256Utf8("�"));
    expect(sha256Utf8("\ud800")).toBe(node("\ud800"));
  });
});

describe("block boundaries", () => {
  // 55/56/57 and 63/64/65 are where a padding or length-field bug lives: 56 is
  // the last length that fits its own length word, and 64 is one whole block.
  it.each([0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000])(
    "agrees with Node at %i bytes",
    (length) => {
      const input = "x".repeat(length);
      expect(sha256Utf8(input)).toBe(node(input));
    },
  );
});

describe("output shape", () => {
  it("is always 64 lowercase hex characters", () => {
    for (const input of ["", "a", "a".repeat(200), "é", "😀"]) {
      expect(sha256Utf8(input)).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("distinguishes inputs a careless digest would collapse", () => {
    // Specifically: trailing whitespace and key order in serialized JSON. Both
    // are ways two "equivalent" tool surfaces could be byte-different, which is
    // the whole point of comparing bytes rather than versions.
    expect(sha256Utf8("abc")).not.toBe(sha256Utf8("abc "));
    expect(sha256Utf8('{"a":1,"b":2}')).not.toBe(sha256Utf8('{"b":2,"a":1}'));
  });
});

describe("the encoder", () => {
  it("produces the same bytes as Node's Buffer", () => {
    for (const input of ["abc", "caffè", "日本", "😀", "a\ud800b"]) {
      expect(Array.from(utf8Bytes(input))).toEqual(Array.from(Buffer.from(input, "utf8")));
    }
  });
});
