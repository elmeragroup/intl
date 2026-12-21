// One message compiled as it ships and dry-formatted through the runtime's own evaluator: the per-entry step of
// `compileCatalog` (compile.ts), and of `check`'s judge of one translation (catalog-check.ts). A leaf: no Effect runtime
// and nothing of `check`, since every catalog import on every host loads it.
//
// The artifact is validated, not the parse: the emitted entry and its styles are checked to ship through JSON unchanged
// (compile-ir.ts) and dry-formatted through `formatEntry` (node pass, then branch pass), so a message that would throw
// at runtime fails here instead.
import type { CatalogStyles, IrEntry } from "@elmeragroup/intl/internal/catalog";
import type { ResolvedFormats, RichValues } from "@elmeragroup/intl/internal/icu";
import { formatEntry } from "@elmeragroup/intl/internal/icu";

import type { StyleTable } from "./compile-ir";
import { compileEntry, createStyleTable } from "./compile-ir";
import type { MessageFormatElement } from "./icu-parse";

/**
 * Why the branch pass formats no value through an arm. None fails the compile: the node pass formats the arm's nodes.
 *
 * - `category-absent`: the locale's plural rules have no such category.
 * - `shadowed`: proven dead by the path: an enclosing selector on the same argument, or exact `=N` keys, take every value
 *   that would select it.
 * - `not-sampled`: the search found no value, without proving none exists.
 */
export type UnreachableReason = "category-absent" | "shadowed" | "not-sampled";

/**
 * Why a parsed message does not compile. `codec`: the emitted entry would not survive JSON. `node` and `branch`: a
 * dry-format threw. `probe`: a branch sample rendered another arm than the one it was derived for (the sampler and the
 * runtime disagree on selection, an @elmeragroup/intl defect).
 */
export type MessageFailure = {
  readonly pass: "codec" | "node" | "branch" | "probe";
  readonly reason: string;
};

/** An arm of the message the branch pass does not reach, with why. */
export type MessageUnreachable = {
  /** The arm with every arm enclosing it, outermost first: `n:one>n:other`. */
  readonly arm: string;
  readonly reason: UnreachableReason;
};

/** One message compiled and dry-formatted. */
export type CompiledMessage = {
  /** The entry as it ships; `undefined` when it does not survive JSON (a `codec` failure). */
  readonly ir: IrEntry | undefined;
  /** Every failure, in the order found; usually several samples fail for one option, so callers report the first. */
  readonly failures: ReadonlyArray<MessageFailure>;
  readonly unreachable: ReadonlyArray<MessageUnreachable>;
  /** Dry-format calls made. */
  readonly formatted: number;
};

/**
 * Compile one parsed message into the style table and dry-format it. Format it in the locale it renders in (`en` for
 * a source or an English-marked entry). Run it on a message whose arguments each take one kind of value: the samples
 * give each argument one value (`kindConflicts` in message-slots.ts finds the others).
 *
 * @param ast - The message, parsed for `formatLocale`.
 * @param formatLocale - The locale it formats in.
 * @param resolvedFormats - The app's named styles, resolved as the runtime resolves them.
 * @param styleTable - The table its styles join: a catalog's shared one, or a fresh one for a message on its own.
 * @returns The shipped entry (when it survives JSON), the failures, the arms not reached and the format calls made.
 */
export function compileMessage(
  ast: ReadonlyArray<MessageFormatElement>,
  formatLocale: string,
  resolvedFormats: ResolvedFormats,
  styleTable: StyleTable
): CompiledMessage {
  const ir = compileEntry(ast, styleTable);

  if (ir === undefined) {
    return {
      ir,
      failures: [{ pass: "codec", reason: "the emitted entry does not survive JSON serialization" }],
      unreachable: [],
      formatted: 0,
    };
  }

  return { ir, ...dryFormat(ast, ir, styleTable, formatLocale, resolvedFormats) };
}

// ---- Dry-format ------------------------------------------------------------------------------------------------

type Failure = MessageFailure & { readonly pass: "node" | "branch" | "probe" };
type DryFormat = {
  readonly failures: ReadonlyArray<Failure>;
  readonly unreachable: ReadonlyArray<MessageUnreachable>;
  readonly formatted: number;
};
type Element = MessageFormatElement;
type ArgKind = "text" | "number" | "date" | "select";
type Value = string | number | bigint | Date | ((chunks: Array<string>) => string);
type SampleRecord = Record<string, Value>;

// The zone does not change which options Intl accepts; a style's own timeZone is validated as written.
const TIME_ZONE = "UTC";
const SAMPLE_DATE = new Date(Date.UTC(2026, 0, 15, 13, 45));
// Every value type a number node legally takes, signs and fractions included.
const NUMBER_SAMPLES: ReadonlyArray<number | bigint> = [1234567.5, 0, -1, 12n];
// Candidate differences (value minus offset) for a plural category, smallest magnitude first: integers, decimals, then
// the magnitudes only some categories take (French `many` is 1e6 and its multiples), several of each so `=N` keys on
// some cannot use them all up.
const MULTIPLES = /* @__PURE__ */ Array.from({ length: 10 }, (_, i) => i + 1);
const DIFFERENCES = [
  .../* @__PURE__ */ Array.from({ length: 2001 }, (_, i) => i - 1000).toSorted(
    (a, b) => Math.abs(a) - Math.abs(b)
  ),
  0.5,
  1.5,
  2.5,
  0.1,
  1.1,
  0.25,
  100.5,
  .../* @__PURE__ */ [1e6, 1e9].flatMap((magnitude) => MULTIPLES.map((multiple) => magnitude * multiple)),
];
// Inserted at the start of the arm a branch sample targets: rendered only when that arm is the one selected.
const MARKER = "\u0001arm\u0001";
// A select value that matches no key, so `other` is selected.
const NO_MATCH = "\u0002no-match";
// Shared tag renderer for dry-format: joins rendered chunks without allocating a closure per tag per message.
const TAG_RENDERER = (chunks: Array<string>): string => chunks.join("");

function emptyRecord(): SampleRecord {
  // SAFETY: null-prototype dictionary prevents prototype-key collisions (such as `__proto__`) on argument names.
  return Object.create(null) as SampleRecord;
}

type FormatNode = Extract<Element, { readonly type: 2 | 3 | 4 }>;
type Step = { readonly select: Extract<Element, { type: 5 | 6 }>; readonly key: string };

type AstSummary = {
  readonly formatNodes: Array<FormatNode>;
  readonly kinds: Map<string, ArgKind>;
  readonly tags: Set<string>;
  readonly arms: Array<ReadonlyArray<Step>>;
};

// Collect format nodes, argument kinds, tag names and every arm of every plural and select (each with the arms
// enclosing it) in one pre-order walk. A number use wins over a plain one: check rejects a message that mixes them, so
// only the number use is real.
function inspectAst(ast: ReadonlyArray<Element>, path: ReadonlyArray<Step>, summary: AstSummary): void {
  const { formatNodes, kinds, tags, arms } = summary;

  for (const element of ast) {
    switch (element.type) {
      case 1:
        kinds.set(element.value, kinds.get(element.value) ?? "text");
        break;
      case 2:
      case 3:
      case 4:
        formatNodes.push(element);
        kinds.set(element.value, element.type === 2 ? "number" : "date");
        break;
      case 5:
      case 6:
        kinds.set(element.value, element.type === 6 ? "number" : (kinds.get(element.value) ?? "select"));
        for (const [key, option] of Object.entries(element.options)) {
          const here = [...path, { select: element, key }];
          arms.push(here);
          inspectAst(option.value, here, summary);
        }
        break;
      case 8:
        tags.add(element.value);
        inspectAst(element.children, path, summary);
        break;
      default:
        break;
    }
  }
}

/**
 * Dry-format one compiled message through the runtime's own evaluator. The node pass formats every number, date and
 * time node on its own, in every branch, with each legal value type. The branch pass derives the values that select
 * each plural and select arm with every arm enclosing it, checks through a probe marker that the arm rendered, and
 * formats the shipped IR with them; an arm it cannot reach is listed with why.
 *
 * @param ast - The parsed AST (used to enumerate nodes and arms for sampling).
 * @param shippedIr - The compiled IR entry as it ships, checked to pass through JSON unchanged.
 * @param shippedStyles - The style table referenced by `shippedIr`, as it ships.
 * @param locale - The locale it formats in (`en` for an English-marker entry).
 * @param formats - Resolved named styles.
 * @returns The failures, the arms not reached and the number of format calls.
 */
function dryFormat(
  ast: ReadonlyArray<Element>,
  shippedIr: IrEntry,
  shippedStyles: CatalogStyles,
  locale: string,
  formats: ResolvedFormats
): DryFormat {
  const failures: Array<Failure> = [];
  const unreachable: Array<MessageUnreachable> = [];
  let formatted = 0;

  const runIr = (
    pass: Failure["pass"],
    ir: IrEntry,
    styles: CatalogStyles,
    values: SampleRecord
  ): string | undefined => {
    formatted += 1;
    try {
      const output = formatEntry<string>(
        ir,
        styles,
        locale,
        TIME_ZONE,
        formats,
        values satisfies RichValues<string>
      );

      return Array.isArray(output) ? output.join("") : output;
    } catch (error) {
      failures.push({
        pass,
        reason: `${error instanceof Error ? error.message : String(error)} (with ${describe(values)})`,
      });

      return undefined;
    }
  };

  // A probe lowers through the entry's own API; one that would not survive JSON is a failure, never evaluated.
  const compileProbe = (pass: Failure["pass"], nodes: ReadonlyArray<Element>) => {
    const localStyles = createStyleTable();
    const ir = compileEntry(nodes, localStyles);

    if (ir === undefined) {
      failures.push({ pass, reason: "a probe of the entry does not survive JSON serialization" });

      return undefined;
    }

    return { ir, styles: localStyles };
  };

  const summary: AstSummary = { formatNodes: [], kinds: new Map(), tags: new Set(), arms: [] };
  inspectAst(ast, [], summary);

  for (const element of summary.formatNodes) {
    const probe = compileProbe("node", [element]);

    if (probe === undefined) {
      continue;
    }

    const nodeValues = emptyRecord();
    for (const sample of element.type === 2 ? NUMBER_SAMPLES : [SAMPLE_DATE]) {
      nodeValues[element.value] = sample;
      runIr("node", probe.ir, probe.styles, nodeValues);
    }
  }

  const base = emptyRecord();
  for (const [name, kind] of summary.kinds) {
    base[name] = sampleOf(kind);
  }
  for (const tag of summary.tags) {
    base[tag] = TAG_RENDERER;
  }

  runIr("branch", shippedIr, shippedStyles, base);

  for (const arm of summary.arms) {
    const last = arm.at(-1);
    const reach = reachArm(arm, locale);

    if (reach._tag === "Unreachable") {
      unreachable.push({ arm: armLabel(arm), reason: reach.reason });
      continue;
    }

    if (last === undefined) {
      continue;
    }

    const values: SampleRecord = Object.assign(emptyRecord(), base, Object.fromEntries(reach.values));

    const markedProbe = compileProbe("probe", withMarker(ast, last.select, last.key));

    if (markedProbe === undefined) {
      continue;
    }

    const probe = runIr("branch", markedProbe.ir, markedProbe.styles, values);

    if (probe === undefined) {
      continue;
    }

    // The search mirrors the runtime's selection, so another arm rendering is a sampler defect, not a dead arm.
    if (!probe.includes(MARKER)) {
      failures.push({
        pass: "probe",
        reason: `the sample for ${armLabel(arm)} rendered another arm (${describe(values)})`,
      });
      continue;
    }

    runIr("branch", shippedIr, shippedStyles, values);
    // A plural also takes a bigint: the same integer sample again as one.
    const count = reach.values.get(last.select.value);

    if (last.select.type === 6 && count !== undefined && Number.isInteger(count)) {
      values[last.select.value] = BigInt(count);
      runIr("branch", shippedIr, shippedStyles, values);
    }
  }

  return { failures, unreachable, formatted };
}

function armLabel(arm: ReadonlyArray<Step>): string {
  return arm.map((step) => `${step.select.value}:${step.key}`).join(">");
}

function sampleOf(kind: ArgKind): Value {
  switch (kind) {
    case "text":
      return "x";
    case "number":
      return 1;
    case "date":
      return SAMPLE_DATE;
    case "select":
      return NO_MATCH;
  }
}

type Reach =
  | { readonly _tag: "Reached"; readonly values: ReadonlyMap<string, string | number> }
  | { readonly _tag: "Unreachable"; readonly reason: UnreachableReason };

// The values that select every arm on the path. Arms on one argument constrain one value, so it is searched once
// against all of them: an outer `a` fixes the value an inner select on the same argument then sees.
function reachArm(arm: ReadonlyArray<Step>, locale: string): Reach {
  const values = new Map<string, string | number>();
  for (const [name, steps] of Map.groupBy(arm, (step) => step.select.value)) {
    const value = findCandidate(steps, locale);

    if (value === undefined) {
      return { _tag: "Unreachable", reason: unreachedReason(steps, locale) };
    }

    values.set(name, value);
  }

  return { _tag: "Reached", values };
}

// The first value, of each step's candidates in turn, that selects every step's arm.
function findCandidate(steps: ReadonlyArray<Step>, locale: string): string | number | undefined {
  const selectors = steps.map((step) => selector(step, locale));
  const triedOffsets = new Set<number>();

  for (const { select } of steps) {
    for (const candidate of candidates(select, triedOffsets)) {
      if (selectors.every((selects) => selects(candidate))) {
        return candidate;
      }
    }
  }

  return undefined;
}

// Values to try for one argument, as they are needed: every select key but `other` and one matching none, or every
// `=N` and each category candidate, relative to the plural's offset (swept once per distinct offset per search).
function* candidates(select: Step["select"], triedOffsets: Set<number>): Generator<string | number> {
  const keys = Object.keys(select.options);

  if (select.type === 5) {
    yield* keys.filter((key) => key !== "other");
    yield NO_MATCH;

    return;
  }

  for (const key of keys) {
    if (key.startsWith("=")) {
      yield Number(key.slice(1));
    }
  }

  if (triedOffsets.has(select.offset)) {
    return;
  }

  triedOffsets.add(select.offset);

  for (const difference of DIFFERENCES) {
    yield difference + select.offset;
  }
}

// Why no candidate selects every step on one argument.
function unreachedReason(steps: ReadonlyArray<Step>, locale: string): UnreachableReason {
  const isAbsent = steps.some(
    (step) =>
      step.select.type === 6 &&
      step.key !== "other" &&
      !step.key.startsWith("=") &&
      !pluralRules(locale, step.select.pluralType)
        .resolvedOptions()
        .pluralCategories.some((category) => category === step.key)
  );

  if (isAbsent) {
    return "category-absent";
  }

  // Complete when an `=N` arm leaves N the only value, or when only selects constrain the argument: the candidates
  // then hold a value of every class the runtime tells apart.
  const isComplete =
    steps.some((step) => step.key.startsWith("=")) || steps.every((step) => step.select.type === 5);

  return isComplete || isCategoryDisjoint(steps, locale) ? "shadowed" : "not-sampled";
}

// Plurals of one type and offset on one argument see one category per value. The candidates tried every `=N` key on
// the path, so any other value selects by its category alone; when no category of the locale selects every step's arm,
// no value does. Different types or offsets compute different categories, which this cannot compare.
function isCategoryDisjoint(steps: ReadonlyArray<Step>, locale: string): boolean {
  const plurals = steps.flatMap(({ select, key }) => (select.type === 6 ? [{ select, key }] : []));
  const [first] = plurals;

  if (
    first === undefined ||
    plurals.length !== steps.length ||
    plurals.some(
      ({ select }) => select.pluralType !== first.select.pluralType || select.offset !== first.select.offset
    )
  ) {
    return false;
  }

  return pluralRules(locale, first.select.pluralType)
    .resolvedOptions()
    .pluralCategories.every((category) =>
      plurals.some(
        ({ select, key }) => (Object.hasOwn(select.options, category) ? category : "other") !== key
      )
    );
}

// Whether the runtime selects the step's arm for a value: a select takes its key or else `other`; a plural takes
// `=value`, else the category of value minus offset (`Number(value)`, as the runtime reads numeric text; other text,
// which only an `ArgumentKindConflict` message samples, the runtime rejects), else `other`.
function selector({ select, key }: Step, locale: string): (value: string | number) => boolean {
  const picks = (chosen: string): boolean =>
    (Object.hasOwn(select.options, chosen) ? chosen : "other") === key;

  if (select.type === 5) {
    return (value) => picks(String(value));
  }

  const rules = pluralRules(locale, select.pluralType);

  return (value) =>
    Object.hasOwn(select.options, `=${value}`)
      ? key === `=${value}`
      : picks(rules.select(Number(value) - select.offset));
}

// The search asks thousands of times per message; one Intl.PluralRules per locale and type serves them all.
const PLURAL_RULES = new Map<string, Intl.PluralRules>();

/**
 * The `Intl.PluralRules` of a locale and type, one per process: the dry-format's search and the judge's plural rules
 * (plural-paths.ts) ask it thousands of times per message.
 *
 * @param locale - The locale.
 * @param type - Cardinal (`plural`) or ordinal (`selectordinal`); cardinal when undefined.
 * @returns The rules.
 */
export function pluralRules(locale: string, type: Intl.PluralRulesOptions["type"]): Intl.PluralRules {
  const id = `${locale}\u0000${type ?? "cardinal"}`;
  const existing = PLURAL_RULES.get(id);

  if (existing !== undefined) {
    return existing;
  }

  const rules = new Intl.PluralRules(locale, { type });
  PLURAL_RULES.set(id, rules);

  return rules;
}

function withMarker(ast: ReadonlyArray<Element>, target: Element, key: string): Array<Element> {
  return ast.map((element): Element => {
    if (element.type === 5 || element.type === 6) {
      const options = Object.fromEntries(
        Object.entries(element.options).map(([option, { value }]) => {
          const marked = withMarker(value, target, key);

          return [
            option,
            { value: element === target && option === key ? [literal(MARKER), ...marked] : marked },
          ];
        })
      );

      return { ...element, options };
    }

    return element.type === 8 ? { ...element, children: withMarker(element.children, target, key) } : element;
  });
}

function literal(value: string): Element {
  return { type: 0, value };
}

// The samples a failure was formatted with, for its message (tag renderers left out).
function describe(values: SampleRecord): string {
  return Object.entries(values)
    .flatMap(([name, value]) =>
      // oxlint-disable-next-line unicorn/no-instanceof-builtins -- the samples are built in this module, in this realm
      value instanceof Function
        ? []
        : [`${name}=${value instanceof Date ? value.toISOString() : String(value)}`]
    )
    .join(", ");
}
