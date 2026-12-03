// The shared redaction rule: what it blanks, what it keeps, and that it is the
// SAME rule the native log capture applies.
//
// The forms below are the ones a runtime error could plausibly carry — an
// `initError` from GenieX's start-up, a JVM exception message, a hub request
// URL — and the cases that must stay readable are just as much the point:
// diagnostics that answer "REDACTED" to everything are a different failure.

import { readFileSync } from "fs";
import { join } from "path";

import {
  REDACTION_PATTERNS,
  redactDeep,
  redactOptional,
  redactSecrets,
  redactThrown,
} from "../secret-redaction";

/**
 * Line terminators as LF. A Windows checkout (`core.autocrlf=true`) delivers the Kotlin with
 * CRLF, and the extraction below splits on line breaks; only terminators change, never a
 * line's content, so the patterns compared are the same bytes.
 */
const toLf = (s: string) => s.replace(/\r\n?/g, "\n");
const readKotlin = (relative: string) => toLf(readFileSync(join(__dirname, relative), "utf8"));

const BEARER = "abcdef123456";
const BASIC = "Zm9vOmJhcg==";

/** No four-character piece of the credential survives, from either end. */
function expectGone(out: string, credential: string): void {
  for (let n = 4; n <= credential.length; n++) {
    expect(out).not.toContain(credential.slice(0, n));
    expect(out).not.toContain(credential.slice(-n));
  }
}

describe("redactSecrets — MUST REDACT", () => {
  it.each([
    ["initError with a Bearer credential", `GenieX init failed: Authorization: Bearer ${BEARER}`, BEARER],
    ["initError with a Basic credential", `GenieX init failed: Authorization: Basic ${BASIC}`, BASIC],
    ["a JS-style nested error", `Error: request failed: Authorization: Bearer ${BEARER}`, BEARER],
    ["a JVM exception", `java.lang.RuntimeException: Authorization: Basic ${BASIC}`, BASIC],
    ["a Kotlin Exception(...) message", `Exception("Authorization: Basic ${BASIC}")`, BASIC],
    ["a lower-case header", `authorization: bearer ${BEARER}`, BEARER],
  ])("%s", (_name, text, credential) => {
    const out = redactSecrets(text);
    expect(out).toMatch(/\b(?:Bearer|Basic) REDACTED/i);
    expectGone(out, credential);
  });

  it("a token query parameter, keeping its name", () => {
    expect(redactSecrets("GET https://hub.example/m?hf_token=s3cr3tvalue&ok=1 failed"))
      .toBe("GET https://hub.example/m?hf_token=REDACTED&ok=1 failed");
    expect(redactSecrets("https://hub.example/m?a=1&token=s3cr3tvalue"))
      .toBe("https://hub.example/m?a=1&token=REDACTED");
  });

  it("every credential NAME the existing policy lists", () => {
    for (const name of ["access_token", "X-Amz-Signature", "X-Amz-Credential", "client_secret",
      "password", "AccessKey", "apikey"]) {
      const out = redactSecrets(`https://h/x?${name}=valuevalue1`);
      expect(out).toBe(`https://h/x?${name}=REDACTED`);
    }
  });

  it("a multi-line exception with a stack, on whichever line the credential sits", () => {
    const text = [
      "java.io.IOException: HTTP 401 from https://hub.example/a?hf_token=s3cr3tvalue",
      "\tat com.geniex.sdk.ModelManager.pull(ModelManager.kt:120)",
      `Caused by: java.lang.IllegalStateException: Authorization: Bearer ${BEARER}`,
      "\tat com.postcog.lodnarb.npu.LodnarbNpuModule.pull(LodnarbNpuModule.kt:1650)",
    ].join("\n");
    const out = redactSecrets(text);
    expectGone(out, BEARER);
    expect(out).not.toContain("s3cr3tvalue");
    // Every line, every frame and both exception classes survive.
    expect(out.split("\n")).toHaveLength(4);
    expect(out).toContain("java.io.IOException: HTTP 401 from https://hub.example/a?hf_token=REDACTED");
    expect(out).toContain("Caused by: java.lang.IllegalStateException: Authorization: Bearer REDACTED");
    expect(out).toContain("LodnarbNpuModule.kt:1650");
  });

  it("a URL carrying a token and a header in one message", () => {
    expect(redactSecrets(`GET https://h/x?hf_token=abc123 Authorization: Bearer ${BEARER}`))
      .toBe("GET https://h/x?hf_token=REDACTED Authorization: Bearer REDACTED");
  });
});

describe("redactSecrets — MUST PRESERVE", () => {
  it("the error text around a credential", () => {
    expect(redactSecrets(`NPU_LOAD_FAILED: create failed (rc=-100003) Authorization: Bearer ${BEARER} at stage qairt`))
      .toBe("NPU_LOAD_FAILED: create failed (rc=-100003) Authorization: Bearer REDACTED at stage qairt");
  });

  it("ordinary prose mentioning bearer or basic", () => {
    for (const line of ["the bearer of bad news", "basic setup complete", "a basic step",
      "Bearer short", "GenieXSdk: Found device: HTP0 (basic)", "Disbearer abcdefgh123"]) {
      expect(redactSecrets(line)).toBe(line);
    }
  });

  it("non-secret error codes and messages, byte for byte", () => {
    for (const line of [
      "qwen3::makePipeline failed: failed to open file: null",
      "NPU_PULL_FAILED: model Qwen3-4B not found on hub",
      "chipset \"SM8850\" not found in platform.json",
      "https://hub.example/x?chipset=SM8850&precision=w4a16",
      "Llm reset returned -1",
    ]) {
      expect(redactSecrets(line)).toBe(line);
    }
  });

  it("is idempotent, so two boundaries never produce double-redaction artefacts", () => {
    const once = redactSecrets(`Authorization: Bearer ${BEARER} ?hf_token=abc&token=def`);
    expect(redactSecrets(once)).toBe(once);
    expect(once).not.toContain("REDACTED REDACTED");
    expect(once).toBe("Authorization: Bearer REDACTED ?hf_token=REDACTED&token=REDACTED");
  });

  // The existing policy's limits, pinned rather than widened in this change.
  it("keeps the existing eight-character floor for an auth-scheme value", () => {
    expect(redactSecrets("Authorization: Bearer SECRET")).toBe("Authorization: Bearer SECRET");
  });
});

describe("the helpers", () => {
  it("redactOptional keeps absence absent", () => {
    expect(redactOptional(null)).toBeNull();
    expect(redactOptional(undefined)).toBeUndefined();
    expect(redactOptional(`Basic ${BASIC}`)).toBe("Basic REDACTED");
  });

  it("redactThrown keeps the error's identity, class and code, and redacts message and stack", () => {
    const err = Object.assign(new TypeError(`load failed: Authorization: Bearer ${BEARER}`), {
      code: "NPU_LOAD_FAILED",
    });
    const out = redactThrown(err);
    expect(out).toBe(err);
    expect(err).toBeInstanceOf(TypeError);
    expect(err.code).toBe("NPU_LOAD_FAILED");
    expect(err.message).toBe("load failed: Authorization: Bearer REDACTED");
    expectGone(err.stack ?? "", BEARER);
  });

  it("redactThrown leaves a clean error exactly as it was", () => {
    const err = new Error("HTP0 not found");
    const stack = err.stack;
    redactThrown(err);
    expect(err.message).toBe("HTP0 not found");
    expect(err.stack).toBe(stack);
  });

  it("redactThrown redacts a thrown string and passes anything else through", () => {
    expect(redactThrown(`Bearer ${BEARER}`)).toBe("Bearer REDACTED");
    const odd = { reason: 1 };
    expect(redactThrown(odd)).toBe(odd);
  });

  it("redactDeep redacts every string and keeps every other value", () => {
    expect(redactDeep({
      initError: `Authorization: Bearer ${BEARER}`,
      lines: [`x Basic ${BASIC}`, "plain"],
      nested: { getPathsError: "u?token=abcdef" },
      n: 3, ok: true, none: null,
    })).toEqual({
      initError: "Authorization: Bearer REDACTED",
      lines: ["x Basic REDACTED", "plain"],
      nested: { getPathsError: "u?token=REDACTED" },
      n: 3, ok: true, none: null,
    });
  });
});

// The TypeScript rule IS the native rule. Read from the authoritative Kotlin,
// the way lib/native/__tests__/npu-log-redaction.test.ts reads it on the branch
// that repaired it: a Kotlin """raw""" string performs no escape processing, so
// its bytes are the pattern java.util.regex compiles.
describe("parity with LodnarbNpuModule.redactSecrets", () => {
  const source = readKotlin("../../../native/android-npu/LodnarbNpuModule.kt");
  function rawPattern(name: string): string {
    const start = source.indexOf(`private val ${name} =`);
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("RegexOption.IGNORE_CASE", start);
    return [...source.slice(start, end).matchAll(/"""([\s\S]*?)"""/g)].map((m) => m[1]).join("");
  }
  /** JS escapes `/` in a pattern's source; the characters matched are the same. */
  const unslash = (s: string) => s.replace(/\\\//g, "/");

  it("uses the same credential-name pattern", () => {
    expect(unslash(REDACTION_PATTERNS.SECRET_QUERY_PARAM)).toBe(rawPattern("SECRET_QUERY_PARAM"));
  });

  it("uses the same auth-scheme pattern", () => {
    // `docs/BUGS.md` #79: on a tree without that repair the Kotlin pattern
    // begins with a literal 0x08 where `\b` was meant, and matches nothing.
    // Normalized here so this asserts the INTENDED native rule either way;
    // the byte itself is the repair's own test's business, not this one's.
    const kotlin = rawPattern("AUTH_SCHEME_TOKEN").replace(/^\x08/, "\\b");
    expect(unslash(REDACTION_PATTERNS.AUTH_SCHEME_TOKEN)).toBe(kotlin);
  });

  it("replaces with the same strings", () => {
    const body = source.slice(source.indexOf("private fun redactSecrets("));
    expect(body).toContain('.replace(SECRET_QUERY_PARAM, "\\$1=REDACTED")');
    expect(body).toContain('.replace(AUTH_SCHEME_TOKEN, "\\$1 REDACTED")');
  });
});

// OAuth material (Sign in with ChatGPT). Every one of these values must disappear from any
// diagnostic text, wherever it turns up: a URL, a fragment, a form body, a JSON token
// response, or a bare JWT.
describe("redactSecrets — OAuth material", () => {
  const JWT = "eyJhbGciOiJSUzI1NiIsImtpZCI6ImsxIn0.eyJzdWIiOiJ1c2VyLTEiLCJub25jZSI6Ik4ifQ.c2lnbmF0dXJlLWJ5dGVz";

  it.each([
    ["authorization URL", "https://auth.openai.com/api/accounts/authorize?client_id=oaiapp_1&state=STATEVALUE1&nonce=NONCEVALUE1&code_challenge=CH&login_hint=me%40x.com&id_token_hint=" + JWT,
      ["STATEVALUE1", "NONCEVALUE1", "me%40x.com", "c2lnbmF0dXJl"]],
    ["callback URL", "http://127.0.0.1:50123/auth/callback?code=AUTHCODE9&state=STATEVALUE2&client_id=oaiapp_1", ["AUTHCODE9", "STATEVALUE2"]],
    ["form body (first field has no ?/&)", "code=AUTHCODE7&code_verifier=VERIFIER77&grant_type=authorization_code", ["AUTHCODE7", "VERIFIER77"]],
    ["refresh form", "grant_type=refresh_token&refresh_token=RTVALUE5&client_id=oaiapp_1", ["RTVALUE5"]],
    ["JSON token response", `{"access_token":"ATVALUE1","refresh_token": "RTVALUE1","id_token":"${JWT}","expires_in":3600}`, ["ATVALUE1", "RTVALUE1", "c2lnbmF0dXJl"]],
    ["bare JWT in prose", `validation failed for ${JWT} at exp`, ["c2lnbmF0dXJl", "eyJzdWIiOiJ1c2VyLTEi"]],
  ])("%s", (_name, text, secrets) => {
    const out = redactSecrets(text);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(redactSecrets(out)).toBe(out); // idempotent
  });

  it("keeps the diagnostic shape: names, client id, grant type and error codes stay", () => {
    expect(redactSecrets("http://127.0.0.1:1/auth/callback?code=X1&state=S1&client_id=oaiapp_1&error=access_denied"))
      .toBe("http://127.0.0.1:1/auth/callback?code=REDACTED&state=REDACTED&client_id=oaiapp_1&error=access_denied");
    expect(redactSecrets('{"error":"invalid_grant","refresh_token":"R"}')).toBe('{"error":"invalid_grant","refresh_token":"REDACTED"}');
    expect(redactSecrets("plan state granted; country_code=IT; encode=1")).toBe("plan state granted; country_code=IT; encode=1");
  });
});

// The whole TypeScript rule, OAuth patterns included, IS LodnarbSecretRedaction.kt — the
// always-built native twin.
const PARITY_NAMES = ["SECRET_QUERY_PARAM", "AUTH_SCHEME_TOKEN", "OAUTH_FLOW_PARAM", "JSON_CREDENTIAL_FIELD", "BARE_JWT"] as const;

/**
 * All raw-string pieces of a `Regex(...)` declaration in LF `source`, joined (greedy per line,
 * so embedded quotes survive). The declaration ends at the first blank line.
 */
function extractRawPattern(source: string, name: string): string {
  const start = source.indexOf(`private val ${name} =`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n\n", start);
  const block = source.slice(start, end === -1 ? undefined : end);
  return block.split("\n").map((line) => /"""(.*)"""/.exec(line)?.[1] ?? "").join("");
}

describe("parity with LodnarbSecretRedaction.redactSecrets", () => {
  const source = readKotlin("../../../native/android/src/main/java/com/postcog/lodnarb/LodnarbSecretRedaction.kt");
  const rawPattern = (name: string) => extractRawPattern(source, name);
  const unslash = (s: string) => s.replace(/\\\//g, "/");

  it("extracts identical patterns from LF and CRLF copies of the same source", () => {
    const lf = source;
    const crlf = lf.replace(/\n/g, "\r\n");
    for (const name of PARITY_NAMES) {
      const fromLf = extractRawPattern(lf, name);
      expect(fromLf.length).toBeGreaterThan(0);
      expect(fromLf).not.toContain("\r");
      expect(extractRawPattern(toLf(crlf), name)).toBe(fromLf);
    }
  });

  it.each(PARITY_NAMES)(
    "%s is the same pattern",
    (name) => {
      expect(unslash(REDACTION_PATTERNS[name])).toBe(rawPattern(name));
    },
  );

  it("replaces with the same strings, in the same order", () => {
    const body = source.slice(source.indexOf("fun redactSecrets("));
    const order = ["SECRET_QUERY_PARAM", "AUTH_SCHEME_TOKEN", "OAUTH_FLOW_PARAM", "JSON_CREDENTIAL_FIELD", "BARE_JWT"]
      .map((n) => body.indexOf(`.replace(${n},`));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(body).toContain('.replace(SECRET_QUERY_PARAM, "\\$1=REDACTED")');
    expect(body).toContain('.replace(AUTH_SCHEME_TOKEN, "\\$1 REDACTED")');
    expect(body).toContain('.replace(OAUTH_FLOW_PARAM, "\\$1=REDACTED")');
    expect(body).toContain('.replace(JSON_CREDENTIAL_FIELD, "\\"\\$1\\":\\"REDACTED\\"")');
    expect(body).toContain('.replace(BARE_JWT, "REDACTED_JWT")');
  });

  it("the two shared patterns are also byte-identical to LodnarbNpuModule's", () => {
    const npu = readKotlin("../../../native/android-npu/LodnarbNpuModule.kt");
    for (const name of ["SECRET_QUERY_PARAM", "AUTH_SCHEME_TOKEN"]) {
      const start = npu.indexOf(`private val ${name} =`);
      const block = npu.slice(start, npu.indexOf("RegexOption.IGNORE_CASE", start));
      const raw = block.split("\n").map((line) => /"""(.*)"""/.exec(line)?.[1] ?? "").join("").replace(/^\x08/, "\\b");
      expect(raw).toBe(rawPattern(name));
    }
  });
});
