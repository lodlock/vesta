// Resolving a contact for an ACTION must never pick one of several people.
//
// The lookup used to take the first address-book entry whose name contained the
// query, so "call Anna" in a book holding Anna Rossi and Anna Bianchi dialled
// whichever one the platform listed first — with a confirmation that said only
// "Anna". Nothing about that is recoverable after the fact.
//
// expo-contacts is mocked; everything else here is the real resolution and the
// real call/SMS launchers, so a regression in either shows up as a dialer that
// opened when it should have asked.

import * as Contacts from "expo-contacts";
import { Linking } from "react-native";
import { resolveContactNumber } from "../contacts";
import { makeCall, sendSms } from "../communication";

jest.mock("expo-contacts", () => ({
  Fields: { Name: "name", PhoneNumbers: "phoneNumbers" },
  requestPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  getContactsAsync: jest.fn(async () => ({ data: [] })),
  getContactByIdAsync: jest.fn(async () => null),
}));
jest.mock("react-native", () => ({ Linking: { openURL: jest.fn(async () => {}) } }));

const mockGetContacts = Contacts.getContactsAsync as jest.MockedFunction<
  typeof Contacts.getContactsAsync
>;
const mockGetById = Contacts.getContactByIdAsync as jest.MockedFunction<
  typeof Contacts.getContactByIdAsync
>;
const mockPermissions = Contacts.requestPermissionsAsync as jest.MockedFunction<
  typeof Contacts.requestPermissionsAsync
>;
const mockOpen = Linking.openURL as jest.MockedFunction<typeof Linking.openURL>;

/** One address-book row, in the shape expo-contacts hands back. */
const contact = (id: string, name: string, number: string) =>
  ({ id, name, phoneNumbers: [{ number }] }) as unknown as Contacts.Contact;

const book = (...rows: Contacts.Contact[]) => {
  mockGetContacts.mockResolvedValue({ data: rows } as never);
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPermissions.mockResolvedValue({ status: "granted" } as never);
  mockGetById.mockResolvedValue(null as never);
  book();
});

describe("one match", () => {
  it("resolves a unique contact", async () => {
    book(contact("1", "Anna Rossi", "+39 333 1111111"));

    await expect(resolveContactNumber("Anna")).resolves.toEqual({
      ok: true,
      name: "Anna Rossi",
      number: "+393331111111",
    });
  });

  it("resolves a raw number without touching the address book", async () => {
    await expect(resolveContactNumber("+39 333 1234567")).resolves.toEqual({
      ok: true,
      name: "+39 333 1234567",
      number: "+393331234567",
    });
    expect(mockGetContacts).not.toHaveBeenCalled();
  });

  it("ignores a candidate with no phone number", async () => {
    book(
      { id: "1", name: "Anna Bianchi", phoneNumbers: [] } as unknown as Contacts.Contact,
      contact("2", "Anna Rossi", "+393332222222"),
    );

    await expect(resolveContactNumber("Anna")).resolves.toMatchObject({
      ok: true,
      name: "Anna Rossi",
    });
  });
});

describe("two contacts sharing a first name", () => {
  it("does not choose, and says who it found", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"), contact("2", "Anna Bianchi", "+393332222222"));

    await expect(resolveContactNumber("Anna")).resolves.toEqual({
      ok: false,
      reason: "ambiguous",
      matches: ["Anna Rossi", "Anna Bianchi"],
    });
  });

  it("resolves the one the user named in full", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"), contact("2", "Anna Bianchi", "+393332222222"));

    await expect(resolveContactNumber("Anna Bianchi")).resolves.toEqual({
      ok: true,
      name: "Anna Bianchi",
      number: "+393332222222",
    });
  });

  it("matches a full name whatever the case and spacing", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"), contact("2", "Anna Bianchi", "+393332222222"));

    await expect(resolveContactNumber("  anna   BIANCHI ")).resolves.toMatchObject({
      ok: true,
      name: "Anna Bianchi",
    });
  });

  it("prefers an exact full name over a longer one that contains it", async () => {
    // "Anna Rossi" is also a substring of "Anna Rossini", so the partial filter
    // returns both. The exact match is the one the user named.
    book(contact("1", "Anna Rossi", "+393331111111"), contact("2", "Anna Rossini", "+393332222222"));

    await expect(resolveContactNumber("Anna Rossi")).resolves.toMatchObject({
      ok: true,
      name: "Anna Rossi",
    });
  });

  it("is still ambiguous when two rows share one exact name", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"), contact("2", "Anna Rossi", "+393332222222"));

    await expect(resolveContactNumber("Anna Rossi")).resolves.toMatchObject({
      ok: false,
      reason: "ambiguous",
    });
  });

  it("caps the names it reports", async () => {
    book(
      ...Array.from({ length: 9 }, (_, i) => contact(String(i), `Anna ${i}`, `+3933300000${i}`)),
    );

    const result = await resolveContactNumber("Anna");
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason === "ambiguous" && result.matches.length).toBe(5);
  });
});

describe("an exact identifier", () => {
  it("resolves a contact id once the name search finds nothing", async () => {
    book();
    mockGetById.mockResolvedValue(
      contact("3f2a9c14bd7e", "Anna Rossi", "+393331111111") as never,
    );

    await expect(resolveContactNumber("3f2a9c14bd7e")).resolves.toEqual({
      ok: true,
      name: "Anna Rossi",
      number: "+393331111111",
    });
  });

  it("does not treat a spoken name as an id", async () => {
    book();
    await expect(resolveContactNumber("Anna Bianchi")).resolves.toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(mockGetById).not.toHaveBeenCalled();
  });

  it("falls back to not_found when the runtime has no id lookup", async () => {
    book();
    mockGetById.mockRejectedValue(new Error("unsupported") as never);

    await expect(resolveContactNumber("3f2a9c14bd7e")).resolves.toEqual({
      ok: false,
      reason: "not_found",
    });
  });
});

describe("no match, and no permission", () => {
  it("reports a genuine no-match", async () => {
    book(contact("1", "Marco Verdi", "+393331111111"));
    await expect(resolveContactNumber("Anna")).resolves.toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  it("does not claim a contact is absent when it was not allowed to look", async () => {
    mockPermissions.mockResolvedValue({ status: "denied" } as never);
    await expect(resolveContactNumber("Anna")).resolves.toEqual({
      ok: false,
      reason: "permission",
    });
  });
});

describe("the action tools refuse rather than guess", () => {
  it("does not open the dialer for an ambiguous name", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"), contact("2", "Anna Bianchi", "+393332222222"));

    const result = await makeCall("Anna", "en");

    expect(result.success).toBe(false);
    expect(mockOpen).not.toHaveBeenCalled();
    expect(result.message).toContain("Anna Rossi");
    expect(result.message).toContain("Anna Bianchi");
    expect(result.error).toContain("ambiguous");
  });

  it("does not open the messaging app for an ambiguous name", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"), contact("2", "Anna Bianchi", "+393332222222"));

    const result = await sendSms("Anna", "on my way", "en");

    expect(result.success).toBe(false);
    expect(mockOpen).not.toHaveBeenCalled();
  });

  it("asks in Italian in an Italian session", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"), contact("2", "Anna Bianchi", "+393332222222"));

    const result = await makeCall("Anna", "it");
    expect(result.message).toContain("Quale?");
  });

  it("still places an unambiguous call", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"));

    const result = await makeCall("Anna", "en");

    expect(result.success).toBe(true);
    expect(mockOpen).toHaveBeenCalledWith("tel:+393331111111");
  });

  it("still sends an unambiguous message", async () => {
    book(contact("1", "Anna Rossi", "+393331111111"));

    const result = await sendSms("Anna Rossi", "on my way", "en");

    expect(result.success).toBe(true);
    expect(mockOpen).toHaveBeenCalledWith("sms:+393331111111?body=on%20my%20way");
  });
});
