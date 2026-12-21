// One message compiled as it ships and dry-formatted through the runtime's own evaluator: the per-entry step of
// `compileCatalog` (compile.ts), and of `check`'s judge of one translation (catalog-check.ts). A leaf: no Effect runtime
// and nothing of `check`, since every catalog import on every host loads it.
//
// The artifact is validated, not the parse: the emitted entry and its styles go through JSON as they ship and are
// dry-formatted through `formatEntry` (node pass, then branch pass), so a message that would throw at runtime fails
// here instead.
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

// Collect format nodes, argument kinds, tag names and selector arms in a single recursive walk over the AST.
function inspectAst(ast: ReadonlyArray<Element>, path: ReadonlyArray<Step>, summary: AstSummary): void {
  for (let i = 0; i < ast.length; i += 1) {
    const element = ast[i];
    if (element === undefined) {
      continue;
    }

    switch (element.type) {
      case 1:
        if (!summary.kinds.has(element.value)) {
          summary.kinds.set(element.value, "text");
        }
        break;
      case 2:
        summary.formatNodes.push(element);
        summary.kinds.set(element.value, "number");
        break;
      case 3:
      case 4:
        summary.formatNodes.push(element);
        summary.kinds.set(element.value, "date");
        break;
      case 5: {
        if (!summary.kinds.has(element.value)) {
          summary.kinds.set(element.value, "select");
        }
        for (const [key, option] of Object.entries(element.options)) {
          const here = [...path, { select: element, key }];
          summary.arms.push(here);
          inspectAst(option.value, here, summary);
        }
        break;
      }
      case 6: {
        summary.kinds.set(element.value, "number");
        for (const [key, option] of Object.entries(element.options)) {
          const here = [...path, { select: element, key }];
          summary.arms.push(here);
          inspectAst(option.value, here, summary);
        }
        break;
      }
      case 8:
        summary.tags.add(element.value);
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
 * @param shippedIr - The JSON-round-tripped compiled IR entry.
 * @param shippedStyles - The JSON-round-tripped style table referenced by `shippedIr`.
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

  const summary: AstSummary = {
    formatNodes: [],
    kinds: new Map(),
    tags: new Set(),
    arms: [],
  };
  inspectAst(ast, [], summary);

  for (let i = 0; i < summary.formatNodes.length; i += 1) {
    const element = summary.formatNodes[i];
    if (element === undefined) {
      continue;
    }

    const probe = compileProbe("node", [element]);
    if (probe === undefined) {
      continue;
    }

    const nodeValues = emptyRecord();
    if (element.type === 2) {
      for (let s = 0; s < NUMBER_SAMPLES.length; s += 1) {
        const sample = NUMBER_SAMPLES[s];
        if (sample !== undefined) {
          nodeValues[element.value] = sample;
          runIr("node", probe.ir, probe.styles, nodeValues);
        }
      }
    } else {
      nodeValues[element.value] = SAMPLE_DATE;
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

  for (let i = 0; i < summary.arms.length; i += 1) {
    const arm = summary.arms[i];
    if (arm === undefined) {
      continue;
    }

    const last = arm.at(-1);
    const reach = reachArm(arm, locale);

    if (reach._tag === "Unreachable") {
      const label = arm.map((step) => `${step.select.value}:${step.key}`).join(">");
      unreachable.push({ arm: label, reason: reach.reason });
      continue;
    }

    if (last === undefined) {
      continue;
    }

    const values = Object.assign(emptyRecord(), base);
    for (const [name, value] of reach.values) {
      values[name] = value;
    }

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
      const label = arm.map((step) => `${step.select.value}:${step.key}`).join(">");
      failures.push({
        pass: "probe",
        reason: `the sample for ${label} rendered another arm (${describe(values)})`,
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

  if (arm.length === 1) {
    const step = arm[0];
    if (step !== undefined) {
      const value = findSingleStepCandidate(step, locale);
      if (value === undefined) {
        return { _tag: "Unreachable", reason: unreachedReason(arm, locale) };
      }
      values.set(step.select.value, value);
    }

    return { _tag: "Reached", values };
  }

  for (const [name, steps] of Map.groupBy(arm, (step) => step.select.value)) {
    const value = findCandidate(steps, locale);

    if (value === undefined) {
      return { _tag: "Unreachable", reason: unreachedReason(steps, locale) };
    }

    values.set(name, value);
  }

  return { _tag: "Reached", values };
}

// Fast lazy candidate search for a single unnested plural or select step: tries exact keys, then `DIFFERENCES` in
// order without allocating a 2,028-element candidate array or Set.
function findSingleStepCandidate(step: Step, locale: string): string | number | undefined {
  const { select, key } = step;

  if (select.type === 5) {
    for (const optionKey of Object.keys(select.options)) {
      if (optionKey !== "other" && selects(step, optionKey, locale)) {
        return optionKey;
      }
    }

    return selects(step, NO_MATCH, locale) ? NO_MATCH : undefined;
  }

  const { options, offset } = select;
  for (const optionKey of Object.keys(options)) {
    if (optionKey.startsWith("=")) {
      const exact = Number(optionKey.slice(1));
      if (selects(step, exact, locale)) {
        return exact;
      }
    }
  }

  const rules = pluralRules(locale, select.pluralType);
  for (let i = 0; i < DIFFERENCES.length; i += 1) {
    const diff = DIFFERENCES[i];
    if (diff === undefined) {
      continue;
    }
    const candidate = diff + offset;
    if (Object.hasOwn(options, `=${candidate}`)) {
      if (key === `=${candidate}`) {
        return candidate;
      }
      continue;
    }
    const category = rules.select(diff);
    if ((Object.hasOwn(options, category) ? category : "other") === key) {
      return candidate;
    }
  }

  return undefined;
}

function findStepCandidate(
  step: Step,
  matchesAll: (candidate: string | number) => boolean
): string | number | undefined {
  const { select } = step;
  const keys = Object.keys(select.options);

  if (select.type === 5) {
    for (let k = 0; k < keys.length; k += 1) {
      const optionKey = keys[k];
      if (optionKey !== undefined && optionKey !== "other" && matchesAll(optionKey)) {
        return optionKey;
      }
    }

    return matchesAll(NO_MATCH) ? NO_MATCH : undefined;
  }

  for (let k = 0; k < keys.length; k += 1) {
    const optionKey = keys[k];
    if (optionKey?.startsWith("=") === true) {
      const exact = Number(optionKey.slice(1));
      if (matchesAll(exact)) {
        return exact;
      }
    }
  }

  const { offset } = select;
  for (let i = 0; i < DIFFERENCES.length; i += 1) {
    const diff = DIFFERENCES[i];
    if (diff === undefined) {
      continue;
    }
    const candidate = diff + offset;
    if (matchesAll(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

// Lazy candidate search for multiple steps constraining one argument: visits candidates in the exact same first-seen
// order as the eager candidate list, stopping at the first value that satisfies every step.
function findCandidate(steps: ReadonlyArray<Step>, locale: string): string | number | undefined {
  const matchesAll = (candidate: string | number): boolean => {
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      if (step !== undefined && !selects(step, candidate, locale)) {
        return false;
      }
    }

    return true;
  };

  for (let s = 0; s < steps.length; s += 1) {
    const step = steps[s];
    if (step === undefined) {
      continue;
    }
    const found = findStepCandidate(step, matchesAll);
    if (found !== undefined) {
      return found;
    }
  }

  return undefined;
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

// Whether the runtime selects the step's arm for `value`: a select takes its key or else `other`; a plural takes
// `=value`, else the category of value minus offset (`Number(value)`, as the runtime reads numeric text; other text,
// which only an `ArgumentKindConflict` message samples, the runtime rejects), else `other`.
function selects({ select, key }: Step, value: string | number, locale: string): boolean {
  if (select.type === 5) {
    const chosen = Object.hasOwn(select.options, String(value)) ? String(value) : "other";

    return chosen === key;
  }

  if (Object.hasOwn(select.options, `=${value}`)) {
    return key === `=${value}`;
  }

  const category = pluralRules(locale, select.pluralType).select(Number(value) - select.offset);

  return (Object.hasOwn(select.options, category) ? category : "other") === key;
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
