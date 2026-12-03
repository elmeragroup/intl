import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

import { parsePo } from "../src/po";
import type { ProblemCode } from "../src/problem";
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

  // Oracle: by hand, each page's PO examples in order and whether the catalog reader reads each, as the README's
  // dialect says (no translator comments, `#|` or `msgid_plural`): a page shows a PO example only where its problem is
  // about a catalog, a reader can copy every example, and the one that shows an unreadable catalog is unreadable.
  const P = "Parsed";
  const EXAMPLES = {
    AgentsBlockInvalid: [],
    ArgumentKindConflict: [P],
    ArgumentKindMismatch: [P, P],
    ArmProbeMismatch: [],
    CatalogChanged: [],
    CatalogClimbsMissing: [],
    CatalogCodecMismatch: [],
    CatalogDuplicateEntry: [P],
    CatalogInvalid: [],
    CatalogMissing: [],
    CatalogOutOfSync: [P],
    CatalogShared: [],
    CatalogUnreadable: ["PoParseError", P],
    ConfigInvalid: [],
    EmptyMessage: [],
    EntryAlreadyTranslated: [],
    EntryChanged: [],
    EntryUnknown: [],
    ExactCaseDropped: [P, P],
    ExtractFailed: [],
    FormatsInvalid: [],
    IgnoreSameUnused: [P, P],
    IncludeUnmatched: [],
    KeyCollision: [],
    LocaleNotTranslatable: [],
    OutsideTurbopackRoots: [],
    PatchInvalid: [],
    PlaceholderMismatch: [P, P],
    PluralCategoryUnreachable: [P, P],
    PluralCountDropped: [P, P],
    SerializerMismatch: [P],
    SourceInvalid: [],
    SourceUnformattable: [],
    SyncFailed: [],
    TagMismatch: [P, P],
    TranslationIdenticalToSource: [P, P, P],
    TranslationInvalid: [P, P],
    TranslationMissing: [P, P],
    TranslationUnformattable: [P, P],
    WatchFailed: [],
  } as const satisfies Record<ProblemCode, ReadonlyArray<string>>;

  test.for(PROBLEM_CODES)("%s's PO examples are the catalogs its page means to show", (code) => {
    expect(poExamples(page(code)).map((example) => parsePo(example)._tag)).toEqual(EXAMPLES[code]);
  });
});
