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

import { dateTimeStyle, numberStyle, styleKey } from "./compile-ir";
import { pluralRules } from "./compile-message";
import type { MessageFormatElement } from "./icu-parse";
import type { PluralType } from "./plural-categories";
import { pluralCategories } from "./plural-categories";

type Element = MessageFormatElement;
type Selector = Extract<Element, { type: 5 | 6 }>;
type Plural = Extract<Element, { type: 6 }>;
type Styled = Extract<Element, { type: 2 | 3 | 4 }>;

/** Above this many paths in one entry, both rules stand down: nesting multiplies them. */
export const MAX_PATHS = 256;

// Above this many candidates for one argument, both rules stand down: each distinct offset on it adds the sample shifted
// by it (1003 values), so offsets far apart multiply the values every selector on it dispatches. A few nearby offsets
// overlap the sample and stay near 1003; three far apart, beside the unshifted sample, reach 4012, and four pass the cap.
const MAX_CANDIDATES = 4096;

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

/** An arm of a selector: its argument, its kind and its key. */
export type Arm = {
  readonly argument: string;
  readonly kind: "select" | PluralType;
  readonly key: string;
};

/**
 * A text the translation renders for two or more sampled counts of `argument` the source tells apart, every other
 * argument held at one value, and where it renders.
 */
export type DroppedCount = {
  /** The counted argument. */
  readonly argument: string;
  /** The two smallest such counts of one text. */
  readonly witnesses: readonly [number, number];
  /**
   * Where the text renders: an arm of a plural on the argument both counts take (`Shared`); each count's own arm, when
   * they share none (`Each`); else, with no plural on the argument there, the innermost arm of another argument's
   * selector enclosing the text (`Branch`), or the whole message when no selector encloses it (`Message`).
   */
  readonly through:
    | { readonly _tag: "Shared"; readonly arm: Arm }
    | { readonly _tag: "Each"; readonly arms: readonly [Arm, Arm] }
    | { readonly _tag: "Branch"; readonly arm: Arm }
    | { readonly _tag: "Message" };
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
 * What the two rules found in one translation, or that they stood down for it, on a locale Node has no plural rules for
 * (see `pluralCategories`), more than `MAX_PATHS` paths, an argument with more than 4096 values to try (distinct offsets far apart), or an argument one message selects on as text and the other as
 * a number (an `ArgumentKindMismatch` or `ArgumentKindConflict`, reported as such).
 */
export type PluralPaths =
  | {
      readonly _tag: "Judged";
      readonly droppedCounts: ReadonlyArray<DroppedCount>;
      readonly droppedExactCases: ReadonlyArray<DroppedExactCase>;
    }
  | { readonly _tag: "StoodDown" };

// One side of the comparison: a message, the locale whose rules its plurals select by, the categories asked of those
// rules in this judgement for values outside the base sample (`sampleCategories` holds the sample's), keyed by type and
// value, and each styled argument's token form (`styleForm`), which every path renders alike. Scoped to one judgement:
// a memo kept across entries grew with every distinct offset in a catalog.
type Side = {
  readonly ast: ReadonlyArray<Element>;
  readonly locale: string;
  readonly categories: Map<string, string>;
  readonly styles: WeakMap<Styled, string>;
};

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
    return { _tag: "StoodDown" };
  }

  const selectors = {
    source: selectorsOf(source),
    translation: selectorsOf(translation),
  };
  const sides = {
    source: { ast: source, locale: SOURCE_LOCALE, categories: new Map(), styles: new WeakMap() },
    translation: { ast: translation, locale, categories: new Map(), styles: new WeakMap() },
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
      return { _tag: "StoodDown" };
    }

    const of = dispatchClasses(on);

    if (of === undefined) {
      return { _tag: "StoodDown" };
    }

    classes.set(argument, of);
  }

  const count = [...classes.values()].reduce((product, of) => product * of.length, 1);

  if (count > MAX_PATHS) {
    return { _tag: "StoodDown" };
  }

  const paths = enumeratePaths([...classes]);
  const rendered = paths.map((path) => ({
    path,
    source: render(sides.source, path),
    translation: render(sides.translation, path),
  }));

  return {
    _tag: "Judged",
    droppedCounts: droppedCounts(rendered, [...classes.keys()]),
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
// candidate, since the runtime dispatches it, but no sampled count. `undefined` above `MAX_CANDIDATES`, counted as the
// candidates are gathered, so no more than one sample past the cap is built.
function dispatchClasses(
  on: ReadonlyArray<{ readonly s: Selector; readonly side: Side }>
): Array<DispatchClass> | undefined {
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

      if (candidates.size > MAX_CANDIDATES) {
        return undefined;
      }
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

  if (candidates.size > MAX_CANDIDATES) {
    return undefined;
  }

  const classes = new Map<string, { value: Value; counts: number; smallest: Array<number> }>();
  for (const value of candidates.values()) {
    const signature = on.map(({ s, side }) => armOf(s, value, side)).join("\u0000");
    const found = classes.get(signature) ?? { value, counts: 0, smallest: [] };
    classes.set(signature, found);

    if (value._tag === "Count" && sample.has(value.count)) {
      found.counts += 1;
      // The two smallest counts, ascending: each count is a candidate once.
      const [first, second] = found.smallest;

      if (first === undefined || value.count < first) {
        found.smallest = first === undefined ? [value.count] : [value.count, first];
      } else if (second === undefined || value.count < second) {
        found.smallest = [first, value.count];
      }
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
function armOf(selector: Selector, value: Value, side: Side): string {
  if (selector.type === 5) {
    return value._tag === "Key" && Object.hasOwn(selector.options, value.key) ? value.key : "other";
  }

  if (value._tag !== "Count") {
    return "other";
  }

  if (Object.hasOwn(selector.options, `=${value.count}`)) {
    return `=${value.count}`;
  }

  // Exact keys and `other` alone need no category: dispatch takes `other` for every value no exact key matches.
  if (!hasCategoryArm(selector)) {
    return "other";
  }

  const category = categoryOf(side, selector.pluralType ?? "cardinal", value.count - selector.offset);

  return Object.hasOwn(selector.options, category) ? category : "other";
}

// The base sample's categories per locale and type, which every plural entry of a catalog asks for: bounded by the
// sample (1003 values for each locale and type), where a memo of every value asked grows with each offset. A value
// outside it (shifted by an offset, an `=N` key) goes through the judgement's own memo.
const SAMPLE_CATEGORIES = new Map<string, ReadonlyMap<number, string>>();

function sampleCategories(locale: string, type: PluralType): ReadonlyMap<number, string> {
  const id = `${locale}\u0000${type}`;
  const known = SAMPLE_CATEGORIES.get(id);

  if (known !== undefined) {
    return known;
  }

  const rules = pluralRules(locale, type);
  const table = new Map(BASE_SAMPLE.map((value) => [value, rules.select(value)] as const));
  SAMPLE_CATEGORIES.set(id, table);

  return table;
}

function categoryOf(side: Side, type: PluralType, value: number): string {
  const sampled = sampleCategories(side.locale, type).get(value);

  if (sampled !== undefined) {
    return sampled;
  }

  const id = `${type}\u0000${value}`;
  const known = side.categories.get(id);

  if (known !== undefined) {
    return known;
  }

  const category = pluralRules(side.locale, type).select(value);
  side.categories.set(id, category);

  return category;
}

// Whether a plural has an arm keyed by a category, which dispatch must ask the rules for. Weakly held by the parsed
// node, so nothing outlives the entry's AST.
const CATEGORY_ARMS = new WeakMap<Plural, boolean>();

function hasCategoryArm(selector: Plural): boolean {
  const known = CATEGORY_ARMS.get(selector);

  if (known !== undefined) {
    return known;
  }

  const keyed = Object.keys(selector.options).some((key) => key !== "other" && !key.startsWith("="));
  CATEGORY_ARMS.set(selector, keyed);

  return keyed;
}

// Render one side on one path to a text: literal text as written, and a token in place of each argument displayed and
// each tag's edges, so a text that displays an argument differs from every literal text. `#` binds to the innermost
// enclosing plural, as the parser binds it: a select resets it (the parser reads a `#` under a select as literal text,
// and the runtime renders it so, icu.ts `OP_SELECT`). A bound `#` displays its plural's argument, less the offset: the
// count all the same, whichever plural on it binds it. An argument displayed as a number takes its token by what the
// runtime formats, not how it is written: a `#` and an unstyled `{A, number}` both render `formatDefaultNumber` (icu.ts
// `OP_POUND1`, `OP_NUM`), so a `#` under offset 0 renders the same text as `{A, number}`. A plain `{A}` renders text
// alone (`readPlainArg`), a number never, so it keeps a token of its own.
function render(side: Side, path: Path): Rendered {
  const entered: Array<{ readonly selector: Selector; readonly key: string }> = [];
  const shown = new Set<string>();
  let text = "";
  const walk = (elements: ReadonlyArray<Element>, plural: Plural | undefined): void => {
    for (const element of elements) {
      switch (element.type) {
        case 0:
          text += escaped(element.value);
          break;
        case 1:
          shown.add(element.value);
          text += token(1, element.value, "");
          break;
        case 2:
          shown.add(element.value);
          text += numberToken(element.value, 0, styleForm(side, element));
          break;
        case 3:
        case 4:
          text += token(element.type, element.value, styleForm(side, element));
          break;
        case 5:
        case 6: {
          const one = path.get(element.value);
          // Every selector's argument has its classes on the path, so the fallback is never taken.
          const key = armOf(element, one?.value ?? NO_MATCH, side);
          entered.push({ selector: element, key });
          walk(element.options[key]?.value ?? [], element.type === 6 ? element : undefined);
          break;
        }
        case 7:
          if (plural === undefined) {
            text += "#";
          } else {
            shown.add(plural.value);
            text += numberToken(plural.value, plural.offset, "null");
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

// A styled argument's form in its token: `null` for the default format; otherwise its style keyed as the compiler
// dedupes it (`styleKey`), a skeleton by the options it parses to, so `::sign-always group-off` and
// `::group-off sign-always` (or `::+!` and `::sign-always`, or `::yMMMd` and `::MMMdy`) render alike. The key is
// JSON-escaped: ICU takes control characters in a named style, and one written raw could forge the token's delimiters,
// making one argument's token read as two. Computed once per node and side: every path renders the node alike.
function styleForm(side: Side, element: Styled): string {
  const known = side.styles.get(element);

  if (known !== undefined) {
    return known;
  }

  const form =
    element.style === null || element.style === undefined
      ? "null"
      : JSON.stringify(
          styleKey(element.type === 2 ? numberStyle(element.style) : dateTimeStyle(element.style))
        );
  side.styles.set(element, form);

  return form;
}

// An argument displayed as a number: the argument, the offset subtracted from it, and its style's form (`styleForm`).
function numberToken(name: string, offset: number, form: string): string {
  return token(2, name, `${offset}\u0002${form}`);
}

// An argument displayed, or a tag's edge, in a rendered text: delimited by U+0001 and U+0002, which `escaped` keeps out
// of the name, and of literal text, so no text spells a token. The form is a number or JSON, which holds neither.
function token(type: number, name: string, form: string): string {
  return `\u0001${type}\u0002${escaped(name)}\u0002${form}\u0001`;
}

// Text in a rendered text with the token delimiters and the escape character U+0003 each written as U+0003 and a letter
// of its own (`a`, `b`, `c`). ICU takes control characters in literal text and names, and one written raw could spell
// a token, making a literal read as an argument displayed. Each character is escaped alone, so two fragments escaped
// apart equal the two escaped together: literal text split around a `#` the runtime prints as text still compares as
// one.
function escaped(text: string): string {
  // The escape character first, so the ones the other two introduce are not escaped again.
  return text.replaceAll("\u0003", "\u0003c").replaceAll("\u0001", "\u0003a").replaceAll("\u0002", "\u0003b");
}

type RenderedPath = { readonly path: Path; readonly source: Rendered; readonly translation: Rendered };

// A count the source tells apart, with the arms the translation renders it through.
type Witness = { readonly count: number; readonly entered: Entered };

// `PluralCountDropped`, per argument `A` and per value of every other argument (the path's other classes, held fixed):
// the source tells a sampled count apart when no other count renders its text. A text displaying `A` is unique per
// count; one without it, rendered for one count alone, is too (`one {One goal}`, `=0 {No goals}`). A text the
// translation renders without `A` for two or more counts the source tells apart fails, wherever it renders: through an
// arm of a plural on `A`, or in a branch with none. One finding repeated in several branches (a plural under each arm of
// a select) is reported once, with its smallest counts.
function droppedCounts(
  rendered: ReadonlyArray<RenderedPath>,
  names: ReadonlyArray<string>
): Array<DroppedCount> {
  // Another argument held at a negative value (`=-1`, or one a negative offset shifts below zero) is a value the runtime
  // renders like any other; only the judged argument's own classes of no counts weigh nothing (`droppedIn`).
  const found = new Map<string, DroppedCount>();
  for (const argument of names) {
    const held = Map.groupBy(rendered, ({ path }) =>
      [...path]
        .filter(([other]) => other !== argument)
        .map(([, { id }]) => id)
        .join(",")
    );
    for (const group of held.values()) {
      for (const dropped of droppedIn(group, argument)) {
        const id = JSON.stringify([argument, dropped.through]);
        const best = found.get(id)?.witnesses;
        const [first, second] = dropped.witnesses;

        if (best === undefined || first < best[0] || (first === best[0] && second < best[1])) {
          found.set(id, dropped);
        }
      }
    }
  }

  return [...found.values()];
}

// In one group of paths that differ in `argument` alone, the texts the translation renders for two or more counts the
// source tells apart: each with its two smallest such counts and where it renders.
function droppedIn(group: ReadonlyArray<RenderedPath>, argument: string): Array<DroppedCount> {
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

  return [...texts.values()].flatMap(([first, second]) =>
    first === undefined || second === undefined
      ? []
      : [
          {
            argument,
            witnesses: [first.count, second.count] as const,
            through: through(first, second, argument),
          },
        ]
  );
}

// Where one text renders for two counts: the innermost arm of a plural on `argument` both take, else each count's own
// innermost one. The two part only at selectors on `argument`, so when neither enters a plural on it, both render in
// the same branch of the other arguments' selectors: the innermost arm entered whose selector mentions `argument` in
// another arm (where the plural or the count went missing), else the whole message.
function through(first: Witness, second: Witness, argument: string): DroppedCount["through"] {
  const on = (witness: Witness) =>
    witness.entered.filter(({ selector }) => selector.type === 6 && selector.value === argument);
  const shared = on(first).filter((arm) =>
    second.entered.some(({ selector, key }) => selector === arm.selector && key === arm.key)
  );
  const both = shared.at(-1);

  if (both !== undefined) {
    return { _tag: "Shared", arm: armRef(both) };
  }

  const [one, other] = [on(first).at(-1), on(second).at(-1)];

  if (one !== undefined && other !== undefined) {
    return { _tag: "Each", arms: [armRef(one), armRef(other)] };
  }

  const enclosing = first.entered.findLast(
    ({ selector, key }) =>
      selector.value !== argument &&
      Object.entries(selector.options).some(
        ([sibling, { value }]) => sibling !== key && mentions(value, argument)
      )
  );

  return enclosing === undefined ? { _tag: "Message" } : { _tag: "Branch", arm: armRef(enclosing) };
}

// Whether `elements` select on `argument` or display it, at any depth.
function mentions(elements: ReadonlyArray<Element>, argument: string): boolean {
  return elements.some((element) => {
    switch (element.type) {
      case 1:
      case 2:
        return element.value === argument;
      case 5:
      case 6:
        return (
          element.value === argument ||
          Object.values(element.options).some(({ value }) => mentions(value, argument))
        );
      case 8:
        return mentions(element.children, argument);
      default:
        return false;
    }
  });
}

function armRef({ selector, key }: Entered[number]): Arm {
  return {
    argument: selector.value,
    kind: selector.type === 5 ? "select" : (selector.pluralType ?? "cardinal"),
    key,
  };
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
