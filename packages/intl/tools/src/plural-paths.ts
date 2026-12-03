// What a translation's plurals render for each count, compared with its source's: `PluralCountDropped` (one text for
// several counts the source tells apart, by its text) and
// `ExactCaseDropped` (a source's `=N` arm the translation does not keep). A leaf the judge calls; `compileCatalog` does
// not, so the build loaders keep compiling such a translation as the text it is.
//
// Both rules evaluate the two messages concretely, as the runtime dispatches (icu.ts `selectPluralBranch`): a plural
// takes `=value`, else the arm of its locale's category for `value - offset` when it has one, else `other`; a select
// takes its key, else `other`. Per argument, the values that reach the same arm at every selector on it, in the source
// (English rules) and the translation (the locale's), form one dispatch class; a path picks one class per argument, so
// the number of paths is bounded by the arms, not by the sample. A path renders each message to a text: its literal
// text as written, and a token for every argument it displays, so every count of one class renders the same text.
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
 * An arm of a translation's plural through which the translation renders one text for two or more sampled counts the
 * source tells apart, every other argument held at one value.
 */
export type DroppedCount = {
  /** The selector's argument. */
  readonly argument: string;
  readonly type: PluralType;
  /** The arm's key. */
  readonly key: string;
  /** The two smallest such counts of one text. */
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
type Side = { readonly ast: ReadonlyArray<Element>; readonly locale: string };

// A dispatch class: its position among its argument's classes, the value the paths render it with, how many sampled
// counts it holds (none for a select argument, an exact key outside the sample, or a value a negative offset shifted
// below zero, which reaches arms yet is no count) and the two smallest of them.
type DispatchClass = {
  readonly id: number;
  readonly value: Value;
  readonly counts: number;
  readonly smallest: ReadonlyArray<number>;
};

type Entered = ReadonlyArray<{ readonly selector: Selector; readonly key: string }>;

// What one message renders on one path: the arms it enters, its text, and the arguments whose value the text displays,
// as `{A}`, `{A, number}` or a `#` bound to a plural on `A`.
type Rendered = { readonly entered: Entered; readonly text: string; readonly shown: ReadonlySet<string> };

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
    source: { ast: source, locale: SOURCE_LOCALE },
    translation: { ast: translation, locale },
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
    droppedCounts: droppedCounts(rendered, [...classes.keys()], selectors.translation),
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
// none (which `other` renders). A negative value (a negative offset shifts some below zero, and `=-1` is one) is a
// candidate, since the runtime dispatches it, but no sampled count.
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
        const count = value + offset;
        candidates.set(`c${count}`, { _tag: "Count", count });

        if (count >= 0) {
          sample.add(count);
        }
      });
    }
    on.forEach(({ s }) =>
      Object.keys(s.options)
        .filter((key) => key.startsWith("="))
        .forEach((key) => {
          const count = Number(key.slice(1));
          candidates.set(`c${count}`, { _tag: "Count", count });
        })
    );
  }

  const classes = new Map<string, { value: Value; counts: number; smallest: Array<number> }>();
  for (const value of candidates.values()) {
    const signature = on.map(({ s, side }) => armOf(s, value, side.locale)).join("\u0000");
    const found = classes.get(signature) ?? { value, counts: 0, smallest: [] };
    classes.set(signature, found);

    if (value._tag === "Count" && sample.has(value.count)) {
      found.counts += 1;
      found.smallest = [...found.smallest, value.count].toSorted((a, b) => a - b).slice(0, 2);
    }
  }

  return [...classes.values()].map((one, id) => ({ id, ...one }));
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

// Render one side on one path to a text: literal text as written, and a token in place of each argument displayed and
// each tag's edges, so a text that displays an argument differs from every literal text. `#` binds to the innermost
// enclosing plural, as the parser binds it: a select resets it (the parser reads a `#` under a select as literal text,
// and the runtime renders it so, icu.ts `OP_SELECT`). A bound `#` displays its plural's argument, less the offset: the
// count all the same, whichever plural on it binds it.
function render(side: Side, path: Path): Rendered {
  const entered: Array<{ readonly selector: Selector; readonly key: string }> = [];
  const shown = new Set<string>();
  let text = "";
  const walk = (elements: ReadonlyArray<Element>, plural: Plural | undefined): void => {
    for (const element of elements) {
      switch (element.type) {
        case 0:
          text += element.value;
          break;
        case 1:
          shown.add(element.value);
          text += token(1, element.value, "");
          break;
        case 2:
          shown.add(element.value);
          text += token(2, element.value, JSON.stringify(element.style ?? null));
          break;
        case 3:
        case 4:
          text += token(element.type, element.value, JSON.stringify(element.style ?? null));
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
          if (plural === undefined) {
            text += "#";
          } else {
            shown.add(plural.value);
            text += token(7, plural.value, String(plural.offset));
          }
          break;
        case 8:
          text += token(8, element.value, "<");
          walk(element.children, plural);
          text += token(8, element.value, ">");
          break;
        default:
          break;
      }
    }
  };
  walk(side.ast, undefined);

  return { entered, text, shown };
}

// An argument displayed, or a tag's edge, in a rendered text: control characters no literal text of a message holds.
function token(type: number, name: string, form: string): string {
  return `\u0001${type}\u0002${name}\u0002${form}\u0001`;
}

type RenderedPath = { readonly path: Path; readonly source: Rendered; readonly translation: Rendered };

// A count the source tells apart, with the arms the translation renders it through.
type Witness = { readonly count: number; readonly entered: Entered };

// `PluralCountDropped`, per argument `A` and per value of every other argument (the path's other classes, held fixed):
// the source tells a sampled count apart when no other count renders its text. A text displaying `A` is unique per
// count; one without it, rendered for one count alone, is too (`one {One goal}`, `=0 {No goals}`). A text the
// translation renders without `A` for two or more counts the source tells apart fails, at the arm of a plural on `A`
// its two smallest such counts take.
function droppedCounts(
  rendered: ReadonlyArray<RenderedPath>,
  names: ReadonlyArray<string>,
  translationSelectors: ReadonlyArray<Selector>
): Array<DroppedCount> {
  // A class of negative values alone reaches arms, yet no count renders there to compare.
  const counted = rendered.filter(({ path }) =>
    [...path.values()].every(({ value, counts }) => value._tag !== "Count" || value.count >= 0 || counts > 0)
  );
  const found = new Map<Selector, Map<string, readonly [number, number]>>();
  for (const argument of names) {
    const held = Map.groupBy(counted, ({ path }) =>
      [...path]
        .filter(([other]) => other !== argument)
        .map(([, { id }]) => id)
        .join(",")
    );
    for (const group of held.values()) {
      for (const { selector, key, witnesses } of droppedIn(group, argument)) {
        const arms = found.get(selector) ?? new Map<string, readonly [number, number]>();
        found.set(selector, arms);
        const best = arms.get(key);

        if (
          best === undefined ||
          witnesses[0] < best[0] ||
          (witnesses[0] === best[0] && witnesses[1] < best[1])
        ) {
          arms.set(key, witnesses);
        }
      }
    }
  }

  // One arm repeated in several branches (a plural under each arm of a select) is reported once, at its first.
  const reported = new Set<string>();

  return translationSelectors.flatMap((selector) => {
    if (selector.type !== 6) {
      return [];
    }

    const arms = found.get(selector);

    return Object.keys(selector.options).flatMap((key): Array<DroppedCount> => {
      const witnesses = arms?.get(key);
      const type = selector.pluralType ?? "cardinal";
      const id = `${selector.value}\u0000${type}\u0000${key}`;

      if (witnesses === undefined || reported.has(id)) {
        return [];
      }

      reported.add(id);

      return [{ argument: selector.value, type, key, witnesses }];
    });
  });
}

// In one group of paths that differ in `argument` alone, the texts the translation renders for two or more counts the
// source tells apart: each as the arm it fails at and its two smallest such counts.
function droppedIn(
  group: ReadonlyArray<RenderedPath>,
  argument: string
): Array<{
  readonly selector: Selector;
  readonly key: string;
  readonly witnesses: readonly [number, number];
}> {
  const counted = group.flatMap(({ path, source, translation }) => {
    const of = path.get(argument);

    return of === undefined || of.counts === 0 ? [] : [{ of, source, translation }];
  });

  // Per source text without the count: the first count rendering it, and whether another does too.
  const once = new Map<string, { readonly first: number; readonly more: boolean }>();
  for (const { of, source } of counted) {
    if (!source.shown.has(argument)) {
      const known = once.get(source.text);
      once.set(source.text, {
        first: known?.first ?? of.smallest[0] ?? 0,
        more: known !== undefined || of.counts > 1,
      });
    }
  }

  // Per translation text without the count: the two smallest counts the source tells apart.
  const texts = new Map<string, ReadonlyArray<Witness>>();
  for (const { of, source, translation } of counted) {
    if (translation.shown.has(argument)) {
      continue;
    }

    const alone = once.get(source.text);
    const toldApart = source.shown.has(argument)
      ? of.smallest
      : alone !== undefined && !alone.more
        ? [alone.first]
        : [];
    texts.set(
      translation.text,
      [
        ...(texts.get(translation.text) ?? []),
        ...toldApart.map((count) => ({ count, entered: translation.entered })),
      ]
        .toSorted((a, b) => a.count - b.count)
        .slice(0, 2)
    );
  }

  return [...texts.values()].flatMap(([first, second]) => {
    const arm = first === undefined || second === undefined ? undefined : armTaken(first, second, argument);

    return arm === undefined || first === undefined || second === undefined
      ? []
      : [{ ...arm, witnesses: [first.count, second.count] as const }];
  });
}

// The arm a failing text renders through: the innermost arm of a plural on `argument` both counts take, else the first
// count's innermost one. A translation with no plural on the argument has no arm to name.
function armTaken(
  first: Witness,
  second: Witness,
  argument: string
): { readonly selector: Selector; readonly key: string } | undefined {
  const on = first.entered.filter(({ selector }) => selector.type === 6 && selector.value === argument);
  const shared = on.filter((arm) =>
    second.entered.some(({ selector, key }) => selector === arm.selector && key === arm.key)
  );

  return shared.at(-1) ?? on.at(-1);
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
