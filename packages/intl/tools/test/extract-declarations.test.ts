import { describe, expect, it } from "vitest";

import { PKG } from "./extract-expectations";
import { failure, keys } from "./extract-outcome";

// What a declaration may hold before the extractor merges it with the other declarations of its key: no tag in a
// text-only form, and no catalog key separator in any form.
const pre = `import { T, useT } from "${PKG}/react";\n`;
const preIntl = `import { createIntl } from "${PKG}/react";\n`;
const preMsg = `import { msg } from "${PKG}/core";\n`;
const cfg = `{ locale: "en", catalog: {}, timeZone: "UTC" }`;

// Unit under test: the extractor on the text-only forms, `t()`, `.t()` and `msg()` (README, extraction contract). Oracle:
// the runtime's text mode, which renders no tag (icu.ts throws `MissingValueError` for one), and intl-messageformat's
// parser, which decides what a tag is: `'<kbd>'` is quoted text, `5 < 7` and `<br/>` are text, `<b>` in a select arm is
// a tag. The failure is per declaration, so `<T>`, which renders tags, declaring the same message does not hide it.
describe("text-only messages", () => {
  const tagIn = (form: string, tag: string) =>
    `${form} renders text, so the tag <${tag}> in its message has no renderer and throws when it renders; write the markup in <T>, outside React give the tag a renderer with t.rich("…", { ${tag}: (chunks) => … }), or quote it as text ('<${tag}>')`;

  it.each([
    [
      "t()",
      pre + `function A() { const t = useT(); return t("Press <kbd>Esc</kbd>"); }`,
      tagIn("t()", "kbd"),
    ],
    [".t()", preIntl + `const i = createIntl(${cfg}); i.t("Read <x0>terms</x0>");`, tagIn(".t()", "x0")],
    ["msg()", preMsg + `export const d = msg("Close <b>it</b>", { context: "modal" });`, tagIn("msg()", "b")],
    [
      "a select arm of t()",
      pre +
        `function A() { const t = useT(); return t("{kind, select, modal {Close <b>it</b>} other {OK}}", { kind: "modal" }); }`,
      tagIn("t()", "b"),
    ],
    [
      "t() beside <T> declaring the same message",
      pre +
        `function A() { const t = useT(); return <p title={t("Read <x0>terms</x0>")}><T>Read <a href="/t">terms</a></T></p>; }`,
      tagIn("t()", "x0"),
    ],
  ] as const)("rejects a tag in %s", (_label, code, expected) => {
    expect(failure(code)).toBe(expected);
  });

  it("extracts quoted markup, a bare <, a self-closing tag's text and tags in <T>", () => {
    expect(
      keys(
        pre +
          `function A() { const t = useT(); return [t("Press '<kbd>'Esc'</kbd>'"), t("5 < 7"), t("x<br/>y"), <T>Read <a href="/t">terms</a></T>]; }`
      )
    ).toEqual(["Press '<kbd>'Esc'</kbd>'", "5 < 7", "x<br/>y", "Read <x0>terms</x0>"]);
  });

  it("extracts tags in t.rich, which has a renderer for each", () => {
    expect(
      keys(
        preIntl +
          `const intl = createIntl(${cfg}); const { t } = intl; const opts = { b: String };
t.rich("Press <b>Esc</b>", opts); intl.t.rich("{k, select, a {<b>A</b>} other {B}}", { k: "a", ...opts }); t?.rich("Plain", {}); intl["t"]["rich"]("Computed");`
      )
    ).toEqual(["Press <b>Esc</b>", "{k, select, a {<b>A</b>} other {B}}", "Plain", "Computed"]);
  });

  // A message that does not parse as ICU is the source rule's (`SourceInvalid`), not extraction's.
  it("extracts a message that does not parse as ICU", () => {
    expect(keys(pre + `function A() { const t = useT(); return t("a <b"); }`)).toEqual(["a <b"]);
  });
});

// Unit under test: the extractor on every form (README, extraction contract). Oracle: the catalog key's separator,
// U+0004 between a context and its source (`keyOf`), so a source or context holding it could spell another message's
// key: `msg("verb\u0004Open")` is `msg("Open", { context: "verb" })`'s.
describe("the catalog key's separator", () => {
  const inText = (form: string) =>
    `${form}'s message holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character`;
  const inContext = (form: string) =>
    `${form}'s context holds U+0004, which separates a context from its source in the catalog key, so it could name another message; remove the character`;

  it.each([
    ["msg() text", preMsg + String.raw`export const d = msg("verb\u0004Open");`, inText("msg()")],
    [
      "msg() context",
      preMsg + String.raw`export const d = msg("Open", { context: "a\u0004verb" });`,
      inContext("msg()"),
    ],
    [
      "t() text",
      pre + String.raw`function A() { const t = useT(); return t("verb\u0004Open"); }`,
      inText("t()"),
    ],
    [".t() text", preIntl + String.raw`const i = createIntl(${cfg}); i.t("verb\x04Open");`, inText(".t()")],
    ["<T> text", `${pre}const x = <T>verb\u0004Open</T>;`, inText("<T>")],
    ["<T> context", `${pre}const x = <T context="a\u0004verb">Open</T>;`, inContext("<T>")],
  ] as const)("rejects U+0004 in %s", (_label, code, expected) => {
    expect(failure(code)).toBe(expected);
  });
});
