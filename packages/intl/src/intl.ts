// Framework-free runtime: message descriptors, the typed `t`, and formatting with source fallback.
import type { GetICUArgs } from "@schummar/icu-type-parser";

import type { BoundEntry, LocaleBound } from "./binding";
import { bindCatalog, lookUp, rememberEntry } from "./binding";
import type { Catalog } from "./catalog";
import { isLiteralSource } from "./catalog";
import type { Format, Report } from "./format";
import { createFormat } from "./format";
import type { MessageValue, PositionalTagRenderer, RichValues } from "./icu";
import { EMPTY_VALUES, evalParts, evalRich, evalText } from "./icu";
import type { Formats } from "./icu-cache";
import { keyOf } from "./message";

export type { Catalog } from "./catalog";
export type { Format, RelativeTimeOptions } from "./format";
export type { MessageValue, RichValues } from "./icu";
export type { Formats } from "./icu-cache";

/**
 * What an `IntlInstance` is built from. Serializable, so a server can hand it to a client provider. A field takes
 * next-intl's name where it means what next-intl's does (`locale`, `timeZone`, `formats`), so an app moving off
 * next-intl passes the same value under the same name.
 */
export type IntlConfig = {
  /** Opaque locale id, passed to `Intl` as is. */
  readonly locale: string;
  /** The compiled catalog for `locale` (a `*.po` import, or `loadCatalog` from `@elmeragroup/intl/compile`). */
  readonly catalog: Catalog;
  /** IANA zone every date and time formats in, so server and client agree. */
  readonly timeZone: string;
  /** Named styles messages refer to (`{d, date, short}`), with next-intl's shape and meaning. */
  readonly formats?: Formats;
};

declare const DESCRIPTOR: unique symbol;

/**
 * The brand that marks a `Descriptor` as `msg()`'s. Its key is a symbol only this package declares, so no value outside
 * `msg()` has it: a hand-made object is not a descriptor. A type and never a value: no descriptor holds it at runtime.
 */
export type DescriptorBrand = { readonly [DESCRIPTOR]: true };

/**
 * A message declared away from where it is translated. Only `msg()` makes one, so its text was extracted.
 *
 * @template M - The English ICU source as a literal type, which types `t.from`'s values; `string` when widened.
 */
export type Descriptor<M extends string = string> = {
  /** The English ICU source. */
  readonly message: M;
  /** The disambiguating context, when the source alone is ambiguous. */
  readonly context: string | undefined;
  /**
   * Type-only: `msg()`'s brand (`DescriptorBrand`), which no descriptor holds at runtime. A string key holds it, not the
   * brand's symbol: a consumer's declarations that infer a spread of a descriptor (`{ ...msg("Hi"), id: 1 }`) name it
   * through `/core`, where a symbol only a private chunk declares could not be named (TS4023). `~` first, as Standard
   * Schema's `~standard`: it sorts last and no app field takes the name.
   */
  readonly "~descriptor": DescriptorBrand;
};

/** Options of `msg()`. */
export type MessageOptions = {
  /** Disambiguates equal sources with different meanings (`"verb"` for the action "Open"). */
  readonly context?: string;
};

// next-intl's argument types: a plain `{x}` takes text only, so a number or date always names its format.
type IcuTypes = { ICUArgument: string; ICUNumberArgument: number | bigint; ICUDateArgument: Date };
type LooseValues = Readonly<Record<string, MessageValue>>;
// A union of messages (`t.from(STATUS[status])`) needs every member's arguments: any member may be the one shown.
type ArgsOfEach<M extends string> = M extends string ? (args: GetICUArgs<M, IcuTypes>) => void : never;
type Args<M extends string> =
  ArgsOfEach<M> extends (args: infer A) => void ? { [K in keyof A]: A[K] } : never;
type ValuesParam<V> = keyof V extends never ? [] : [values: V];
// A widened descriptor's message is unknown, so its values are untyped and optional.
type FromValues<M extends string> = string extends M ? [values?: LooseValues] : ValuesParam<Args<M>>;

/**
 * `t`'s call: a string literal only, so the extractor sees every message, with the values typed from its ICU arguments.
 * `Translate` and `/ui`'s `ReadonlyTranslate` are each this call with their own `from` and `rich`.
 */
export type TranslateCall = <const M extends string>(
  message: string extends M ? never : M,
  ...values: ValuesParam<Args<M>>
) => string;

// `from` as a method, so the property keeps a method's bivariant parameters (a consumer's decorator typed for its own
// branded descriptor is assignable to it, as on every release before `TranslateFrom` had a name).
type TranslateFromMethod = {
  /**
   * Translate a `msg()` descriptor.
   *
   * @template M - The descriptor's message; its ICU arguments type the values.
   * @param descriptor - The descriptor `msg()` made.
   * @param values - The message's argument values.
   * @returns The translated text, or the source when no valid translation exists.
   */
  from<const M extends string>(descriptor: Descriptor<M>, ...values: FromValues<M>): string;
};

// The method's own type: an interface extends a named type only.
type TranslateFromSignature = TranslateFromMethod["from"];

/**
 * `t.from`: translate a `msg()` descriptor. An interface of its own, so a consumer's declarations that infer `t.from`,
 * or a type built from it (`Object.assign(t.from, …)`), name it instead of expanding its generic signature, whose
 * values' types cannot be serialized (TS5088). An alias would not hold: an indexed access resolves to the method's type
 * and loses the name, and an intersection flattens into the type built from it.
 */
// oxlint-disable-next-line typescript/consistent-type-definitions, typescript/no-empty-object-type -- a named, never-expanded declaration name for consumers' emit: an alias loses the name (see above)
export interface TranslateFrom extends TranslateFromSignature {}

// The names of a message's tags, read off its closing tags: every tag has one, and a self-closing `<br/>`, a bare `<`
// and quoted markup (`'<b>'`) have none, as in the ICU parser. A quote starts at an apostrophe before `<`, `>`, `{` or
// `}` and ends at the next lone one; `''` is an apostrophe, inside a quote too. Each quote leaves its apostrophe behind,
// so the text on its two sides never joins into a tag. (Not read: `'#`, a quote in a plural's arm alone.)
type AfterQuote<M extends string> = M extends `${string}'${infer Rest}`
  ? Rest extends `'${infer After}`
    ? AfterQuote<After>
    : Rest
  : "";
type Unquoted<M extends string, Out extends string = ""> = M extends `${infer Before}'${infer Rest}`
  ? Rest extends `'${infer After}`
    ? Unquoted<After, `${Out}${Before}'`>
    : Rest extends `${"<" | ">" | "{" | "}"}${string}`
      ? Unquoted<AfterQuote<Rest>, `${Out}${Before}'`>
      : Unquoted<Rest, `${Out}${Before}'`>
  : `${Out}${M}`;
type ClosedTags<M extends string> = M extends `${string}</${infer Name}>${infer Rest}`
  ? Name | ClosedTags<Rest>
  : never;
// A tag's renderer. What it is given and what it returns are parts of the same kind, since a translation may nest one
// tag in another.
type TagRenderer<R> = (chunks: ReadonlyArray<string | R>) => string | R | ReadonlyArray<string | R>;
type RichArgs<M extends string, R> = Args<M> & {
  readonly [Tag in ClosedTags<Unquoted<M>>]: TagRenderer<R>;
};
// No literal takes the first branch (`message` is `never` there). It is where the compiler infers `R` from: it infers to
// both branches of a conditional type, and cannot infer through a mapped type keyed by the message's tags.
type RichParam<M extends string, R> = string extends M
  ? [values: Readonly<Record<string, TagRenderer<R>>>]
  : ValuesParam<RichArgs<M, R>>;

/**
 * `t.rich`: translate a message with tags, one renderer per tag name, for a caller without React (`<T>` is React's).
 * It takes a string literal only, as `t` does. It returns the message's parts in order: its text, and what each
 * renderer made of the parts inside its tag. A list a renderer returns joins the parts, one level deep, so a tag
 * around other tags can restyle each of them. `R`, the caller's own part, is inferred from a renderer whose `chunks`
 * is annotated or from the type the result is assigned to; without either, a renderer returns text.
 */
export type TranslateRich = <const M extends string, R = never>(
  message: string extends M ? never : M,
  ...values: RichParam<M, R>
) => ReadonlyArray<string | R>;

/**
 * Translate a message. Takes a string literal only, so the extractor sees every message; the values are typed from
 * the literal's ICU arguments. A message with tags goes through `t.rich`, one declared elsewhere through
 * `t.from(msg(...))`. `from` stays writable, so a consumer can wrap it (tracing).
 */
export type Translate = TranslateCall & {
  /** Translate a message with tags into its parts (`TranslateRich`). */
  readonly rich: TranslateRich;
  /** Translate a `msg()` descriptor (`TranslateFrom`). */
  from: TranslateFrom;
};

/** A message as `<T>` and `t` hand it to the formatter. */
export type MessageRef = {
  /** `keyOf(source, context)`: the catalog lookup and the key errors are reported under. */
  readonly key: string;
  /** The English source: what a key missing from the catalog renders, when it is plain text. */
  readonly source: string;
};

/**
 * A message from its English source.
 *
 * @param source - The ICU source.
 * @param context - Its context.
 * @returns The reference.
 */
export function sourceMessage(source: string, context: string | undefined): MessageRef {
  return { key: keyOf(source, context), source };
}

/** What formatting a message produced. */
export type FormatOutcome<R> =
  | { readonly _tag: "Formatted"; readonly value: string | R | Array<string | R> }
  /** The catalog has no entry for a structured source. Already reported; the caller renders the raw source or its children. */
  | { readonly _tag: "NotExtracted"; readonly source: string }
  /**
   * The message failed to format (a missing or wrongly typed value). Already reported; `t` throws `thrown`, the value
   * the formatter threw, and `<T>` renders its children.
   */
  | { readonly _tag: "FormatFailed"; readonly thrown: unknown };

/**
 * Key of the rich formatter on an instance `createIntl` made (`IntlHooks`); only the package's `<T>` calls it, so every
 * app call site stays an extractable `t("literal")`.
 */
export const FORMAT: unique symbol = Symbol("elmera.intl.format");

/** Key of the error reporter (`onError`, or the default) on an instance `createIntl` made (`IntlHooks`). */
export const REPORT: unique symbol = Symbol("elmera.intl.report");

/** One locale's translator. */
export type IntlInstance = IntlConfig & {
  /** The typed translate function. */
  readonly t: Translate;
  /** Formats dates, numbers, relative times and lists in `locale` and `timeZone`, as next-intl's formatter. */
  readonly format: Format;
};

/**
 * An instance as `createIntl` makes it: with the rich formatter and the reporter only the package's `<T>` reads
 * (src/resolve.tsx). Kept off `IntlInstance` and out of every public declaration: their keys are unique symbols only a
 * private chunk declares, so a consumer's declarations that infer a spread of an instance could not name them
 * (TS4023, test/public-surface.test.ts). The class's own type, nominal by its private fields: a copy of an instance (a
 * spread, a rest), which at runtime holds only the config, never `t`, `format` or the hooks on the prototype, is not
 * one, so a host that hands `<T>` a copy fails its type-check instead of `<T>` failing at render.
 */
export type IntlHooks = IntlRuntime;

/** Options of `createIntl`. */
export type CreateIntlOptions = IntlConfig & {
  /**
   * Called with the message's key when a message fails to format (a caller bug the types and `check` rule out: `t`
   * then throws, and `<T>` renders its children), when a `<T>` cannot render translated (it renders its children), or
   * when a message is missing from the catalog though it has ICU syntax (it renders raw: not extracted yet), and
   * with the method (`format.dateTime`) when a `format` call fails (next-intl's fallback renders instead). It receives
   * every report and replaces the default, which writes each distinct problem once to `console.error`, in every
   * environment.
   */
  readonly onError?: (error: Error, key: string) => void;
};

// Each (key, message) pair the default has logged in this loaded copy of the runtime, so a problem a page or request
// hits on every render logs once. Cleared at REPORTED_LIMIT, which bounds the memory a long-lived server keeps: past
// it a pair may log again.
const reported = new Set<string>();
const REPORTED_LIMIT = 1000;

/**
 * The default for a report with no `onError`: `console.error("@elmeragroup/intl:", JSON.stringify(key), error)`, once
 * per key and message. The key is never the first argument, which a console reads as a format string (`%d` in a
 * source). It never changes what renders or what throws: whatever it throws itself is dropped.
 *
 * @param error - The reported error, passed as is so its stack shows.
 * @param key - The message's key, or the formatter method (`format.dateTime`).
 */
export function reportToConsole(error: Error, key: string): void {
  try {
    const identity = JSON.stringify([key, error.message]);

    if (reported.has(identity)) {
      return;
    }

    if (reported.size >= REPORTED_LIMIT) {
      reported.clear();
    }

    // Before the call, so a console that throws is not called again for this pair.
    reported.add(identity);
    console.error("@elmeragroup/intl:", JSON.stringify(key), error);
  } catch {
    // Dropped: a throwing console, an error whose `message` getter throws, or a cause whose inspection throws must not
    // change the fallback or the error the caller sees.
  }
}

/**
 * Declare a message for later translation with `t.from`. The text must be a literal (the extractor reads it here).
 *
 * @param message - The English ICU source, as a string literal.
 * @param options - `{ context }` as an object literal with a literal context.
 * @returns The descriptor.
 */
export function msg<const M extends string>(
  message: string extends M ? never : M,
  options?: MessageOptions
): Descriptor<M> {
  // A plain object of two strings: React Flight passes it from a Server to a Client Component only without symbol keys.
  const descriptor: Omit<Descriptor<M>, "~descriptor"> = { message, context: options?.context };

  // SAFETY: Descriptor's brand is type-only, keyed by a declared-only symbol, so no runtime value carries it. msg() is
  // the only constructor, which is what the brand promises: every descriptor's text sits in a literal the extractor read.
  return descriptor as Descriptor<M>;
}

/**
 * A key the catalog lacks, for a source with ICU syntax: the runtime has no parser, so the message renders raw until
 * `elmera-intl extract` (the dev watcher, about a second after a save) adds it and the catalog recompiles.
 */
export class MessageNotExtracted extends Error {
  /** The error's tag. */
  readonly _tag = "MessageNotExtracted" as const;
  /** The English ICU source. */
  readonly source: string;

  /**
   * Name the source.
   *
   * @param source - The English ICU source.
   */
  constructor(source: string) {
    super(`not extracted yet: ${JSON.stringify(source)}; run \`elmera-intl extract\``);
    this.source = source;
  }
}

// A missing or wrongly typed value is the caller's bug, which the types and check rule out, and so is an invalid locale.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- what a formatter or an app's tag renderer threw, which may be anything
function reportFailure(report: Report, key: string, error: unknown): void {
  report(error instanceof Error ? error : new Error(String(error)), key);
}

// A key the catalog lacks renders its own caller's source: plain text as is, ICU syntax raw with a report. Whether it is
// plain text. Remembered only for a key that is its source and holds no context separator, so a `t.from` with a context
// never reads another caller's fallback for an equal key (a context's `\u0004` key passed to `t` as a source).
function isPlainSource(bound: LocaleBound, report: Report, key: string, source: string): boolean {
  if (isLiteralSource(source)) {
    if (key === source && !key.includes("\u0004")) {
      rememberEntry(bound, key, source);
    }

    return true;
  }

  report(new MessageNotExtracted(source), key);

  return false;
}

// Renders a catalog entry, or a source not extracted yet, as text for `t`.
const asText = (hit: BoundEntry, values: RichValues<string>): string =>
  typeof hit === "string" ? hit : evalText(hit, values);

// Renders one as parts for `t.rich`, always a list.
const asParts = <R>(hit: BoundEntry, values: RichValues<R>): ReadonlyArray<string | R> =>
  typeof hit === "string" ? [hit] : evalParts(hit, values);

// Translates a key through `render`: `entry` is what the caller's own table read returned. A failure is reported, then
// thrown; a source not extracted yet renders raw.
function translateEntry<V, Out>(
  bound: LocaleBound,
  report: Report,
  key: string,
  source: string,
  entry: BoundEntry | undefined,
  values: V,
  render: (hit: BoundEntry, values: V) => Out
): Out {
  // The reports run in the catch clause and after it, inside no try, so a throwing onError propagates.
  try {
    const hit = entry ?? lookUp(bound, key);

    if (hit !== undefined) {
      return render(hit, values);
    }
  } catch (error) {
    reportFailure(report, key, error);
    throw error;
  }

  isPlainSource(bound, report, key, source);

  return render(source, values);
}

function makeTranslate(bound: LocaleBound, report: Report): Translate {
  const { table } = bound;
  // Small enough to inline into `t` and `t.from`: text is a table read, and only an entry with syntax goes further.
  const run = (key: string, source: string, values: LooseValues | undefined): string => {
    const entry = table.get(key);

    return typeof entry === "string"
      ? entry
      : translateEntry(bound, report, key, source, entry, values ?? EMPTY_VALUES, asText);
  };
  const translate = (message: string, values?: LooseValues): string => run(message, message, values);
  const from = (descriptor: Descriptor, values?: LooseValues): string =>
    run(keyOf(descriptor.message, descriptor.context), descriptor.message, values);
  const rich = <R>(message: string, values?: RichValues<R>): ReadonlyArray<string | R> =>
    translateEntry(bound, report, message, message, table.get(message), values ?? EMPTY_VALUES, asParts<R>);

  // SAFETY: Translate's call signature, `from` and `rich` only narrow the message to literals and type `values` from
  // them; at runtime they are these functions, which accept any message and values. TypeScript cannot check a generic
  // signature against a non-generic implementation.
  return Object.assign(translate, { from, rich }) as Translate;
}

// Thin shell holding only the serializable IntlConfig fields as own enumerable properties; `t`, `format`, `[FORMAT]`
// and `[REPORT]` sit on the prototype (non-enumerable by spec, so spreads/rests/Object.assign copy only the config
// without per-instance `Object.defineProperty`), and private fields keep execution state invisible to reflection.
// Each instance owns its own lazy `t` and `format` bound to the shared `LocaleBound`, so mutating methods on one
// instance can never affect another.
class IntlRuntime implements IntlInstance {
  readonly locale: string;
  readonly catalog: Catalog;
  readonly timeZone: string;
  readonly formats: Formats | undefined;
  readonly #bound: LocaleBound;
  readonly #report: Report;
  #t: Translate | undefined;
  #format: Format | undefined;

  constructor({ locale, catalog, timeZone, formats, onError }: CreateIntlOptions) {
    this.locale = locale;
    this.catalog = catalog;
    this.timeZone = timeZone;
    this.formats = formats;
    this.#bound = bindCatalog(catalog, locale, timeZone, formats);
    this.#report = reporterOf(onError);
  }

  get t(): Translate {
    return (this.#t ??= makeTranslate(this.#bound, this.#report));
  }

  get format(): Format {
    return (this.#format ??= createFormat(this.#bound, this.#report));
  }

  [FORMAT]<R, E = never>(
    message: MessageRef,
    values: RichValues<R>,
    elements?: ReadonlyArray<E>,
    renderTag?: PositionalTagRenderer<E, R>
  ): FormatOutcome<R> {
    const { key, source } = message;
    const bound = this.#bound;
    const report = this.#report;

    try {
      const entry = bound.table.get(key) ?? lookUp(bound, key);

      if (entry !== undefined) {
        return {
          _tag: "Formatted",
          value: typeof entry === "string" ? entry : evalRich(entry, values, elements, renderTag),
        };
      }
    } catch (error) {
      reportFailure(report, key, error);

      return { _tag: "FormatFailed", thrown: error };
    }

    return isPlainSource(bound, report, key, source)
      ? { _tag: "Formatted", value: source }
      : { _tag: "NotExtracted", source };
  }

  get [REPORT](): Report {
    return this.#report;
  }
}

// By truthiness, as the previous release reported: a JavaScript app passes `onError: enabled ? report : null` (or
// `false`), which gets the default as an absent handler does, not a TypeError in place of the fallback.
function reporterOf(onError: Report | undefined): Report {
  if (onError) {
    return onError;
  }

  return reportToConsole;
}

/**
 * `createIntl` as the package's `<T>` hosts call it: the same function, typed with the hooks only `<T>` reads
 * (`IntlHooks`), so a host that renders `<T>` keeps them in its types end to end and never asserts them back.
 *
 * @param options - Locale, catalog, time zone, named styles and an optional error callback (with none, each distinct
 *   problem is written once to `console.error`).
 * @returns The translator, with the hooks.
 * @throws When the catalog comes from another catalog version (mismatched packages: a defect).
 */
export function createIntlHooks(options: CreateIntlOptions): IntlHooks {
  return new IntlRuntime(options);
}

// `createIntlHooks` itself, widened by its declared type to the public `IntlInstance`: no wrapper at runtime.
/**
 * Create a translator for one locale and compiled catalog. It never parses ICU: each message formats from its catalog
 * entry, in `locale`, or in `en` for an entry compiled from the source for want of a translation. A key the catalog
 * lacks renders its plain source as is; dates and times format in `timeZone`, named styles resolve through `formats`.
 *
 * @param options - Locale, catalog, time zone, named styles and an optional error callback (with none, each distinct
 *   problem is written once to `console.error`).
 * @returns The translator.
 * @throws When the catalog comes from another catalog version (mismatched packages: a defect).
 */
export const createIntl: (options: CreateIntlOptions) => IntlInstance = createIntlHooks;
