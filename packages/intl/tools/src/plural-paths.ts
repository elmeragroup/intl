// What a translation's plurals render for each count, compared with its source's: `PluralCountDropped` (an arm that
// renders the same text for several counts without showing the count, where the source tells them apart) and
// `ExactCaseDropped` (a source's `=N` arm the translation does not keep). A leaf the judge calls; `compileCatalog` does
// not, so the build loaders keep compiling such a translation as the text it is.
//
// Both rules evaluate the two messages concretely, as the runtime dispatches (icu.ts `selectPluralBranch`): a plural
// takes `=value`, else the arm of its locale's category for `value - offset` when it has one, else `other`; a select
// takes its key, else `other`. Per argument, the values that reach the same arm at every selector on it, in the source
// (English rules) and the translation (the locale's), form one dispatch class; a path picks one class per argument, so
// the number of paths is bounded by the arms, not by the sample.
import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";

import type { MessageFormatElement } from "./icu-parse";
import type { PluralType } from "./plural-categories";
import { pluralCategories } from "./plural-categories";

type Element = MessageFormatElement;
type Selector = Extract<Element, { type: 5 | 6 }>;
type Plural = Extract<Element, { type: 6 }>;

/** Above this many paths in one entry, both rules stand down: nesting multiplies them. */
export const MAX_PATHS = 256;

// The counts the sample tries for a plural argument: none are negative or fractional, which are no counts. A witness,
// not a proof: an arm's text may still read wrong for a count outside it.
const BASE_SAMPLE: ReadonlyArray<number> = [
  .../* @__PURE__ */ Array.from({ length: 1001 }, (_, i) => i),
  1_000_000,
  2_000_000,
];

// A value a path gives an argument: a count for a plural argument; a select key, or a value matching none, for a select
// argument (one argument never takes both: the judge stands down first).
type Value =
  | { readonly _tag: "Count"; readonly count: number }
  | { readonly _tag: "Key"; readonly key: string }
  | { readonly _tag: "NoMatch" };

const NO_MATCH: Value = { _tag: "NoMatch" };

/**
 * An arm of a translation's plural that renders one leaf for two or more sampled counts the source tells apart, without
 * showing the count.
 */
export type DroppedCount = {
  /** The selector's argument. */
  readonly argument: string;
  readonly type: PluralType;
  /** The arm's key. */
  readonly key: string;
  /** The two smallest sampled counts the arm renders through one leaf without showing the count. */
  readonly witnesses: readonly [number, number];
};

/** A source's `=N` arm that renders on a path where the translation renders no `=N` arm of a selector of its kind. */
export type DroppedExactCase = {
  readonly argument: string;
  readonly type: PluralType;
  /** The exact key, `=N`. */
  readonly key: string;
  /** Every selected argument's value on the first such path, as `name = value`. */
  readonly path: ReadonlyArray<string>;
};

/**
 * What the two rules found in one translation, or why they stood down for it: a locale Node has no plural rules for
 * (see `pluralCategories`), more than `MAX_PATHS` paths, or an argument one message selects on as text and the other as
 * a number (an `ArgumentKindMismatch` or `ArgumentKindConflict`, reported as such).
 */
export type PluralPaths =
  | {
      readonly _tag: "Judged";
      readonly droppedCounts: ReadonlyArray<DroppedCount>;
      readonly droppedExactCases: ReadonlyArray<DroppedExactCase>;
    }
  | { readonly _tag: "StoodDown"; readonly reason: "locale" | "paths" | "kinds" };

// One side of the comparison: a message and the locale whose rules its plurals select by.
// `index` numbers its selectors in the order they are written.
type Side = {
  readonly ast: ReadonlyArray<Element>;
  readonly locale: string;
  readonly index: ReadonlyMap<Selector, number>;
};

// A dispatch class: the value the paths render it with, and the sampled counts it holds (none for a select argument, or
// an exact key outside the sample).
type DispatchClass = { readonly value: Value; readonly sample: Array<number> };

// What one message renders on one path: the arms it enters, the leaf they make (every arm entered, in order), and the
// arguments whose value it displays, as `{A}`, `{A, number}` or a `#` bound to a plural on `A`.
type Rendered = {
  readonly entered: ReadonlyArray<{ readonly selector: Selector; readonly key: string }>;
  readonly leaf: string;
  readonly shown: ReadonlySet<string>;
};

type Path = ReadonlyMap<string, DispatchClass>;

/**
 * Judge a translation's plurals against its source's, path by path: `PluralCountDropped` and `ExactCaseDropped`.
 *
 * @param source - The source message, parsed; its plurals select by English rules.
 * @param translation - The translation, parsed for `locale`.
 * @param locale - The locale the translation renders in.
 * @returns The arms that drop the count and the exact cases dropped, or why the rules stood down.
 */
export function judgePluralPaths(
  source: ReadonlyArray<Element>,
  translation: ReadonlyArray<Element>,
  locale: string
): PluralPaths {
  // Both rules dispatch the translation by its locale's rules: another language's would judge a text it does not render.
  if (pluralCategories(locale, "cardinal") === undefined) {
    return { _tag: "StoodDown", reason: "locale" };
  }

  const selectors = {
    source: selectorsOf(source),
    translation: selectorsOf(translation),
  };
  const sides = {
    source: { ast: source, locale: SOURCE_LOCALE, index: new Map(selectors.source.map((s, i) => [s, i])) },
    translation: { ast: translation, locale, index: new Map(selectors.translation.map((s, i) => [s, i])) },
  } as const satisfies Record<string, Side>;
  const all = [
    ...selectors.source.map((s) => ({ s, side: sides.source })),
    ...selectors.translation.map((s) => ({ s, side: sides.translation })),
  ];

  // Only plurals can drop a count or an exact case.
  if (!all.some(({ s }) => s.type === 6)) {
    return { _tag: "Judged", droppedCounts: [], droppedExactCases: [] };
  }

  const byArgument = Map.groupBy(all, ({ s }) => s.value);
  const classes = new Map<string, ReadonlyArray<DispatchClass>>();
  for (const [argument, on] of byArgument) {
    const types = new Set(on.map(({ s }) => s.type));

    if (types.size > 1) {
      return { _tag: "StoodDown", reason: "kinds" };
    }

    classes.set(argument, dispatchClasses(on));
  }

  const count = [...classes.values()].reduce((product, of) => product * of.length, 1);

  if (count > MAX_PATHS) {
    return { _tag: "StoodDown", reason: "paths" };
  }

  const paths = enumeratePaths([...classes]);
  const rendered = paths.map((path) => ({
    path,
    source: render(sides.source, path),
    translation: render(sides.translation, path),
  }));

  return {
    _tag: "Judged",
    droppedCounts: droppedCounts(rendered, selectors.translation),
    droppedExactCases: droppedExactCases(rendered, selectors.source),
  };
}

// Every selector of a message, at any depth, in the order it is written.
function selectorsOf(ast: ReadonlyArray<Element>): Array<Selector> {
  return ast.flatMap((element): Array<Selector> => {
    if (element.type === 8) {
      return selectorsOf(element.children);
    }

    if (element.type === 5 || element.type === 6) {
      return [element, ...Object.values(element.options).flatMap((option) => selectorsOf(option.value))];
    }

    return [];
  });
}

// One argument's dispatch classes, over its candidates: for a plural argument the sample, each value of it shifted by
// every offset on the argument that stays a count (a negative offset shifts some below zero), and every `=N` key, a
// negative one included; for a select argument every key but `other`, and one value matching
// none (which `other` renders).
function dispatchClasses(
  on: ReadonlyArray<{ readonly s: Selector; readonly side: Side }>
): Array<DispatchClass> {
  const sample = new Set<number>();
  const candidates = new Map<string, Value>();

  // The judge stands down before this when one argument has selectors of both kinds.
  if (on.every(({ s }) => s.type === 5)) {
    on.forEach(({ s }) =>
      Object.keys(s.options)
        .filter((key) => key !== "other")
        .forEach((key) => candidates.set(`k${key}`, { _tag: "Key", key }))
    );
    candidates.set("none", NO_MATCH);
  } else {
    for (const offset of new Set([0, ...on.map(({ s }) => (s.type === 6 ? s.offset : 0))])) {
      BASE_SAMPLE.forEach((value) => {
        if (value + offset >= 0) {
          sample.add(value + offset);
        }
      });
    }
    sample.forEach((count) => candidates.set(`c${count}`, { _tag: "Count", count }));
    on.forEach(({ s }) =>
      Object.keys(s.options)
        .filter((key) => key.startsWith("="))
        .forEach((key) => {
          const count = Number(key.slice(1));
          candidates.set(`c${count}`, { _tag: "Count", count });
        })
    );
  }

  const classes = new Map<string, DispatchClass>();
  for (const value of candidates.values()) {
    const signature = on.map(({ s, side }) => armOf(s, value, side.locale)).join("\u0000");
    const found = classes.get(signature) ?? { value, sample: [] };
    classes.set(signature, found);

    if (value._tag === "Count" && sample.has(value.count)) {
      found.sample.push(value.count);
    }
  }

  return [...classes.values()];
}

// Every combination of one class per argument.
function enumeratePaths(
  classes: ReadonlyArray<readonly [string, ReadonlyArray<DispatchClass>]>
): Array<Path> {
  return classes.reduce<Array<Path>>(
    (paths, [argument, of]) => paths.flatMap((path) => of.map((one) => new Map([...path, [argument, one]]))),
    [new Map()]
  );
}

// The arm the runtime takes at `selector` for `value`.
function armOf(selector: Selector, value: Value, locale: string): string {
  if (selector.type === 5) {
    return value._tag === "Key" && Object.hasOwn(selector.options, value.key) ? value.key : "other";
  }

  if (value._tag !== "Count") {
    return "other";
  }

  if (Object.hasOwn(selector.options, `=${value.count}`)) {
    return `=${value.count}`;
  }

  const category = categoryOf(locale, selector.pluralType ?? "cardinal", value.count - selector.offset);

  return Object.hasOwn(selector.options, category) ? category : "other";
}

// The rules ask for the same few thousand counts in every entry of a catalog.
const CATEGORY = new Map<string, string>();
const RULES = new Map<string, Intl.PluralRules>();

function categoryOf(locale: string, type: PluralType, value: number): string {
  const id = `${locale}\u0000${type}\u0000${value}`;
  const known = CATEGORY.get(id);

  if (known !== undefined) {
    return known;
  }

  const rulesId = `${locale}\u0000${type}`;
  const rules = RULES.get(rulesId) ?? new Intl.PluralRules(locale, { type });
  RULES.set(rulesId, rules);
  const category = rules.select(value);
  CATEGORY.set(id, category);

  return category;
}

// Render one side on one path. `#` binds to the innermost enclosing plural, as the parser binds it: a select resets it
// (the parser reads a `#` under a select as literal text, and the runtime renders it so, icu.ts `OP_SELECT`). A bound
// `#` displays its plural's argument, less the offset: the count all the same, whichever plural on it binds it.
function render(side: Side, path: Path): Rendered {
  const entered: Array<{ readonly selector: Selector; readonly key: string }> = [];
  const shown = new Set<string>();
  const walk = (elements: ReadonlyArray<Element>, plural: Plural | undefined): void => {
    for (const element of elements) {
      switch (element.type) {
        case 1:
        case 2:
          shown.add(element.value);
          break;
        case 5:
        case 6: {
          const one = path.get(element.value);
          // Every selector's argument has its classes on the path, so the fallback is never taken.
          const key = armOf(element, one?.value ?? NO_MATCH, side.locale);
          entered.push({ selector: element, key });
          walk(element.options[key]?.value ?? [], element.type === 6 ? element : undefined);
          break;
        }
        case 7:
          if (plural !== undefined) {
            shown.add(plural.value);
          }
          break;
        case 8:
          walk(element.children, plural);
          break;
        default:
          break;
      }
    }
  };
  walk(side.ast, undefined);
  // Selectors are distinct objects of one AST: their position in it names them.
  const leaf = entered.map(({ selector, key }) => `${side.index.get(selector) ?? -1}:${key}`).join("\u0000");

  return { entered, leaf, shown };
}

type RenderedPath = { readonly path: Path; readonly source: Rendered; readonly translation: Rendered };

// Per argument, the sampled counts each source leaf renders. A leaf only one count renders tells that count apart from
// every other, as a `#` would: `one {One goal}` is 1 alone, `=0 {No goals}` 0 alone.
function sourceLeaves(rendered: ReadonlyArray<RenderedPath>): Map<string, Map<string, Set<number>>> {
  const leaves = new Map<string, Map<string, Set<number>>>();
  for (const { path, source } of rendered) {
    for (const [argument, { sample }] of path) {
      const of = leaves.get(argument) ?? new Map<string, Set<number>>();
      leaves.set(argument, of);
      const values = of.get(source.leaf) ?? new Set<number>();
      of.set(source.leaf, values);
      sample.forEach((value) => values.add(value));
    }
  }

  return leaves;
}

// `PluralCountDropped`, per assignment: a translation arm's witnesses are the sampled counts (with the rest of the path)
// on which the translation renders it without showing the count while the source, on the same assignment, shows it or
// renders a leaf no other count renders. The arm fails when two witnesses render through one translation leaf: the same
// text for counts the source tells apart.
function droppedCounts(
  rendered: ReadonlyArray<RenderedPath>,
  translationSelectors: ReadonlyArray<Selector>
): Array<DroppedCount> {
  const leaves = sourceLeaves(rendered);
  const witnesses = new Map<Selector, Map<string, Map<string, Set<number>>>>();
  for (const { path, source, translation } of rendered) {
    for (const { selector, key } of translation.entered) {
      const argument = selector.value;
      const sample = path.get(argument)?.sample ?? [];

      if (
        selector.type !== 6 ||
        sample.length === 0 ||
        translation.shown.has(argument) ||
        !(source.shown.has(argument) || (leaves.get(argument)?.get(source.leaf)?.size ?? 0) < 2)
      ) {
        continue;
      }

      const arms = witnesses.get(selector) ?? new Map<string, Map<string, Set<number>>>();
      witnesses.set(selector, arms);
      const byLeaf = arms.get(key) ?? new Map<string, Set<number>>();
      arms.set(key, byLeaf);
      const values = byLeaf.get(translation.leaf) ?? new Set<number>();
      byLeaf.set(translation.leaf, values);
      sample.forEach((value) => values.add(value));
    }
  }

  // One arm repeated in several branches (a plural under each arm of a select) is reported once, at its first.
  const reported = new Set<string>();

  return translationSelectors.flatMap((selector) => {
    if (selector.type !== 6) {
      return [];
    }

    const arms = witnesses.get(selector) ?? new Map<string, Map<string, Set<number>>>();

    return Object.keys(selector.options).flatMap((key): Array<DroppedCount> => {
      const pair = smallestPair(arms.get(key)?.values() ?? []);
      const type = selector.pluralType ?? "cardinal";
      const id = `${selector.value}\u0000${type}\u0000${key}`;

      if (pair === undefined || reported.has(id)) {
        return [];
      }

      reported.add(id);

      return [{ argument: selector.value, type, key, witnesses: pair }];
    });
  });
}

// The smallest two values one set holds, over every set holding two or more: first by the first, then the second.
function smallestPair(sets: Iterable<ReadonlySet<number>>): readonly [number, number] | undefined {
  let best: readonly [number, number] | undefined;
  for (const values of sets) {
    const [first, second] = [...values].toSorted((a, b) => a - b);

    if (
      first !== undefined &&
      second !== undefined &&
      (best === undefined || first < best[0] || (first === best[0] && second < best[1]))
    ) {
      best = [first, second];
    }
  }

  return best;
}

// `ExactCaseDropped`: for each source `=N` arm on `(A, type)`, each path on which the source renders through it with
// `A = N` renders the translation through an `=N` arm of a selector on `(A, type)`. Reported once per `(A, type, =N)`.
function droppedExactCases(
  rendered: ReadonlyArray<RenderedPath>,
  sourceSelectors: ReadonlyArray<Selector>
): Array<DroppedExactCase> {
  const reported = new Set<string>();
  const dropped: Array<DroppedExactCase> = [];

  for (const selector of sourceSelectors) {
    if (selector.type !== 6) {
      continue;
    }

    const type = selector.pluralType ?? "cardinal";
    for (const key of Object.keys(selector.options).filter((option) => option.startsWith("="))) {
      const id = `${selector.value}\u0000${type}\u0000${key}`;

      if (reported.has(id)) {
        continue;
      }

      const missed = rendered.find(
        ({ path, source, translation }) =>
          isCount(path.get(selector.value)?.value, Number(key.slice(1))) &&
          source.entered.some((arm) => arm.selector === selector && arm.key === key) &&
          !translation.entered.some(
            (arm) =>
              arm.selector.type === 6 &&
              arm.selector.value === selector.value &&
              (arm.selector.pluralType ?? "cardinal") === type &&
              arm.key === key
          )
      );

      if (missed !== undefined) {
        reported.add(id);
        dropped.push({ argument: selector.value, type, key, path: describePath(missed.path) });
      }
    }
  }

  return dropped;
}

function describePath(path: Path): Array<string> {
  return [...path]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([argument, { value }]) => describeValue(argument, value));
}

function describeValue(argument: string, value: Value): string {
  switch (value._tag) {
    case "Count":
      return `${argument} = ${value.count}`;
    case "Key":
      return `${argument} = ${JSON.stringify(value.key)}`;
    case "NoMatch":
      return `${argument} matching no key`;
  }
}

function isCount(value: Value | undefined, count: number): boolean {
  return value?._tag === "Count" && value.count === count;
}
