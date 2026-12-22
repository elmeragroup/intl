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
// text as written, and a token for every argument it displays, so every count of one class renders the same text. A
// token shows its argument less an offset, so where a message shows the count less an offset other than 0, the texts
// are compared count by count, each number formatted as the runtime formats it (`droppedIn`).
import type { CatalogStyles, IrEntry } from "@elmeragroup/intl/internal/catalog";
import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";
import type { ResolvedFormats } from "@elmeragroup/intl/internal/icu";
import { formatEntry } from "@elmeragroup/intl/internal/icu";

import { compileEntry, createStyleTable, dateTimeStyle, numberStyle, styleKey } from "./compile-ir";
import { pluralRules } from "./compile-message";
import type { MessageFormatElement } from "./icu-parse";
import type { PluralType } from "./plural-categories";
import { pluralCategories } from "./plural-categories";

type Element = MessageFormatElement;
type Selector = Extract<Element, { type: 5 | 6 }>;
type Plural = Extract<Element, { type: 6 }>;
type Styled = Extract<Element, { type: 2 | 3 | 4 }>;
type NumberNode = Extract<Element, { type: 2 }>;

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
   * How the translation renders the two witnesses: it omits the count for both (`Hidden`), shows it for both and less a
   * plural offset for at least one (`Shifted`), shows it for both without an offset (`Shown`), or shows it for one alone
   * (`Mixed`). For example, `=1 {{n, number}}` and `other {#}` under offset:1 both show 1 for 1 and 2; `=1 {1 treff}` and
   * `other {# treff}` under offset:1 render "1 treff" for 1 without the count, and for 2 with it; `{n, number,
   * ::compact-short}` shows 1000 and 1001 alike, where an offset elsewhere has the texts compared as formatted.
   */
  readonly display: "Hidden" | "Shown" | "Shifted" | "Mixed";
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

// One side of the comparison: a message, the locale whose rules its plurals select by and whose numbers it formats,
// the categories asked of those rules in this judgement for values outside the base sample (`sampleCategories` holds
// the sample's), keyed by type and value, each styled argument's token form (`styleForm`), which every path renders
// alike, and the app's formats, with each number display compiled once to format it (`formatted`). Scoped to one
// judgement: a memo kept across entries grew with every distinct offset in a catalog.
type Side = {
  readonly ast: ReadonlyArray<Element>;
  readonly locale: string;
  readonly categories: Map<string, string>;
  readonly styles: WeakMap<Styled, string>;
  readonly formats: ResolvedFormats;
  readonly numbers: Map<NumberNode, { readonly ir: IrEntry; readonly styles: CatalogStyles } | undefined>;
};

// A dispatch class: its position among its argument's classes, the value the paths render it with, and the sampled
// counts it holds, ascending (none for a select argument, an exact key outside the sample, or a value a negative offset
// shifted below zero, which reaches arms yet is no count; at most the argument's candidates, `MAX_CANDIDATES`).
type DispatchClass = {
  readonly id: number;
  readonly value: Value;
  readonly counts: ReadonlyArray<number>;
};

type Entered = ReadonlyArray<{ readonly selector: Selector; readonly key: string }>;

// What one message renders on one path, on its side: the arms it enters, and its text, as the literal parts between
// every value it displays, in the order written, and those displays: an argument as `{A}`, `{A, number}` or a `#` bound
// to a plural on `A`, less an offset (the plural's for a `#`, else 0). `text` holds a token in place of each display,
// without its offset; `textFor` fills in the numbers, and `formattedFor` formats them.
type Rendered = {
  readonly side: Side;
  readonly entered: Entered;
  readonly text: string;
  readonly parts: ReadonlyArray<string>;
  readonly displays: ReadonlyArray<Display>;
};

// A value a text displays: its argument, the offset subtracted from it, its token (the argument and the form it renders
// in, `styleForm`), and the number node the runtime formats it by: the node itself for `{A, number}`, an unstyled one
// on the argument for a `#` (icu.ts `OP_POUND1` formats as an unstyled `OP_NUM` does), and none for a plain `{A}`,
// which renders text alone (`readPlainArg`).
type Display = {
  readonly argument: string;
  readonly offset: number;
  readonly token: string;
  readonly node: NumberNode | undefined;
};

type Path = ReadonlyMap<string, DispatchClass>;

/**
 * Judge a translation's plurals against its source's, path by path: `PluralCountDropped` and `ExactCaseDropped`.
 *
 * @param source - The source message, parsed; its plurals select by English rules.
 * @param translation - The translation, parsed for `locale`.
 * @param locale - The locale the translation renders in.
 * @param formats - The app's named styles, resolved, which both sides format their numbers with.
 * @returns The arms that drop the count and the exact cases dropped, or why the rules stood down.
 */
export function judgePluralPaths(
  source: ReadonlyArray<Element>,
  translation: ReadonlyArray<Element>,
  locale: string,
  formats: ResolvedFormats
): PluralPaths {
  // Both rules dispatch the translation by its locale's rules: another language's would judge a text it does not render.
  if (pluralCategories(locale, "cardinal") === undefined) {
    return { _tag: "StoodDown" };
  }

  const selectors = {
    source: selectorsOf(source),
    translation: selectorsOf(translation),
  };
  const side = (ast: ReadonlyArray<Element>, of: string): Side => ({
    ast,
    locale: of,
    categories: new Map(),
    styles: new WeakMap(),
    formats,
    numbers: new Map(),
  });
  const sides = { source: side(source, SOURCE_LOCALE), translation: side(translation, locale) };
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

// Everything `classify` reads of the selectors on one argument, in their order, which orders the classes: a select's
// keys; a plural's too, with its type, its offset and the locale whose rules it selects by, all that its side decides.
function dispatchKey(on: ReadonlyArray<{ readonly s: Selector; readonly side: Side }>): string {
  return JSON.stringify(
    on.map(({ s, side }) =>
      s.type === 5
        ? ["select", Object.keys(s.options)]
        : [side.locale, s.pluralType ?? "cardinal", s.offset, Object.keys(s.options)]
    )
  );
}

// The latest arguments' classes by `dispatchKey`, `undefined` for one above `MAX_CANDIDATES`: most of a catalog's
// plurals differ in their text alone. Distinct offsets and exact keys make keys without end, so past `MAX_KNOWN` the
// oldest goes (by hand, as no `/internal/*` subpath exports the runtime's `setBounded`); each holds at most
// `MAX_CANDIDATES` counts.
const MAX_KNOWN = 64;
const KNOWN_CLASSES = new Map<string, ReadonlyArray<DispatchClass> | undefined>();

function dispatchClasses(
  on: ReadonlyArray<{ readonly s: Selector; readonly side: Side }>
): ReadonlyArray<DispatchClass> | undefined {
  const key = dispatchKey(on);

  if (KNOWN_CLASSES.has(key)) {
    return KNOWN_CLASSES.get(key);
  }

  const [oldest] = KNOWN_CLASSES.keys();

  if (oldest !== undefined && KNOWN_CLASSES.size >= MAX_KNOWN) {
    KNOWN_CLASSES.delete(oldest);
  }

  const classes = classify(on);
  KNOWN_CLASSES.set(key, classes);

  return classes;
}

// One argument's dispatch classes, over its candidates: for a plural argument the sample, each value of it shifted by
// every offset on the argument, and every `=N` key; for a select argument every key but `other`, and one value matching
// none (which `other` renders). A negative value (a negative offset shifts some below zero, and `=-1` is one) is a
// candidate, since the runtime dispatches it, but no sampled count. `undefined` above `MAX_CANDIDATES`, counted as the
// candidates are gathered, so no more than one sample past the cap is built.
function classify(
  on: ReadonlyArray<{ readonly s: Selector; readonly side: Side }>
): ReadonlyArray<DispatchClass> | undefined {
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

  const classes = new Map<string, { readonly value: Value; readonly counts: Array<number> }>();
  for (const value of candidates.values()) {
    const signature = on.map(({ s, side }) => armOf(s, value, side)).join("\u0000");
    const found = classes.get(signature) ?? { value, counts: [] };
    classes.set(signature, found);

    // Each count is a candidate once.
    if (value._tag === "Count" && sample.has(value.count)) {
      found.counts.push(value.count);
    }
  }

  return [...classes.values()].map(({ value, counts }, id) => ({
    id,
    value,
    counts: counts.toSorted((a, b) => a - b),
  }));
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
  const displays: Array<Display> = [];
  const parts: Array<string> = [];
  let part = "";
  let text = "";
  const literal = (value: string) => {
    part += value;
    text += value;
  };
  const display = (one: Display) => {
    displays.push(one);
    parts.push(part);
    part = "";
    text += one.token;
  };
  const walk = (elements: ReadonlyArray<Element>, plural: Plural | undefined): void => {
    for (const element of elements) {
      switch (element.type) {
        case 0:
          literal(escaped(element.value));
          break;
        case 1:
          display({
            argument: element.value,
            offset: 0,
            token: token(1, element.value, ""),
            node: undefined,
          });
          break;
        case 2:
          display({
            argument: element.value,
            offset: 0,
            token: numberToken(element.value, styleForm(side, element)),
            node: element,
          });
          break;
        case 3:
        case 4:
          literal(token(element.type, element.value, styleForm(side, element)));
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
            literal("#");
          } else {
            display({
              argument: plural.value,
              offset: plural.offset,
              token: numberToken(plural.value, "null"),
              node: unstyled(plural),
            });
          }
          break;
        case 8:
          literal(token(8, element.value, "<"));
          walk(element.children, plural);
          literal(token(8, element.value, ">"));
          break;
        default:
          break;
      }
    }
  };
  walk(side.ast, undefined);
  parts.push(part);

  return { side, entered, text, parts, displays };
}

// The number node a `#` bound to `plural` formats as: unstyled, on its argument. One per plural, so `formatted` compiles
// it once.
const UNSTYLED = new WeakMap<Plural, NumberNode>();

function unstyled(plural: Plural): NumberNode {
  const known = UNSTYLED.get(plural);

  if (known !== undefined) {
    return known;
  }

  const node: NumberNode = { type: 2, value: plural.value, style: null };
  UNSTYLED.set(plural, node);

  return node;
}

// `value` formatted as the runtime formats `node` on `side`: in its locale, with the app's formats, through the node
// compiled alone (as the compiler's dry format probes a node), or undefined when it does not compile or format, which
// the rules for the node's style report (`TranslationUnformattable`, `SourceUnformattable`).
function formatted(side: Side, node: NumberNode, value: number): string | undefined {
  if (!side.numbers.has(node)) {
    const styles = createStyleTable();
    const ir = compileEntry([node], styles);
    side.numbers.set(node, ir === undefined ? undefined : { ir, styles });
  }

  const compiled = side.numbers.get(node);

  if (compiled === undefined) {
    return undefined;
  }

  try {
    const output = formatEntry<string>(compiled.ir, compiled.styles, side.locale, "UTC", side.formats, {
      [node.value]: value,
    });

    return Array.isArray(output) ? output.join("") : output;
  } catch {
    return undefined;
  }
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

// An argument displayed as a number: the argument and its style's form (`styleForm`).
function numberToken(name: string, form: string): string {
  return token(2, name, form);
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

// A count the source tells apart, with the arms the translation renders it through, and whether its text shows the count:
// not at all, only as it is (offset 0), or less an offset in at least one display.
type Witness = {
  readonly count: number;
  readonly entered: Entered;
  readonly display: "Hidden" | "Shown" | "Shifted";
};

// `PluralCountDropped`, per argument `A` and per value of every other argument (the path's other classes, held fixed):
// the source tells a sampled count apart when no other count renders its text, whether it shows the count or not
// (`one {One goal}`, `=0 {No goals}`). A text the translation renders for two or more counts the source tells apart
// fails, wherever it renders: through an arm of a plural on `A`, or in a branch with none. One finding repeated in
// several branches (a plural under each arm of a select) is reported once, with its smallest counts.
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
        // A count shown for both, under an offset or not, is one finding, so its smallest witnesses win either way.
        const id = JSON.stringify([
          argument,
          dropped.display === "Shown" ? "Shifted" : dropped.display,
          dropped.through,
        ]);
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
// source tells apart: each with its two smallest such counts and where it renders. Where every display, of the count or of
// an argument held fixed, on either side, shows its number as it is (offset 0), a text showing the count is one count's
// alone and a text without it every count's of its class, so each class's two smallest counts stand in for all of it. A
// display less an offset can show two numbers as one: two counts of two classes (`=1 {{n, number} treff}` shows 1 for 1,
// `other {# treff}` under offset:1 shows 2 - 1 for 2), or the held value under two offsets that round alike past 2^53.
// There every sampled count is compared, by the text the runtime renders for it (`formattedFor`), each held argument at
// its class's one representative value, never every value of it.
function droppedIn(group: ReadonlyArray<RenderedPath>, argument: string): Array<DroppedCount> {
  const counted = group.flatMap(({ path, source, translation }) => {
    const of = path.get(argument);

    return of === undefined || of.counts.length === 0 ? [] : [{ path, of, source, translation }];
  });
  const shows = ({ displays }: Rendered) => displays.some((display) => display.argument === argument);
  const shifted = counted.some(({ source, translation }) =>
    [...source.displays, ...translation.displays].some((display) => display.offset !== 0)
  );
  const compared = ({ counts }: DispatchClass) => (shifted ? counts : counts.slice(0, 2));
  const textOf = (rendered: Rendered, path: Path, count: number) =>
    shifted ? formattedFor(rendered, path, argument, count) : textFor(rendered, argument, count);

  // How many counts render each source text: one without the count, every count of its class.
  const sourceTexts = new Map<string, number>();
  for (const { path, of, source } of counted) {
    for (const count of shows(source) ? compared(of) : of.counts.slice(0, 1)) {
      const text = textOf(source, path, count);
      sourceTexts.set(text, (sourceTexts.get(text) ?? 0) + (shows(source) ? 1 : of.counts.length));
    }
  }

  // Per translation text: the two smallest counts the source tells apart.
  const texts = new Map<string, ReadonlyArray<Witness>>();
  for (const { path, of, source, translation } of counted) {
    const display = witnessDisplay(translation, argument);
    for (const count of compared(of)) {
      if (sourceTexts.get(textOf(source, path, count)) === 1) {
        const text = textOf(translation, path, count);
        const witnesses = [...(texts.get(text) ?? []), { count, entered: translation.entered, display }]
          .toSorted((a, b) => a.count - b.count)
          .slice(0, 2);
        texts.set(text, witnesses);
      }
    }
  }

  return [...texts.values()].flatMap(([first, second]) =>
    first === undefined || second === undefined
      ? []
      : [
          {
            argument,
            witnesses: [first.count, second.count] as const,
            display: pairDisplay(first, second),
            through: through(first, second, argument),
          },
        ]
  );
}

// Whether `rendered` shows the count of `argument`, and whether any display of it subtracts an offset.
function witnessDisplay({ displays }: Rendered, argument: string): Witness["display"] {
  const own = displays.filter((display) => display.argument === argument);

  if (own.length === 0) {
    return "Hidden";
  }

  return own.some((display) => display.offset !== 0) ? "Shifted" : "Shown";
}

// How the translation renders the two witnesses, from whether each one's text shows the count, and under an offset.
function pairDisplay(first: Witness, second: Witness): DroppedCount["display"] {
  if (first.display === "Hidden" || second.display === "Hidden") {
    return first.display === second.display ? "Hidden" : "Mixed";
  }

  return first.display === "Shown" && second.display === "Shown" ? "Shown" : "Shifted";
}

// The text `rendered` renders for `count` of `argument`: its tokens, and the number each display shows, in the order
// written: `count` less the display's offset for `argument`, computed as the runtime computes it (so two counts an offset
// rounds to one number past 2^53 show one), and the offset alone for another argument, held at one value in a group.
function textFor(rendered: Rendered, argument: string, count: number): string {
  const numbers = rendered.displays.map((display) =>
    display.argument === argument ? `=${count - display.offset}` : `${display.offset}`
  );

  return `${rendered.text}\u0000${numbers.join(",")}`;
}

// The text `rendered` renders on `path` for `count` of `argument`, its numbers as the runtime formats them: a display of
// `argument` shows `count` less its offset, and one of another argument the value less its offset that `path` holds the
// argument at (its class's representative), each formatted in its side's locale and style between the literal parts,
// so a literal "1" and a 1 formatted as "1" read alike. A display with no number to format (a plain `{A}`, an argument
// held at no count, a style that does not format) keeps its token, with the number it shows, or its offset.
function formattedFor(rendered: Rendered, path: Path, argument: string, count: number): string {
  return rendered.displays.reduce((text, display, index) => {
    const held = path.get(display.argument)?.value;
    const value = display.argument === argument ? count : held?._tag === "Count" ? held.count : undefined;
    const shown = value === undefined ? undefined : value - display.offset;
    const number =
      shown === undefined || display.node === undefined
        ? undefined
        : formatted(rendered.side, display.node, shown);
    const kept = shown === undefined ? `${display.offset}` : `=${shown}`;

    return `${text}${number === undefined ? `${display.token}${kept}\u0001` : escaped(number)}${rendered.parts[index + 1] ?? ""}`;
  }, rendered.parts[0] ?? "");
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
