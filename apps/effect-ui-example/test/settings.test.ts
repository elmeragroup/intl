import { describe, expect, it } from "vitest";

import { INITIAL_SETTINGS, draftOf, editDraft, parseSettings, settingsErrors } from "../src/data/settings.ts";

// The opening draft, as the form holds it.
const draft = draftOf(INITIAL_SETTINGS);

// Unit under test: parseSettings's email field, which the form and the API both run, the API on whatever a client
// posts. Oracle, stated per row: RFC 5321 §4.5.3.1.3, a forward path of at most 256 octets, so an address of at most
// 254 between its angle brackets, counted in UTF-8 (RFC 6531 §3.3 carries the limit over to addresses outside ASCII);
// the rest is the app's own policy, written in settings.ts: a local part, an `@` and a domain of two or more
// dot-separated labels, nothing empty and no whitespace.
describe("parseSettings: email", () => {
  // An address of `length` characters: a local part of `a`s, then `@example.com`.
  const addressOfLength = (length: number) => `${"a".repeat(length - "@example.com".length)}@example.com`;

  // An address of `octets` UTF-8 octets in fewer characters: a local part of `ø`s, two octets each, then one `a` when
  // the count is odd, then `@example.com`.
  const multibyteAddressOf = (octets: number) => {
    const local = octets - "@example.com".length;

    return `${"ø".repeat(Math.floor(local / 2))}${local % 2 === 1 ? "a" : ""}@example.com`;
  };

  it.each([
    { email: "name@example.com", parses: true, why: "a local part and a two-label domain" },
    { email: "first.last@mail.example.co", parses: true, why: "dots in the local part, three labels" },
    { email: "  name@example.com  ", parses: true, why: "spaces around the address, which the parse trims" },
    { email: addressOfLength(254), parses: true, why: "RFC 5321's longest address, 254 characters" },
    { email: addressOfLength(255), parses: false, why: "one character past RFC 5321's limit" },
    { email: multibyteAddressOf(254), parses: true, why: "254 octets in 133 characters, at the limit" },
    { email: multibyteAddressOf(255), parses: false, why: "255 octets in 134 characters, one octet past it" },
    { email: "name@example", parses: false, why: "a domain of one label" },
    { email: "name@example..com", parses: false, why: "an empty label" },
    { email: "name@.example.com", parses: false, why: "a domain that starts with a dot" },
    { email: "name@example.com.", parses: false, why: "a domain that ends with a dot" },
    { email: "na me@example.com", parses: false, why: "whitespace in the local part" },
    { email: "name@@example.com", parses: false, why: "two `@`s" },
    { email: "", parses: false, why: "no address" },
  ])("$why: $parses", ({ email, parses }) => {
    expect(settingsErrors({ ...draft, email }).includes("email")).toBe(!parses);
  });
});

// Unit under test: parseSettings's threshold, the alert price as the visitor typed it, which the form and the API both
// run. Oracle: the app's policy, written in the field's message ("a whole number of øre from 1 to 999"), stated per
// row, and CLDR's decimal and grouping separators for the app's four locales (en `.` and `,`; nb, sv and fi `,` and a
// no-break or narrow no-break space): a number written with any of them is not a whole number as typed, so it is no
// threshold, never the digits left once the separator is dropped.
describe("parseSettings: threshold", () => {
  it.each([
    { text: "1", ore: 1, why: "the lowest price" },
    { text: "999", ore: 999, why: "the highest price" },
    { text: " 150 ", ore: 150, why: "spaces around the number" },
    { text: "007", ore: 7, why: "leading zeros" },
    { text: "0", ore: undefined, why: "below the lowest" },
    { text: "1000", ore: undefined, why: "above the highest" },
    { text: "12.5", ore: undefined, why: "a fraction with en's decimal point" },
    { text: "12,5", ore: undefined, why: "a fraction with nb's, sv's and fi's decimal comma" },
    { text: "12,0", ore: undefined, why: "a whole number written with a decimal comma" },
    { text: "1,000", ore: undefined, why: "en's grouping comma" },
    { text: "1\u00A0000", ore: undefined, why: "nb's grouping no-break space" },
    { text: "1\u202F000", ore: undefined, why: "sv's and fi's grouping narrow no-break space" },
    { text: "1e2", ore: undefined, why: "an exponent, which Number reads as 100" },
    { text: "0x10", ore: undefined, why: "hexadecimal, which Number reads as 16" },
    { text: "+150", ore: undefined, why: "a sign" },
    { text: "-5", ore: undefined, why: "a negative number" },
    { text: "\u0661\u0665\u0660", ore: undefined, why: "digits outside ASCII" },
    { text: "", ore: undefined, why: "nothing" },
    { text: "abc", ore: undefined, why: "no number" },
  ])("$why: $ore", ({ text, ore }) => {
    // With the alerts on, a threshold that parses is the alert's price in øre, and one that does not is the one field
    // the opening draft gets wrong.
    const expected =
      ore === undefined
        ? { _tag: "err", errors: ["threshold"] }
        : { _tag: "ok", value: { alerts: { _tag: "Above", ore } } };

    expect(parseSettings({ ...draft, alertsOn: true, threshold: text })).toMatchObject(expected);
  });
});

// Unit under test: editDraft, how one control's edit lands on the draft. Oracle: the draft the edits state, field by
// field: each edit changes its own field and keeps every other as the edit before left it, so two edits made before
// the form renders again both survive, which a draft rebuilt from the last render would not.
describe("editDraft", () => {
  it("keeps both of two edits applied in turn to the same draft", () => {
    const edited = editDraft(editDraft(draft, { _tag: "Name", value: "Kari" }), {
      _tag: "Threshold",
      value: "90",
    });

    expect(edited).toEqual({ ...draft, name: "Kari", threshold: "90" });
  });

  it.each([
    { edit: { _tag: "Email", value: "kari@example.com" } as const, change: { email: "kari@example.com" } },
    { edit: { _tag: "Contract", contract: "fixed" } as const, change: { defaultContract: "fixed" } },
    { edit: { _tag: "Terms", days: 30 } as const, change: { paymentTerms: 30 } },
    { edit: { _tag: "Alerts", on: false } as const, change: { alertsOn: false } },
    { edit: { _tag: "WeeklyReport", on: true } as const, change: { weeklyReport: true } },
  ])("applies $edit._tag to its own field alone", ({ edit, change }) => {
    expect(editDraft(draft, edit)).toEqual({ ...draft, ...change });
  });
});

// Unit under test: parseSettings over the whole draft: what a save commits, and which fields the form marks. Oracle:
// the settings the draft states, field by field, and the form's order of its fields (name, email, threshold), which
// decides the field a failed Save focuses.
describe("parseSettings", () => {
  it("parses the opening draft to the opening settings", () => {
    expect(parseSettings(draft)).toEqual({ _tag: "ok", value: INITIAL_SETTINGS });
  });

  // The threshold left as no number: the switch turns the alerts off, so it is not read.
  it("trims the name and email, and turns the alerts off with their switch", () => {
    expect(
      parseSettings({
        ...draft,
        name: "  Kari Nordmann ",
        email: " kari@example.com",
        alertsOn: false,
        threshold: "abc",
      })
    ).toEqual({
      _tag: "ok",
      value: {
        ...INITIAL_SETTINGS,
        name: "Kari Nordmann",
        email: "kari@example.com",
        alerts: { _tag: "Off" },
      },
    });
  });

  it("names every wrong field, in the form's order", () => {
    expect(settingsErrors({ ...draft, threshold: "0", email: "kari", name: " " })).toEqual([
      "name",
      "email",
      "threshold",
    ]);
  });
});
