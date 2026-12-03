import { describe, expect, it } from "vitest";

import { extractMessages } from "../src/extract";
import { createSourceMapper, positionsIn } from "../src/source-position";

// Unit under test: createSourceMapper. Oracle: the source map v3 spec, decoded by hand ("AAAA" maps generated 1:0 to
// source 1:0; "K" is a 1-field segment at generated column 5 that maps to no source).
describe("createSourceMapper", () => {
  it("maps a position after a generated-only segment to no source position", () => {
    expect(createSourceMapper("AAAA,K")({ line: 1, column: 6 })).toBeUndefined();
  });
});

// Unit under test: positionsIn. Oracle: positions counted by hand in the text "ab\ncd\n\nef".
describe("positionsIn", () => {
  it("maps offsets at, inside and after each line start", () => {
    const at = positionsIn("ab\ncd\n\nef");

    expect([0, 1, 2, 3, 5, 6, 7, 8].map((offset) => at(offset))).toStrictEqual([
      { line: 1, column: 0 },
      { line: 1, column: 1 },
      { line: 1, column: 2 },
      { line: 2, column: 0 },
      { line: 2, column: 2 },
      { line: 3, column: 0 },
      { line: 4, column: 0 },
      { line: 4, column: 1 },
    ]);
  });
});

// Unit under test: extractMessages' sites. Oracle: the file's layout, by construction: three header lines, then one
// call per line, `  t("Message <n>");` (the call at column 2), so message n's call is at line 3 + n.
describe("extractMessages with sites", () => {
  it("places every call in a file of many declarations, the last ones included", () => {
    const count = 400;
    const calls = Array.from({ length: count }, (_, index) => `  t("Message ${index + 1}");`);
    const code = `import { useT } from "@elmeragroup/intl/react";
export function Page() {
  const t = useT();
${calls.join("\n")}
}
`;
    const extracted = extractMessages("page.tsx", code, { sites: true });

    expect(extracted._tag).toBe("Extracted");
    const sites =
      extracted._tag === "Extracted" ? extracted.messages.map(({ source, site }) => [source, site]) : [];
    expect(sites).toHaveLength(count);
    expect(sites.slice(-2)).toStrictEqual([
      [`Message ${count - 1}`, { line: 3 + count - 1, column: 2 }],
      [`Message ${count}`, { line: 3 + count, column: 2 }],
    ]);
  });

  it("gives no message a site when none are asked for", () => {
    const extracted = extractMessages(
      "page.tsx",
      `import { useT } from "@elmeragroup/intl/react";\nexport function F() {\n  const t = useT();\n  return t("Hi");\n}\n`
    );

    expect(
      extracted._tag === "Extracted" ? extracted.messages.map((message) => "site" in message) : []
    ).toStrictEqual([false]);
  });
});
