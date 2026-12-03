import { spawnSync } from "node:child_process";
import { env, execPath } from "node:process";
import { describe, expect, test } from "vitest";

import { resolveFormats } from "@elmeragroup/intl/internal/icu";

import { judgeTranslation, sourceSlots } from "../src/catalog-check";
import { parseIcu } from "../src/icu-parse";
import type { PluralType } from "../src/plural-categories";
import { pluralCategories, unselectedArms } from "../src/plural-categories";

// Oracle: CLDR's plural rules chart (unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html), written
// out by hand: the categories each locale selects, cardinal and ordinal. `PluralCategoryUnreachable` fails an arm keyed
// by any other category, so a CLDR change in Node's ICU fails here, as a table, before it moves the rule.
const TABLE: ReadonlyArray<readonly [string, PluralType, ReadonlyArray<string>]> = [
  ["en", "cardinal", ["one", "other"]],
  ["en", "ordinal", ["few", "one", "other", "two"]],
  ["nb", "cardinal", ["one", "other"]],
  ["nb", "ordinal", ["other"]],
  ["sv", "cardinal", ["one", "other"]],
  ["sv", "ordinal", ["one", "other"]],
  ["fi", "cardinal", ["one", "other"]],
  ["fi", "ordinal", ["other"]],
  ["pt", "cardinal", ["many", "one", "other"]],
  ["pt", "ordinal", ["other"]],
  ["fr", "cardinal", ["many", "one", "other"]],
  ["fr", "ordinal", ["one", "other"]],
  ["pl", "cardinal", ["few", "many", "one", "other"]],
  ["pl", "ordinal", ["other"]],
  ["ar", "cardinal", ["few", "many", "one", "other", "two", "zero"]],
  ["ar", "ordinal", ["other"]],
];

const sorted = (categories: ReadonlyArray<string> | undefined) => categories?.toSorted();

describe("plural categories", () => {
  // The table against the running Node first: when this fails, CLDR moved, not the rule.
  test.for(TABLE)("Node's %s %s rules select the table's categories", ([locale, type, categories]) => {
    expect(new Intl.PluralRules(locale, { type }).resolvedOptions().pluralCategories.toSorted()).toEqual(
      categories
    );
  });

  // The guard applies to every locale in the table: none stands down.
  test.for(TABLE)("the rule reads %s %s as the table does", ([locale, type, categories]) => {
    expect(sorted(pluralCategories(locale, type))).toEqual(categories);
  });

  // `iw` is a deprecated tag for Hebrew: it canonicalizes to `he`, and Node resolves its rules as `he`'s (CLDR: one, two,
  // other). `oc` has no rules in Node, which resolves it to the host's default language: the rule stands down.
  test("applies to a locale whose canonical language Node resolves, and stands down for one it does not", () => {
    expect([sorted(pluralCategories("iw", "cardinal")), pluralCategories("oc", "cardinal")]).toEqual([
      ["one", "other", "two"],
      undefined,
    ]);
  });

  // The host's default locale is the process's: a child Node under `LC_ALL=oc_FR.UTF-8` reads the rule's source. There
  // `new Intl.PluralRules("oc")` resolves to `oc-FR`, the language asked for, yet Node has no `oc` rules (the child
  // prints the resolved locale first, so a host that ignores `LC_ALL` fails here rather than passing unseen). Oracle:
  // what Node answers, written down by hand; `iw` still applies as Hebrew (CLDR: one, two, other).
  test("stands down for oc under a host whose default locale is oc_FR", () => {
    const script = [
      `const { pluralCategories } = await import(${JSON.stringify(import.meta.resolve("../src/plural-categories.ts"))});`,
      `console.log(JSON.stringify([`,
      `  new Intl.PluralRules("oc").resolvedOptions().locale,`,
      `  pluralCategories("oc", "cardinal") ?? null,`,
      `  pluralCategories("iw", "cardinal")?.toSorted(),`,
      `]));`,
    ].join("\n");
    const child = spawnSync(execPath, ["--input-type=module", "--eval", script], {
      encoding: "utf8",
      env: { ...env, LANG: "oc_FR.UTF-8", LC_ALL: "oc_FR.UTF-8" },
      timeout: 30_000,
    });

    expect([child.stderr, JSON.parse(child.stdout)]).toEqual(["", ["oc-FR", null, ["one", "other", "two"]]]);
  });
});

// Unit under test: `unselectedArms`. Oracle: the table above, read by hand for each message.
describe("unselected arms", () => {
  const arms = (message: string, locale: string) => {
    const parsed = parseIcu(message, locale);

    if (parsed._tag === "IcuSyntaxError") {
      throw new Error(parsed.reason);
    }

    const found = unselectedArms(parsed.ast, locale);

    return found._tag === "StoodDown"
      ? "stood down"
      : found.arms.map(({ argument, type, key }) => `${argument}:${type}:${key}`);
  };

  // Every depth is visited (inside a select branch, a tag, another plural's arm), each node with its own type, and one
  // arm written in two branches is reported once.
  test("finds every arm of a category its locale never selects, once, at any depth", () => {
    const message =
      "{g, select, a {<b>{n, plural, one {#} few {#} other {#}}</b>} other {{n, plural, one {#} few {#} other {{m, selectordinal, one {#.} two {#.} other {#.}}}}}}";

    expect(arms(message, "nb")).toEqual(["n:cardinal:few", "m:ordinal:one", "m:ordinal:two"]);
  });

  // `=N` and `other` always apply; every category the locale selects applies.
  test("passes exact keys, other, and the locale's own categories", () => {
    expect(
      arms("{n, plural, =0 {#} =2 {#} zero {#} one {#} two {#} few {#} many {#} other {#}}", "ar")
    ).toEqual([]);
  });

  test("stands down for a locale Node has no plural rules for", () => {
    expect(arms("{n, plural, few {#} other {#}}", "oc")).toBe("stood down");
  });
});

// Unit under test: `judgeTranslation`'s two outputs for one Finnish entry. Oracle: CLDR (fi cardinals are one and other,
// so `few` is never selected) and the ICU parser's required inner `other` under an outer `one` on the same argument,
// which no value reaches (compile.test.ts lists it as shadowed): the dead category is a problem, and only the shadowed
// arm stays information.
describe("judging a translation", () => {
  test("reports an arm of a category the locale never selects as a problem, not as an unreachable arm", () => {
    const source = "{n, plural, one {{n, plural, one {#} other {#}}} other {# items}}";
    const translation =
      "{n, plural, one {{n, plural, one {#} other {#}}} few {# kohdetta} other {# kohdetta}}";
    const judged = judgeTranslation(
      { source, context: undefined, translation, references: [], comments: [], flags: [] },
      source,
      sourceSlots(source),
      { file: "messages/fi.po", locale: "fi", formats: resolveFormats(undefined) }
    );

    expect([
      judged.problems.map(({ code, message }) => [code, message]),
      judged.unreachable.map(({ arm, reason }) => `${arm} ${reason}`),
    ]).toEqual([
      [
        [
          "PluralCategoryUnreachable",
          "{n, plural} arm `few` is a category fi never selects (its cardinal categories: one, other)",
        ],
      ],
      ["n:one>n:other shadowed"],
    ]);
  });
});
