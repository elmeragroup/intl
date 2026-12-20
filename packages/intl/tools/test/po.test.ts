import { expect, it } from "vitest";

import type { PoEntry } from "../src/po";
import { formatPo, parsePo } from "../src/po";

// Unit under test: the PO writer and reader. Oracle: the entries written must read back unchanged, including the
// characters PO escapes and ICU syntax.
it("round-trips entries with escapes, context, comments, references and flags", () => {
  const entries: ReadonlyArray<PoEntry> = [
    {
      source: 'Say "hi"\\now\nand\ttab',
      context: "verb",
      translation: 'Si "hei"\\nå',
      references: ["src/a.tsx", "src/b.tsx"],
      comments: ["<x0> = <a href>"],
      flags: ["fuzzy"],
    },
    {
      source: "You have {n, plural, one {# order} other {# orders}}",
      context: undefined,
      translation: "",
      references: ["src/c.ts"],
      comments: [],
      flags: [],
    },
  ];
  const parsed = parsePo(formatPo("nb", entries));
  expect(parsed).toEqual({
    _tag: "Parsed",
    file: {
      meta: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Transfer-Encoding": "8bit",
        Language: "nb",
        "X-Elmera-Serializer": "1",
      },
      entries,
    },
  });
});

// Oracle: GNU msgcat 1.0, which reads a keyword followed by a space or a tab alike, so a `msgid_plural` it reads is one
// the reader refuses, either way.
it.for([
  ["a space", " "],
  ["a tab", "\t"],
])("names what it cannot read, after %s", ([_label, separator]) => {
  const parsed = parsePo(`msgid "a"\nmsgid_plural${separator}"as"\nmsgstr[0] ""\n`);
  expect(parsed._tag === "PoParseError" ? parsed.reason : "parsed").toContain("msgid_plural");
});

// Oracle: the catalog key, `keyOf`, which joins a context and its source with U+0004, so `msgid "verb\u0004Open"` would
// be the key of "Open" in context "verb", another entry's. A msgstr is no key's part, and may hold it.
it.for([
  [
    "msgid",
    'msgid "verb\u0004Open"\nmsgstr "Wrong"\n',
    'msgid "verb\\u0004Open" holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character',
  ],
  [
    "msgctxt",
    'msgctxt "a\u0004verb"\nmsgid "Open"\nmsgstr "Åpne"\n',
    'msgctxt "a\\u0004verb" holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character',
  ],
  // A first entry with an empty msgid and msgstr is the header only without a context, as GNU msgcat reads it.
  [
    "msgctxt of a first entry with an empty msgid",
    'msgctxt "a\u0004verb"\nmsgid ""\nmsgstr ""\n',
    'msgctxt "a\\u0004verb" holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character',
  ],
] as const)("refuses U+0004 in a %s", ([_label, text, reason]) => {
  expect(parsePo(text)).toEqual({ _tag: "PoParseError", reason });
});

it("reads U+0004 in a msgstr", () => {
  const parsed = parsePo('msgctxt "verb"\nmsgid "Open"\nmsgstr "A\u0004B"\n');
  expect(parsed._tag === "Parsed" ? parsed.file.entries.map((entry) => entry.translation) : parsed).toEqual([
    "A\u0004B",
  ]);
});
