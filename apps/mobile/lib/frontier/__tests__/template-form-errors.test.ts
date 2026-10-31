// The Add custom provider form's refusals, in the user's words. The REAL schema (parseCustomProvider)
// decides what is refused; templateFormErrors only says which field and why.

import { CatalogError, parseCustomProvider, PROVIDER_ID_PATTERN, type CustomTemplateId } from "../records";
import { customProviderFromTemplate, templateFormErrors, type TemplateFormErrors } from "../templates";

type Input = { id: string; name: string; extra: string };
const OK: Input = { id: "lan-lmstudio", name: "Living-room LM Studio", extra: "http://192.168.1.10:1234" };

/** Submit like the form does; the schema must refuse, and the refusal is mapped. */
function refuse(template: CustomTemplateId, input: Input, needs: "url" | "packageName" | null = "url"): TemplateFormErrors {
  const draft = customProviderFromTemplate(template, {
    id: input.id, displayName: input.name,
    ...(needs === "url" ? { url: input.extra } : needs === "packageName" ? { packageName: input.extra } : {}),
  });
  let err: unknown;
  try {
    parseCustomProvider(draft);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(CatalogError);
  const mapped = templateFormErrors(template, input, err)!;
  expect(mapped).not.toBeNull();
  return mapped;
}

/** Nothing internal: no regex, record path or checker phrasing. */
function expectFriendly(e: TemplateFormErrors) {
  for (const m of [...Object.values(e.fields), e.form].filter(Boolean) as string[]) {
    expect(m).not.toMatch(/must match|\^|\$\/|provider\.|transports\[|non-empty string|CatalogError|Invalid custom provider/);
  }
}

describe("OpenAI-compatible API form", () => {
  const t = "openai_compatible_api" as const;

  it("all fields empty: one required message per field, at that field", () => {
    const e = refuse(t, { id: "", name: "", extra: "" });
    expect(e.fields).toEqual({
      id: "Provider ID is required.",
      name: "Display name is required.",
      extra: "Base URL is required. Example: http://192.168.1.10:1234",
    });
    expect(e.form).toBeNull();
    expectFriendly(e);
  });

  it.each([
    ["LAN", "Use lowercase letters, numbers, - or _, starting with a letter."],
    ["1lan", "Use lowercase letters, numbers, - or _, starting with a letter."],
    ["lan studio", "Use lowercase letters, numbers, - or _, starting with a letter."],
    ["lan.studio", "Use lowercase letters, numbers, - or _, starting with a letter."],
    ["-lan", "Use lowercase letters, numbers, - or _, starting with a letter."],
    ["l", "Provider ID must be at least 2 characters."],
    ["a".repeat(49), "Provider ID must be at most 48 characters."],
  ])("malformed Provider ID %j is refused with a friendly message", (id, message) => {
    const e = refuse(t, { ...OK, id });
    expect(e.fields).toEqual({ id: message });
    expectFriendly(e);
  });

  it("Provider ID length boundaries are the schema's own (2 and 48 accepted)", () => {
    expect(PROVIDER_ID_PATTERN.test("ab")).toBe(true);
    expect(PROVIDER_ID_PATTERN.test("a".repeat(48))).toBe(true);
    expect(PROVIDER_ID_PATTERN.test("a")).toBe(false);
    expect(PROVIDER_ID_PATTERN.test("a".repeat(49))).toBe(false);
    for (const id of ["ab", "a".repeat(48), "lan_2-x"]) {
      expect(() => parseCustomProvider(customProviderFromTemplate(t, { id, displayName: "X", url: OK.extra }))).not.toThrow();
    }
  });

  it.each([
    ["192.168.1.10:1234", "Start with http:// or https://, for example http://192.168.1.10:1234"],
    ["ftp://192.168.1.10", "Start with http:// or https://, for example http://192.168.1.10:1234"],
    ["http://192.168.1.10:1234/?key=abc", "Base URL cannot contain a query (?…) or fragment (#…)."],
    ["http://192.168.1.10:1234#x", "Base URL cannot contain a query (?…) or fragment (#…)."],
    ["http://", "Enter a full URL such as http://192.168.1.10:1234"],
    ["http://user:secret@192.168.1.10:1234", "Base URL cannot contain a user name or password (the part before @)."],
    ["http://" + "a".repeat(2001), "Base URL must be at most 2,000 characters."],
  ])("malformed Base URL %j is refused with a friendly message", (extra, message) => {
    const e = refuse(t, { ...OK, extra });
    expect(e.fields).toEqual({ extra: message });
    expectFriendly(e);
    // The refused value is not echoed back (it may hold a credential).
    expect(e.fields.extra).not.toContain("secret");
  });

  it("overlong Display name", () => {
    const e = refuse(t, { ...OK, name: "x".repeat(201) });
    expect(e.fields).toEqual({ name: "Display name must be at most 200 characters." });
  });

  it("several bad fields at once: each gets its own message", () => {
    const e = refuse(t, { id: "Bad ID", name: "", extra: "lan:1234" });
    expect(Object.keys(e.fields).sort()).toEqual(["extra", "id", "name"]);
    expectFriendly(e);
  });

  it("the examples shown on the form are accepted", () => {
    expect(() => parseCustomProvider(customProviderFromTemplate(t, { id: OK.id, displayName: OK.name, url: OK.extra }))).not.toThrow();
  });
});

describe("other templates", () => {
  it("Android app handoff: a bad package is one message at the package field", () => {
    const empty = refuse("android_app_handoff", { id: "notes", name: "Notes", extra: "" }, "packageName");
    expect(empty.fields).toEqual({ extra: "Android package is required. Example: com.example.notes" });
    const bad = refuse("android_app_handoff", { id: "notes", name: "Notes", extra: "notes" }, "packageName");
    expect(bad.fields).toEqual({ extra: "Enter a package name like com.example.notes: letters, digits and _, in parts separated by dots." });
    expect(bad.form).toBeNull();
  });

  it.each([
    ["", "Link URI is required. Example: myapp://ask?q={prompt}"],
    ["ask?q={prompt}", "Enter a full URI with a scheme, for example myapp://ask?q={prompt}"],
    ["tel:123", "Links starting with tel: are not allowed here."],
    ["http://example.com/?q={prompt}", "Link URI cannot use http://."],
  ])("Deep link %j", (extra, message) => {
    const e = refuse("deep_link", { id: "link", name: "Link", extra });
    expect(e.fields).toEqual({ extra: message });
    expectFriendly(e);
  });

  it("Custom / local needs only id and name", () => {
    const e = refuse("custom_local", { id: "", name: "", extra: "" }, null);
    expect(e.fields).toEqual({ id: "Provider ID is required.", name: "Display name is required." });
  });
});

describe("what is not a form problem", () => {
  it("an id collision is placed at the Provider ID field", () => {
    const e = templateFormErrors("custom_local", { id: "chatgpt", name: "Mine", extra: "" },
      new CatalogError("id_collision", '"chatgpt" is the id of a shipped provider'));
    expect(e).toEqual({ fields: { id: "Another provider already uses this Provider ID. Choose a different one." }, form: null });
  });

  it("an issue on no form field becomes one generic form-level line, never the raw path", () => {
    const e = templateFormErrors("openai_compatible_api", OK,
      new CatalogError("invalid", "Invalid custom provider", [{ path: "provider.version", message: "must be 1" }]))!;
    expect(e.fields).toEqual({});
    expect(e.form).toBe("This provider could not be created from these values. Check the fields and try again.");
    expectFriendly(e);
  });

  it("an unrecognised checker message on a known field still says nothing internal", () => {
    const e = templateFormErrors("openai_compatible_api", OK,
      new CatalogError("invalid", "Invalid custom provider", [{ path: "provider.transports[0].baseUrl", message: "must match /x/" }]))!;
    expect(e.fields).toEqual({ extra: "Base URL is not valid." });
  });

  it("storage and other non-validation failures are not form errors (reported as they are)", () => {
    expect(templateFormErrors("openai_compatible_api", OK, new Error("database is locked"))).toBeNull();
    expect(templateFormErrors("openai_compatible_api", OK, new CatalogError("not_found", "No custom provider"))).toBeNull();
  });
});
