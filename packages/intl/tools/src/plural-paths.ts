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

/** An arm of a translation's plural that renders one text for two or more sampled counts, none of them shown. */
export type DroppedCount = {
  /** The selector's argument. */
  readonly argument: string;
  readonly type: PluralType;
  /** The arm's key. */
  readonly key: string;
  /** The two smallest sampled counts the arm renders without showing the count. */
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
 * What the two rules found in one translation, or why they stood down for it: more than `MAX_PATHS` paths, or an
 * argument one message selects on as text and the other as a number (an `ArgumentKindMismatch` or
 * `ArgumentKindConflict`, reported as such).
 */
export type PluralPaths =
  | {
      readonly _tag: "Judged";
      /** Empty when Node has no plural rules for the locale (see `pluralCategories`). */
      readonly droppedCounts: ReadonlyArray<DroppedCount>;
      readonly droppedExactCases: ReadonlyArray<DroppedExactCase>;
    }
  | { readonly _tag: "StoodDown"; readonly reason: "paths" | "kinds" };

// One side of the comparison: a message and the locale whose rules its plurals select by.
type Side = { readonly ast: ReadonlyArray<Element>; readonly locale: string };

// A dispatch class: the value the paths render it with, and the sampled counts it holds (none for a select argument, or
// an exact key outside the sample).
type DispatchClass = { readonly value: Value; readonly sample: Array<number> };

// What one message renders on one path: the arms it enters, the arguments it prints, and the plurals whose `#` it prints.
type Rendered = {
  readonly entered: ReadonlyArray<{ readonly selector: Selector; readonly key: string }>;
  readonly printed: ReadonlySet<string>;
  readonly pounds: ReadonlySet<Selector>;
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
  const sides = {
    source: { ast: source, locale: SOURCE_LOCALE },
    translation: { ast: translation, locale },
  } as const satisfies Record<string, Side>;
  const selectors = {
    source: selectorsOf(source),
    translation: selectorsOf(translation),
  };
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
    droppedCounts:
      pluralCategories(locale, "cardinal") === undefined
        ? []
        : droppedCounts(rendered, selectors.source, selectors.translation),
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
// every offset on the argument, and every `=N` key; for a select argument every key but `other`, and one value matching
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
      BASE_SAMPLE.forEach((value) => sample.add(value + offset));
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
// (the parser reads a `#` under a select as literal text, and the runtime renders it so, icu.ts `OP_SELECT`).
function render(side: Side, path: Path): Rendered {
  const entered: Array<{ readonly selector: Selector; readonly key: string }> = [];
  const printed = new Set<string>();
  const pounds = new Set<Selector>();
  const walk = (elements: ReadonlyArray<Element>, plural: Plural | undefined): void => {
    for (const element of elements) {
      switch (element.type) {
        case 1:
        case 2:
          printed.add(element.value);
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
            pounds.add(plural);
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

  return { entered, printed, pounds };
}

type RenderedPath = { readonly path: Path; readonly source: Rendered; readonly translation: Rendered };

// Per plural arm of one side, the sampled counts it renders on paths where its output does not show the count: no `#`
// bound to its selector, and no `{A}` or `{A, number}` anywhere the message renders.
function uncounted(
  rendered: ReadonlyArray<RenderedPath>,
  side: "source" | "translation"
): Map<Selector, Map<string, Set<number>>> {
  const covered = new Map<Selector, Map<string, Set<number>>>();
  for (const { path, [side]: out } of rendered) {
    for (const { selector, key } of out.entered) {
      if (selector.type !== 6 || out.printed.has(selector.value) || out.pounds.has(selector)) {
        continue;
      }

      const arms = covered.get(selector) ?? new Map<string, Set<number>>();
      covered.set(selector, arms);
      const values = arms.get(key) ?? new Set<number>();
      arms.set(key, values);
      path.get(selector.value)?.sample.forEach((value) => values.add(value));
    }
  }

  return covered;
}

// `PluralCountDropped`: a translation arm rendering two or more sampled counts without showing the count, on an
// argument whose source shows the count in every non-exact arm that renders two or more.
function droppedCounts(
  rendered: ReadonlyArray<RenderedPath>,
  sourceSelectors: ReadonlyArray<Selector>,
  translationSelectors: ReadonlyArray<Selector>
): Array<DroppedCount> {
  const source = uncounted(rendered, "source");
  const exempt = new Set(
    sourceSelectors.flatMap((selector) =>
      [...(source.get(selector) ?? [])].some(([key, values]) => !key.startsWith("=") && values.size >= 2)
        ? [selector.value]
        : []
    )
  );
  const translation = uncounted(rendered, "translation");
  // One arm repeated in several branches (a plural under each arm of a select) is reported once, at its first.
  const reported = new Set<string>();

  return translationSelectors.flatMap((selector) => {
    if (selector.type !== 6 || exempt.has(selector.value)) {
      return [];
    }

    const arms = translation.get(selector) ?? new Map<string, Set<number>>();

    return Object.keys(selector.options).flatMap((key): Array<DroppedCount> => {
      const [first, second] = [...(arms.get(key) ?? [])].toSorted((a, b) => a - b);

      const type = selector.pluralType ?? "cardinal";
      const id = `${selector.value}\u0000${type}\u0000${key}`;

      if (first === undefined || second === undefined || reported.has(id)) {
        return [];
      }

      reported.add(id);

      return [{ argument: selector.value, type, key, witnesses: [first, second] }];
    });
  });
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
