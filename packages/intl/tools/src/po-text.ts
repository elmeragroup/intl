// The PO text format, as one Effect Schema codec: `PoText` decodes PO text to a `PoDocument` and encodes one back,
// delegating the parsing and formatting to the runtime-free `po-codec.ts`.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

import { readPoDocument, writePoDocument } from "./po-codec.ts";
import { PoDocument } from "./po-document.ts";

/**
 * PO text as a `PoDocument`: decoding reads the text, failing with the reason and line where reading stopped; encoding
 * writes the document. Every value is written on one line, so a decode of an encode returns the document.
 */
export const PoText = /* @__PURE__ */ Schema.String.pipe(
  /* @__PURE__ */ Schema.decodeTo(PoDocument, {
    decode: /* @__PURE__ */ SchemaGetter.transformEffect((text: string, options) => {
      const parsed = readPoDocument(text);

      return parsed._tag === "Ok"
        ? Effect.succeed(parsed.document)
        : Effect.fail(new SchemaIssue.InvalidValue({ message: parsed.reason }, text, options));
    }),
    encode: /* @__PURE__ */ SchemaGetter.transform(writePoDocument),
  })
);
