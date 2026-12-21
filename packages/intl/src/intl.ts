// Framework-free runtime: message descriptors, the typed `t`, and formatting with source fallback.
import type { GetICUArgs } from "@schummar/icu-type-parser";

import type { Catalog } from "./catalog";
import { isLiteralSource, readCatalogEntry } from "./catalog";
import type { Format, Report } from "./format";
import { createFormat } from "./format";
import type { MessageValue, PositionalTagRenderer, RichValues } from "./icu";
import { buildTextEvaluator, EMPTY_VALUES, evalRich } from "./icu";
import type { Formats, LocaleBound, ResolvedEntry, TextEvaluator } from "./icu-cache";
import {
  assertBoundLocale,
  bindCatalog,
  englishContextOf,
  isBoundLocaleValid,
  isEnglishFallback,
  LITERAL_SOURCE,
  rememberEntry,
  rememberFast,
} from "./icu-cache";
import { hashKey, keyOf } from "./message";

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
 * `Translate` and `/ui`'s `ReadonlyTranslate` are each this call with their own `from`.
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

/**
 * Translate a message. Takes a string literal only, so the extractor sees every message; the values are typed from
 * the literal's ICU arguments. A message declared elsewhere goes through `t.from(msg(...))`. `from` stays writable, so
 * a consumer can wrap it (tracing).
 */
export type Translate = TranslateCall & {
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

/** Rich formatting for `<T>`. Not part of the app API, so every app call site stays an extractable `t("literal")`. */
export type RichFormat = <R, E = never>(
  message: MessageRef,
  values: RichValues<R>,
  elements?: ReadonlyArray<E>,
  renderTag?: PositionalTagRenderer<E, R>
) => FormatOutcome<R>;

/** Key of the rich formatter on an instance `createIntl` made (`IntlHooks`); only the package's `<T>` reads it. */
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

function resolveKey(bound: LocaleBound, key: string): ResolvedEntry | undefined {
  const hash = hashKey(key);
  const ir = readCatalogEntry(bound.catalog, hash);

  if (ir === undefined) {
    return undefined;
  }

  const isEnglish = isEnglishHash(bound, hash);
  // An English text entry stays text, so a remembered one takes the warm path; the cold path asks `isEnglishHash` again.
  const resolved: ResolvedEntry = isEnglish && typeof ir !== "string" ? { _en: true, expr: ir } : ir;

  // An English entry formats in `en`, so it is remembered under any locale without checking it; any other hit only
  // under a valid one, so an invalid locale reaches `assertBoundLocale` on every call.
  if (isEnglish || isBoundLocaleValid(bound)) {
    rememberEntry(bound, key, resolved);
  }

  return resolved;
}

// Whether the catalog compiled this wire key from the English source for want of a translation.
function isEnglishHash(bound: LocaleBound, hash: string): boolean {
  const list = bound.catalog.e;

  if (list === undefined || list.length === 0) {
    return false;
  }

  bound.english ??= new Set(list);

  return bound.english.has(hash);
}

// A text hit checks the locale as every catalog hit does, unless it is an English one, which formats in `en` (as the
// previous release formatted it). Under a valid locale, checked once per binding, no key is hashed.
function assertTextLocale(bound: LocaleBound, key: string): void {
  if (bound.localeValid !== true && !isEnglishHash(bound, hashKey(key))) {
    assertBoundLocale(bound);
  }
}

// The catalog's entry for `key`, or `undefined` when the catalog lacks it (the binding remembers a plain-text miss).
// `cached` is what the caller's own table read returned, so a structured hit is looked up once.
function catalogEntry(
  bound: LocaleBound,
  key: string,
  cached: ResolvedEntry | typeof LITERAL_SOURCE | undefined
): ResolvedEntry | undefined {
  return cached === undefined ? resolveKey(bound, key) : cached === LITERAL_SOURCE ? undefined : cached;
}

// A key the catalog lacks renders its own caller's source: plain text as is, ICU syntax raw with a report. Only a
// source that is its own key is remembered, so a `t.from` with a context never reads another caller's fallback for an
// equal key (a context's `\u0004` key passed to `t` as a source).
function sourceFallback(bound: LocaleBound, report: Report, key: string, source: string): boolean {
  if (isLiteralSource(source)) {
    if (key === source) {
      rememberEntry(bound, key, LITERAL_SOURCE);
    }

    return true;
  }

  report(new MessageNotExtracted(source), key);

  return false;
}

// What `t` and `t.from` share past the warm hit: the catalog lookup, compilation of a fast text evaluator on valid
// bindings, the source fallback and the report.
function translateMiss(
  bound: LocaleBound,
  report: Report,
  key: string,
  source: string,
  values: Readonly<Record<string, MessageValue>> | undefined
): string {
  const hit = catalogEntry(bound, key, bound.table.get(key));

  if (hit === undefined) {
    sourceFallback(bound, report, key, source);

    return source;
  }

  // A missing or wrongly typed value is the caller's bug, which the types and check rule out, and so is an invalid
  // locale: report it, then `t` throws. The report runs in the catch clause, inside no try, so a throwing onError
  // propagates. An English-fallback entry formats in `en`, so the locale is not its concern.
  try {
    if (typeof hit === "string") {
      assertTextLocale(bound, key);

      return hit;
    }

    if (isEnglishFallback(hit)) {
      const fn = buildTextEvaluator(hit.expr, englishContextOf(bound));
      rememberFast(bound, key, fn);

      return fn(values ?? EMPTY_VALUES);
    }

    assertBoundLocale(bound);
    const fn = buildTextEvaluator(hit, bound);
    rememberFast(bound, key, fn);

    return fn(values ?? EMPTY_VALUES);
  } catch (error) {
    report(error instanceof Error ? error : new Error(String(error)), key);
    throw error;
  }
}

function formatRich<R, E>(
  bound: LocaleBound,
  report: Report,
  message: MessageRef,
  values: RichValues<R>,
  elements?: ReadonlyArray<E>,
  renderTag?: PositionalTagRenderer<E, R>
): FormatOutcome<R> {
  const hit = catalogEntry(bound, message.key, bound.table.get(message.key));

  if (hit === undefined) {
    return sourceFallback(bound, report, message.key, message.source)
      ? { _tag: "Formatted", value: message.source }
      : { _tag: "NotExtracted", source: message.source };
  }

  try {
    if (typeof hit === "string") {
      assertTextLocale(bound, message.key);

      return { _tag: "Formatted", value: hit };
    }

    if (isEnglishFallback(hit)) {
      return {
        _tag: "Formatted",
        value: evalRich(hit.expr, englishContextOf(bound), values, elements, renderTag),
      };
    }

    assertBoundLocale(bound);

    return { _tag: "Formatted", value: evalRich(hit, bound, values, elements, renderTag) };
  } catch (error) {
    report(error instanceof Error ? error : new Error(String(error)), message.key);

    return { _tag: "FormatFailed", thrown: error };
  }
}

function runFastText(
  fn: TextEvaluator,
  report: Report,
  key: string,
  values: Readonly<Record<string, MessageValue>> | undefined
): string {
  try {
    return fn(values ?? EMPTY_VALUES);
  } catch (error) {
    report(error instanceof Error ? error : new Error(String(error)), key);
    throw error;
  }
}

function makeTranslate(bound: LocaleBound, report: Report): Translate {
  const { fast } = bound;
  const run = (key: string, message: string, values?: Readonly<Record<string, MessageValue>>): string => {
    const hit = fast.get(key);

    if (typeof hit === "string") {
      return hit;
    }

    if (typeof hit === "function") {
      return runFastText(hit, report, key, values);
    }

    return hit === LITERAL_SOURCE && key === message
      ? message
      : translateMiss(bound, report, key, message, values);
  };
  const translate = (message: string, values?: Readonly<Record<string, MessageValue>>): string =>
    run(message, message, values);
  const from = (descriptor: Descriptor, values?: Readonly<Record<string, MessageValue>>): string => {
    const { message, context } = descriptor;

    return run(
      context === undefined || context === "" ? message : `${context}\u0004${message}`,
      message,
      values
    );
  };

  // SAFETY: Translate's call signature and `from` only narrow the message to literals and type `values` from them; at
  // runtime they are these functions, which accept any message and values. TypeScript cannot check a generic
  // signature against a non-generic implementation.
  return Object.assign(translate, { from }) as Translate;
}

// Thin shell holding only the serializable IntlConfig fields as own enumerable properties; `t`, `format`, `[FORMAT]`
// and `[REPORT]` sit on the prototype (non-enumerable by spec, so spreads/rests/Object.assign copy only the config
// without per-instance `Object.defineProperty`), and private fields keep execution state invisible to reflection.
// Each instance owns its own lazy `t` and `format` bound to the shared immutable `LocaleBound` cache, so mutating
// methods on one instance can never affect another.
class IntlRuntime implements IntlInstance {
  readonly locale: string;
  readonly catalog: Catalog;
  readonly timeZone: string;
  readonly formats: Formats | undefined;
  readonly #bound: LocaleBound;
  readonly #report: Report;
  #t: Translate | undefined;
  #format: Format | undefined;
  #rich: RichFormat | undefined;

  constructor(
    locale: string,
    catalog: Catalog,
    timeZone: string,
    formats: Formats | undefined,
    bound: LocaleBound,
    report: Report
  ) {
    this.locale = locale;
    this.catalog = catalog;
    this.timeZone = timeZone;
    this.formats = formats;
    this.#bound = bound;
    this.#report = report;
  }

  get t(): Translate {
    this.#t ??= makeTranslate(this.#bound, this.#report);

    return this.#t;
  }

  get format(): Format {
    this.#format ??= createFormat(this.#bound, this.#report);

    return this.#format;
  }

  get [FORMAT](): RichFormat {
    if (this.#rich === undefined) {
      const bound = this.#bound;
      const report = this.#report;
      this.#rich = (message, values, elements, renderTag) =>
        formatRich(bound, report, message, values, elements, renderTag);
    }

    return this.#rich;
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
  const { locale, catalog, timeZone, formats, onError } = options;
  const bound = bindCatalog(catalog, locale, timeZone, formats);

  return new IntlRuntime(locale, catalog, timeZone, formats, bound, reporterOf(onError));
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
