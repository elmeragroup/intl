import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

import { parsePo } from "../src/po";
import { PROBLEM_CODES } from "../src/problem";

// The pages the package ships, beside `dist` (package.json `files`), which `elmera-intl explain <code>` prints.
const PAGES = fileURLToPath(new URL("../../docs/problems/", import.meta.url));

const page = (code: string) => readFileSync(`${PAGES}${code}.md`, "utf8");

// Every fenced `po` example on a page, in order.
const poExamples = (text: string) => [...text.matchAll(/```po\n(.*?)```/gsu)].map((match) => match[1] ?? "");

// Cross-check between two representations that must agree: the registry of problem codes (`PROBLEM_CODES`, which
// `Problem.code` is typed by) and the shipped pages (`docs/problems/<code>.md`). A code without a page would make
// `explain` crash on a code the CLI reports; a page without a code is one nobody can reach.
describe("problem pages", () => {
  test("each problem code has exactly one page, and each page is a code's", () => {
    const pages = readdirSync(PAGES).toSorted();

    expect(pages).toEqual(PROBLEM_CODES.map((code) => `${code}.md`).toSorted());
  });

  // Oracle: the page template, by hand: the code as the title, then what it means, why it fails, and the fix.
  test.for(PROBLEM_CODES)("%s's page is titled by its code and names the fix", (code) => {
    const text = page(code);

    expect(text.split("\n")[0]).toBe(`# ${code}`);
    expect(text.match(/^## .*$/gmu)?.slice(0, 3)).toEqual(["## What it means", "## Why it fails", "## Fix"]);
  });

  // Oracle: the catalog dialect the README states (no translator comments, `#|` or `msgid_plural`). A page's PO example
  // is one `extract` reads, so a reader can copy it; the one example that shows an unreadable catalog is unreadable.
  test.for(PROBLEM_CODES)("%s's PO examples are catalogs the reader reads", (code) => {
    const results = poExamples(page(code)).map((example) => parsePo(example)._tag);

    expect(results).toEqual(
      code === "CatalogUnreadable" ? ["PoParseError", "Parsed"] : results.map(() => "Parsed")
    );
  });
});
