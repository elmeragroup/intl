import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";

import { readPoDocument, writePoDocument } from "../src/po-codec.ts";
import { PoDocument } from "../src/po-document.ts";

// The documents PO text writes on one line each and reads back as written. Outside them a value changes on the way:
// a `#:` path loses its spaces at the ends and splits at `:`, a comment or flag is trimmed and split at `,`, an empty
// msgctxt is not written, a header field is `Key: value` with the value trimmed, an empty header or a first message
// with an empty msgid and msgstr is the header, and a reference line of 0 is no line.
const OneLine = /^[^\n]*$/u;
const Path = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isPattern(OneLine),
  Schema.isPattern(/^[^:]*$/u)
);
const Comment = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isPattern(OneLine));
const Flag = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isPattern(/^[^,\n]*$/u));
const CanonicalDocument = Schema.Struct({
  header: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]*$/u)),
      Schema.String.check(Schema.isTrimmed())
    ).check(Schema.isMinProperties(1))
  ),
  messages: Schema.Array(
    Schema.Struct({
      context: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
      id: Schema.String.check(Schema.isNonEmpty()),
      translation: Schema.String,
      references: Schema.Array(
        Schema.Struct({
          path: Path,
          line: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1e6 }))),
        })
      ),
      extractedComments: Schema.Array(Comment),
      flags: Schema.Array(Flag),
    })
  ),
});

// Structural equality as the document schema defines it, independent of the codec.
const equivalent = Schema.toEquivalence(PoDocument);
const RUNS = 500;

// Unit under test: the PO codec, its reader of its writer's text. Oracle: the generated document itself: written and read back, it must come back
// unchanged, escapes, unicode and every comment kind included.
it("reads back every document it writes", async () => {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      Arbitrary.schema(CanonicalDocument),
      (document) => {
        const read = readPoDocument(writePoDocument(document));

        return read._tag === "Ok" && equivalent(read.document, document);
      },
      { runs: RUNS }
    )
  );

  expect([result._tag, Arbitrary.formatCheckFailure(result)]).toEqual(["Passed", undefined]);
  expect(result._tag === "Passed" ? result.runs : 0).toBe(RUNS);
});

// Unit under test: the PO codec's writer. Oracle: the count the test states: one `#:` line per reference, however many.
// A message used in more files than a call's argument limit (about 125,000 in V8) is still written.
it("writes a message with 200,000 references", () => {
  const references = Array.from({ length: 200_000 }, (_, index) => ({ path: `src/page-${index}.tsx` }));
  const text = writePoDocument({
    messages: [{ id: "Hi", translation: "Hei", references, extractedComments: [], flags: [] }],
  });

  expect(text.split("\n").filter((line) => line.startsWith("#: "))).toHaveLength(200_000);
});

// Unit under test: the PO codec's reader. Oracle: Number.parseInt, which the ported reader read a line with: a line past
// Number's range is Infinity, kept as the reference's line rather than failing the file.
it("reads a reference line past Number's range", () => {
  const read = readPoDocument(`#: src/a.tsx:${"9".repeat(400)}\nmsgid "Hi"\nmsgstr "Hei"\n`);

  expect(read._tag === "Ok" ? read.document.messages[0]?.references : read.reason).toEqual([
    { path: "src/a.tsx", line: Number.POSITIVE_INFINITY },
  ]);
});
