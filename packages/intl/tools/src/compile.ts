// The one catalog compiler: PO text and a locale in, the runtime's compiled catalog out. A catalog import on every host
// (catalog-import.ts), `loadCatalog` and `check` all call `compileCatalog`, so dev, build, tests and scripts compile
// alike, and nothing is written to disk: the PO is the only checked-in catalog, so no task needs a generate step
// ordered first.
//
// The artifact is validated, not the parse: a plain literal statically, every other emitted entry through
// `compileMessage` (compile-message.ts), which checks it ships through JSON unchanged and dry-formats it through the
// runtime's own evaluator, so a translation that would throw at runtime fails the compile instead.
import { basename } from "node:path";

// The public types `/compile`'s declarations name come through `/core`, never an `/internal/*` subpath, which carries
// no semver promise: a consumer's declarations that infer them would name that subpath. The same `Catalog` brand, as
// `/core` and `/internal/catalog` re-export one declaration.
import type { Catalog, Formats } from "@elmeragroup/intl/core";
import type { IrEntry } from "@elmeragroup/intl/internal/catalog";
import { isLiteralSource, makeCatalog, SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";
import { resolveFormats } from "@elmeragroup/intl/internal/icu";
import { hashKey, keyOf } from "@elmeragroup/intl/internal/message";

import { createStyleTable } from "./compile-ir";
import type { UnreachableReason } from "./compile-message";
import { compileMessage } from "./compile-message";
import { isValidIcuLocale, parseIcu } from "./icu-parse";
import type { PoParseError } from "./po";
import { parsePo } from "./po";
import { readPo } from "./utf8";

/** Options of `compileCatalog`. */
export type CompileOptions = {
  /** The app's named styles (its `formats`), which the dry-format resolves as the runtime will. */
  readonly formats?: Formats | undefined;
  /**
   * The text of the PO this locale inherits from (`inherits` in `elmera-intl.json`): an entry with no translation takes
   * that PO's, formatted in this locale. Ignored for `en`, whose text is the msgids.
   */
  readonly inheritedPo?: string | undefined;
};

/** Options of `loadCatalog`. */
export type LoadOptions = {
  /** The app's named styles (its `formats`), which the dry-format resolves as the runtime will. */
  readonly formats?: Formats | undefined;
  /**
   * The `.po` file this locale inherits from (`inherits` in `elmera-intl.json`, which `loadCatalog` does not read):
   * an entry with no translation takes that file's, formatted in this locale. Not read for `en`.
   */
  readonly inherits?: string | undefined;
};

/**
 * Which step rejected an entry. `probe` is a branch sample that rendered another arm than the one it was derived for:
 * the sampler and the runtime disagree on selection (an @elmeragroup/intl defect).
 */
export type CompilePass = "po" | "parse" | "collision" | "codec" | "node" | "branch" | "probe";

/** One entry that failed to compile. */
export type CompileProblem = {
  /** `keyOf(source, context)`; empty for a problem with the file itself. */
  readonly key: string;
  readonly pass: CompilePass;
  readonly reason: string;
  /** Whether the entry compiled from the English source (no translation): its problem is the source's. */
  readonly english: boolean;
};

export type { UnreachableReason } from "./compile-message";

/** A plural or select arm the branch pass does not reach. */
export type UnreachableArm = {
  readonly locale: string;
  /** `keyOf(source, context)` of the entry. */
  readonly key: string;
  /** The arm with every arm enclosing it, outermost first: `n:one>n:other`. */
  readonly arm: string;
  readonly reason: UnreachableReason;
};

/** A compiled catalog and what the compile saw. */
export type Compiled = {
  readonly _tag: "Compiled";
  readonly catalog: Catalog;
  /** Entries compiled. */
  readonly keys: number;
  /** Entries left out because they render as their own source. */
  readonly omitted: number;
  /** Plural and select arms the branch pass does not reach, each with why. The node pass still formats their nodes. */
  readonly unreachable: ReadonlyArray<UnreachableArm>;
  /** Validation samples: dry-format calls made, and one for each plain literal validated statically without one. */
  readonly formatted: number;
};

/**
 * A catalog that does not compile: a PO it cannot read, a collision, a parse, codec or dry-format failure, or a branch
 * sample that rendered another arm.
 */
export class CatalogCompileError extends Error {
  /** The error's tag. */
  readonly _tag = "CatalogCompileError" as const;
  /** The locale compiled for. */
  readonly locale: string;
  /** Every failing entry. */
  readonly problems: ReadonlyArray<CompileProblem>;

  /**
   * List the problems.
   *
   * @param locale - The locale compiled for.
   * @param problems - Every failing entry.
   */
  constructor(locale: string, problems: ReadonlyArray<CompileProblem>) {
    super(
      `elmera-intl: the ${locale} catalog does not compile (${problems.length} problem${problems.length === 1 ? "" : "s"}):\n${problems
        .map((problem) => `  [${problem.pass}] ${JSON.stringify(problem.key)}: ${problem.reason}`)
        .join("\n")}`
    );
    this.locale = locale;
    this.problems = problems;
  }
}

/**
 * Compile a PO catalog for one locale. `en` compiles every msgid. Another locale compiles each translation, its own or,
 * for an entry it leaves untranslated, the one in `inheritedPo`, and formats both in the locale. An entry
 * neither translates compiles its English source marked English (it formats in `en`), so each locale's catalog is
 * complete. An entry that renders as its own source is left out, by the runtime's `isLiteralSource`.
 *
 * @param po - The PO file's text.
 * @param locale - The locale to compile for.
 * @param options - The app's `formats`, and the PO the locale inherits from.
 * @returns The catalog, or every problem found.
 */
export function compileCatalog(
  po: string,
  locale: string,
  options: CompileOptions = {}
): Compiled | CatalogCompileError {
  const parsed = parsePo(po);

  if (parsed._tag === "PoParseError") {
    return new CatalogCompileError(locale, [{ key: "", pass: "po", reason: parsed.reason, english: false }]);
  }

  const inherited = inheritedTranslations(locale === SOURCE_LOCALE ? undefined : options.inheritedPo);

  if (inherited._tag === "PoParseError") {
    const reason = `the PO it inherits from: ${inherited.reason}`;

    return new CatalogCompileError(locale, [{ key: "", pass: "po", reason, english: false }]);
  }

  const problems: Array<CompileProblem> = [];
  const owners = new Map<string, string>();
  const entries: Array<readonly [string, IrEntry]> = [];
  const english: Array<string> = [];
  const unreachable: Array<UnreachableArm> = [];
  const styleTable = createStyleTable();
  const resolvedFormats = resolveFormats(options.formats);
  const localeValid = isValidIcuLocale(locale);
  let omitted = 0;
  let formatted = 0;
  for (const entry of parsed.file.entries) {
    const key = keyOf(entry.source, entry.context);
    const hash = hashKey(key);
    const owner = owners.get(hash);

    if (owner !== undefined) {
      problems.push({
        key,
        pass: "collision",
        reason: `wire key ${hash} is also ${JSON.stringify(owner)}'s; give one of them a context`,
        english: false,
      });
      continue;
    }

    owners.set(hash, key);
    const taken = entry.translation === "" ? inherited.translations.get(key) : undefined;
    const translation = taken ?? entry.translation;
    const isEnglish = locale !== SOURCE_LOCALE && translation === "";
    const text = locale === SOURCE_LOCALE || isEnglish ? entry.source : translation;
    const formatLocale = isEnglish ? SOURCE_LOCALE : locale;
    // A well-formed literal (no ICU syntax) in a locale ICU accepts parses to itself, ships through JSON as it is and
    // formats once with no failure or arm, so it skips the parse. An English fallback's is its source, left out.
    if ((isEnglish || localeValid) && isLiteralSource(text) && text.isWellFormed()) {
      formatted += 1;

      if (text === entry.source) {
        omitted += 1;
      } else {
        entries.push([hash, text]);
      }

      continue;
    }
    const problem = (pass: CompilePass, reason: string) => {
      problems.push({
        key,
        pass,
        reason: taken === undefined ? reason : `${reason} (in the translation it inherits)`,
        english: isEnglish || locale === SOURCE_LOCALE,
      });
    };
    const ast = parseIcu(text, formatLocale);

    if (ast._tag === "IcuSyntaxError") {
      problem("parse", ast.reason);
      continue;
    }

    const message = compileMessage(ast.ast, formatLocale, resolvedFormats, styleTable);
    formatted += message.formatted;
    // One problem per entry: its other samples usually fail for the same option.
    const [failure] = message.failures;

    if (failure !== undefined) {
      problem(failure.pass, failure.reason);
    }

    const shippedIr = message.ir;

    if (shippedIr === undefined) {
      continue;
    }

    unreachable.push(...message.unreachable.map(({ arm, reason }) => ({ locale, key, arm, reason })));

    if (shippedIr === entry.source && isLiteralSource(entry.source)) {
      omitted += 1;
      continue;
    }

    entries.push([hash, shippedIr]);

    if (isEnglish) {
      english.push(hash);
    }
  }

  if (problems.length > 0) {
    return new CatalogCompileError(locale, problems);
  }

  return {
    _tag: "Compiled",
    catalog: makeCatalog(entries, english, styleTable),
    keys: owners.size,
    omitted,
    unreachable,
    formatted,
  };
}

// The translations a locale inherits, by key: none without a PO to inherit from. An entry that PO leaves untranslated is
// none either.
function inheritedTranslations(
  po: string | undefined
): { readonly _tag: "Inherited"; readonly translations: ReadonlyMap<string, string> } | PoParseError {
  if (po === undefined) {
    return { _tag: "Inherited", translations: new Map() };
  }

  const parsed = parsePo(po);

  return parsed._tag === "PoParseError"
    ? parsed
    : {
        _tag: "Inherited",
        translations: new Map(
          parsed.file.entries.flatMap(({ source, context, translation }) =>
            translation === "" ? [] : [[keyOf(source, context), translation] as const]
          )
        ),
      };
}

/**
 * Compile a PO file from disk, for Node scripts and tests: the floor that needs no bundler. A server hands the result
 * to the client through the provider's props like any catalog.
 *
 * @param path - The `.po` file.
 * @param locale - The locale to compile for; defaults to the file's basename (`no.po` is `no`). Pass `en` for the
 *   source catalog.
 * @param options - The app's `formats`, and the `.po` file the locale inherits from: `elmera-intl.json` is not read, so
 *   pass both as it names them.
 * @returns The catalog, or why the file does not compile (it or the inherited one unreadable included: bytes that are
 *   not UTF-8 too).
 */
export function loadCatalog(
  path: string,
  locale: string = basename(path, ".po"),
  options: LoadOptions = {}
): Compiled | CatalogCompileError {
  const own = readPo(path);

  if (own._tag !== "Read") {
    return new CatalogCompileError(locale, [{ key: "", pass: "po", reason: own.reason, english: false }]);
  }

  if (options.inherits === undefined || locale === SOURCE_LOCALE) {
    return compileCatalog(own.text, locale, { formats: options.formats });
  }

  const inherited = readPo(options.inherits);

  if (inherited._tag !== "Read") {
    const reason = `the PO it inherits from: ${inherited.reason}`;

    return new CatalogCompileError(locale, [{ key: "", pass: "po", reason, english: false }]);
  }

  return compileCatalog(own.text, locale, { formats: options.formats, inheritedPo: inherited.text });
}
