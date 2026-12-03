// `LodnarbNpuModule.redactSecrets`, asserted against the Kotlin that defines it.
//
// SOURCE-LEVEL, and that is the same named compromise share-intent.test.ts
// makes: the NPU bridge is an opt-in build with no JVM test source set, so
// nothing here runs Kotlin. What this file does instead is read the two
// patterns out of the authoritative source — Kotlin """raw""" strings perform
// no escape processing, so their bytes ARE the pattern `Regex` hands to
// java.util.regex — and run them, with the same two replacements, as
// JavaScript regular expressions. For the constructs these patterns use (`\b`,
// `\s`, ASCII classes, `{8,}`, alternation, ASCII case folding) the two
// engines agree; for anything wider this is an approximation, not a proof.
//
// It exists because AUTH_SCHEME_TOKEN once began with a literal 0x08 byte
// where `\b` was meant. That built cleanly, ran cleanly, and redacted no
// `Authorization: Bearer …` value at all.

import { readFileSync } from "fs";
import { join } from "path";

const source = readFileSync(join(__dirname, "../../../native/android-npu/LodnarbNpuModule.kt"), "utf8");

/** The raw-string fragments of one `private val NAME = Regex(...)`, joined. */
function rawPattern(name: string): string {
  const start = source.indexOf(`private val ${name} =`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("RegexOption.IGNORE_CASE", start);
  expect(end).toBeGreaterThan(start);
  const fragments = [...source.slice(start, end).matchAll(/"""([\s\S]*?)"""/g)].map((m) => m[1]);
  expect(fragments.length).toBeGreaterThan(0);
  return fragments.join("");
}

/** The body of `redactSecrets`, so a match cannot come from another method. */
function redactBody(): string {
  const start = source.indexOf("private fun redactSecrets(");
  expect(start).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf("\n    /**", start));
}

/** Kotlin's `"\$1 REDACTED"` is the Java replacement string `$1 REDACTED`. */
function replacementFor(name: string): string {
  const call = new RegExp(`\\.replace\\(${name},\\s*"((?:[^"\\\\]|\\\\.)*)"\\)`).exec(redactBody());
  expect(call).not.toBeNull();
  return call![1].replace(/\\\$/g, "$");
}

const QUERY = rawPattern("SECRET_QUERY_PARAM");
const AUTH = rawPattern("AUTH_SCHEME_TOKEN");

function redact(line: string): string {
  return line
    .replace(new RegExp(QUERY, "gi"), replacementFor("SECRET_QUERY_PARAM"))
    .replace(new RegExp(AUTH, "gi"), replacementFor("AUTH_SCHEME_TOKEN"));
}

describe("redactSecrets' patterns", () => {
  it("are free of control characters", () => {
    for (const pattern of [QUERY, AUTH]) expect(pattern).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it("anchors the auth scheme on a word boundary, written as the two characters \\b", () => {
    expect(AUTH.slice(0, 2)).toBe("\\b");
    expect(AUTH).toContain("(Bearer|Basic)");
  });

  it("applies both, case-insensitively, keeping the scheme and the parameter name", () => {
    expect(replacementFor("AUTH_SCHEME_TOKEN")).toBe("$1 REDACTED");
    expect(replacementFor("SECRET_QUERY_PARAM")).toBe("$1=REDACTED");
    const block = source.slice(source.indexOf("private val AUTH_SCHEME_TOKEN ="));
    expect(block.slice(0, block.indexOf("\n\n"))).toContain("RegexOption.IGNORE_CASE");
  });
});

describe("redactSecrets", () => {
  const secrets: Array<[string, string]> = [
    ["Authorization: Bearer secret-token", "secret-token"],
    ["authorization: bearer secret-token", "secret-token"],
    ["AUTHORIZATION: BEARER abcdef123", "abcdef123"],
    ["Authorization: Basic Zm9vOmJhcg==", "Zm9vOmJhcg=="],
    ["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["10-25 12:00:01.123  4242  4243 E GenieXSdk: GET /x headers={Authorization: Bearer eyJhbGciOi.J9.sig_-~+/} status=401",
      "eyJhbGciOi.J9.sig_-~+/"],
    ["auth=\"Bearer abcdefgh12345678\", retry", "abcdefgh12345678"],
  ];

  it.each(secrets)("blanks the whole credential in %j", (line, credential) => {
    const out = redact(line);
    expect(out).toMatch(/\b(?:Bearer|Basic) REDACTED/i);
    // No piece of the credential survives: not a prefix, not a suffix.
    for (let n = 4; n <= credential.length; n++) {
      expect(out).not.toContain(credential.slice(0, n));
      expect(out).not.toContain(credential.slice(-n));
    }
  });

  it("keeps the diagnostic text around the credential", () => {
    expect(redact("10-25 E GenieXSdk: headers={Authorization: Bearer secret-token} status=401"))
      .toBe("10-25 E GenieXSdk: headers={Authorization: Bearer REDACTED} status=401");
    expect(redact("authorization: bearer secret-token")).toBe("authorization: bearer REDACTED");
  });

  it("leaves ordinary prose alone", () => {
    for (const line of ["the bearer of bad news", "basic setup complete", "a basic step",
      "Disbearer abcdefgh123", "GenieXSdk: Found device: HTP0 (basic)"]) {
      expect(redact(line)).toBe(line);
    }
  });

  it("still blanks a credential-named query parameter, alongside an auth header", () => {
    expect(redact("GET https://h/x?hf_token=abc123&ok=1")).toBe("GET https://h/x?hf_token=REDACTED&ok=1");
    expect(redact("GET https://h/x?hf_token=abc123 Authorization: Bearer secret-token"))
      .toBe("GET https://h/x?hf_token=REDACTED Authorization: Bearer REDACTED");
  });

  // Known, pre-existing limits of the pattern as designed, pinned so a change
  // to either is a decision rather than an accident: a value under eight
  // characters is not treated as a credential, and the scheme word followed by
  // a long ordinary word is (over-redaction in a diagnostic is the safe side).
  it("documents its length floor and its over-redaction direction", () => {
    expect(redact("Bearer short")).toBe("Bearer short");
    expect(redact("the bearer instrument")).toBe("the bearer REDACTED");
  });
});
