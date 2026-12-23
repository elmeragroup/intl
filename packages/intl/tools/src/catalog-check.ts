// What `check` finds, decided from what it read: the scanned sources and each locale's PO. Pure: the reads are
// `commands.ts`'s, so `check` judges a project the same way whatever the file system is.
import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";
import type { Formats, ResolvedFormats } from "@elmeragroup/intl/internal/icu";
import { hashKey, keyOf } from "@elmeragroup/intl/internal/message";

import type { CatalogRead } from "./catalog-plan";
import {
  catalogMissingProblem,
  duplicateEntryProblem,
  missingMessageProblem,
  parseCatalog,
  RUN_EXTRACT,
  serializerHeaderProblem,
} from "./catalog-plan";
import type { CompileProblem, UnreachableArm } from "./compile";
import { compileCatalog } from "./compile";
import { createStyleTable } from "./compile-ir";
import type { MessageFailure } from "./compile-message";
import { compileMessage } from "./compile-message";
import type { MessageFormatElement } from "./icu-parse";
import type { MessageSlots } from "./message-slots";
import { kindConflicts, kindMismatches, messageSlots } from "./message-slots";
import type { PluralType } from "./plural-categories";
import { unselectedArms } from "./plural-categories";
import type { Arm, DroppedCount } from "./plural-paths";
import { judgePluralPaths } from "./plural-paths";
import type { PoEntry } from "./po";
import type { Problem } from "./problem";
import type { ProjectMessage } from "./project";
import { isSourceLocale } from "./project-catalogs";
import type { ProjectConfig } from "./project-config";

/** Weblate's flag for its "unchanged translation" check: the English is correct in this locale as it stands. */
export const IGNORE_SAME = "ignore-same";

/**
 * Whether an entry is one its locale leaves to the locale it inherits from (`inherits`): it has no translation of its
 * own. That is no problem in this catalog and no work for it: where the inherited catalog translates the entry, the
 * compiler takes that, and where it does not, the entry is missing there, once, however many locales inherit it.
 *
 * @param entry - The PO entry.
 * @param locale - The catalog's locale.
 * @param inherits - The config's `inherits`.
 * @returns Whether the entry is left to the inherited catalog.
 */
export function isLeftToParent(entry: PoEntry, locale: string, inherits: ProjectConfig["inherits"]): boolean {
  return entry.translation === "" && inherits.has(locale);
}

/** A message's parse and slots, or why it does not compile as ICU. */
export type SlotsOrError = ReturnType<typeof messageSlots>;

/** A scanned message with its source compiled once; every locale compares its translations against these slots. */
export type CompiledSource = { readonly message: ProjectMessage; readonly slots: SlotsOrError };

/** Where a judged translation's problems name its catalog, and the formats the judge dry-formats it with. */
export type JudgeAt = { readonly file: string; readonly locale: string; readonly formats: ResolvedFormats };

/**
 * What judging one translation found. The arms a catalog's compile does not reach are information `check` reports
 * from its whole-catalog compile (`compileLocale`), not the judge's.
 */
export type JudgedTranslation = {
  readonly problems: ReadonlyArray<Problem>;
};

/**
 * The slots a key's translations must keep, read from its English source: the scanned source for `check`, or the PO
 * entry's msgid, which is that source once extracted. Every rule that compares a translation against its source reads
 * them from here, so each command judges a translation against the same slots.
 *
 * @param source - The English source message (a msgid).
 * @returns Its parse and slots, or why it does not compile as ICU.
 */
export function sourceSlots(source: string): SlotsOrError {
  return messageSlots(source, SOURCE_LOCALE);
}

/** What compiling one locale's catalog found. */
export type CompiledLocale = {
  readonly problems: ReadonlyArray<Problem>;
  /** The arms the compile's branch pass does not reach: information, not problems. */
  readonly unreachable: ReadonlyArray<UnreachableArm>;
};

/** The sources as `check` judges them: their problems, and each message compiled once for every locale's checks. */
export type CheckedSources = {
  /** Include patterns that match no file, wire-key collisions, and sources that do not compile or conflict. */
  readonly problems: ReadonlyArray<Problem>;
  /** Each message with its source's slots, which every locale compares its translations against. */
  readonly compiled: ReadonlyArray<CompiledSource>;
};

/**
 * Check the sources: no include pattern matches nothing, no two keys share a wire key, and every source compiles as
 * ICU with each argument of one kind, keys no plural arm by a category English never selects, and dry-formats in `en`
 * with the app's formats.
 *
 * @param scanned - The messages the sources declare, and the include patterns that match no file.
 * @param formats - The app's named styles, resolved.
 * @returns The problems found, and the compiled sources `checkLocale` compares each catalog against.
 */
export function checkSources(
  scanned: { readonly messages: ReadonlyArray<ProjectMessage>; readonly unmatched: ReadonlyArray<Problem> },
  formats: ResolvedFormats
): CheckedSources {
  const compiled = scanned.messages.map((message) => ({ message, slots: sourceSlots(message.source) }));

  return {
    problems: [
      ...scanned.unmatched,
      ...keyCollisions(scanned.messages),
      ...compiled.flatMap(({ message, slots }) => checkSource(message, slots, formats)),
    ],
    compiled,
  };
}

/**
 * Compile and dry-format one locale's catalog with the app's `formats`, as the loaders will compile it. Run on
 * catalogs `checkSources` and `checkLocale` passed, each of whose problems names its own fix.
 *
 * @param text - The PO's text, as the compile read it.
 * @param at - The PO as problems show it, the locale it compiles for (`en` from any locale's msgids), the formats, and
 *   the text of the PO the locale inherits from, if any.
 * @returns The problems the compile finds, and the arms it does not reach: information, not problems.
 */
export function compileLocale(
  text: string,
  at: {
    readonly file: string;
    readonly locale: string;
    readonly formats: Formats | undefined;
    readonly inheritedPo: string | undefined;
  }
): CompiledLocale {
  const compiled = compileCatalog(text, at.locale, { formats: at.formats, inheritedPo: at.inheritedPo });

  if (compiled._tag === "Compiled") {
    return { problems: [], unreachable: compiled.unreachable };
  }

  const where = { file: at.file, locale: at.locale };

  return { problems: compiled.problems.map((problem) => compileProblem(problem, where)), unreachable: [] };
}

// Two source keys with one wire key would render each other's text; the compiler fails on it too, but only for keys a
// PO holds, and a message must collide before it is extracted to be fixed before it ships.
function keyCollisions(messages: ReadonlyArray<ProjectMessage>): Array<Problem> {
  const owners = new Map<string, ProjectMessage>();

  return messages.flatMap((message) => {
    const hash = hashKey(message.key);
    const owner = owners.get(hash);

    if (owner === undefined) {
      owners.set(hash, message);

      return [];
    }

    return [
      {
        code: "KeyCollision",
        message: `wire key ${hash} is also ${JSON.stringify(owner.key)}'s (${owner.references[0] ?? "?"})`,
        fix: "give one of the two messages a context (or reword it)",
        file: message.references[0],
        key: message.key,
      },
    ];
  });
}

/**
 * `ArgumentKindConflict` for a source message: each argument it uses as kinds no one value renders in every use. The
 * compiler rejects such a message in any catalog, so `check` reports it on the source, and `apply` refuses to write a
 * translation of it, the judge leaving the conflict it shares with its source to this check.
 *
 * @param slots - The source's slots.
 * @param at - Where the problems point.
 * @param then - What the fix adds after fixing the source: nothing for `check`, the extract for a catalog's entry.
 * @returns A problem per conflicting argument; none when each is of one kind.
 */
export function sourceKindConflicts(
  slots: MessageSlots,
  at: Pick<Problem, "file" | "locale" | "key">,
  then: string
): Array<Problem> {
  return kindConflicts(slots).map(({ name, kinds }): Problem => ({
    code: "ArgumentKindConflict",
    message: `source uses {${name}} as ${kinds.join(" and ")}, and no one value renders in every use`,
    fix: `format {${name}} as one kind in every branch (e.g. {${name}, number} everywhere), or pass a separate argument for the text${then}`,
    ...at,
  }));
}

function checkSource(message: ProjectMessage, slots: SlotsOrError, formats: ResolvedFormats): Array<Problem> {
  const at = { file: message.references[0], key: message.key };

  if (slots._tag === "IcuSyntaxError") {
    return [
      {
        code: "SourceInvalid",
        message: `source does not compile as ICU: ${slots.reason}`,
        fix: "fix the message in the source file",
        ...at,
      },
    ];
  }

  const conflicts = sourceKindConflicts(slots.slots, at, "");
  const categories = categoryProblems(slots.ast, SOURCE_LOCALE, {
    fix: (arm) =>
      `remove the \`${arm}\` arm from the message in the source file, or key it \`=N\` for an exact number (\`=0\` for zero)`,
    ...at,
  });

  if (conflicts.length > 0) {
    return [...conflicts, ...categories];
  }

  // As the English catalog compiles it, on its own: a fresh style table, since no catalog ships from this compile.
  const [failure] = compileMessage(slots.ast, SOURCE_LOCALE, formats, createStyleTable()).failures;

  return failure === undefined
    ? [...categories]
    : [...categories, failureProblem(failure, { english: true, file: at.file, key: at.key })];
}

// A plural selector as a message writes it: `{n, plural}` or `{n, selectordinal}`.
const selectorOf = (argument: string, type: PluralType) =>
  `{${argument}, ${type === "ordinal" ? "selectordinal" : "plural"}}`;

// `PluralCategoryUnreachable`: an arm keyed by a category the message's locale never selects is text no count renders,
// so a translator's (or an English author's) wording there never shows. None when the rule stands down for the locale.
function categoryProblems(
  ast: ReadonlyArray<MessageFormatElement>,
  locale: string,
  at: { readonly fix: (key: string) => string } & Pick<Problem, "file" | "locale" | "key">
): Array<Problem> {
  const { fix, ...where } = at;
  const found = unselectedArms(ast, locale);

  if (found._tag === "StoodDown") {
    return [];
  }

  return found.arms.map(({ argument, type, key, categories }) => ({
    code: "PluralCategoryUnreachable",
    message: `${selectorOf(argument, type)} arm \`${key}\` is a category ${locale} never selects (its ${type} categories: ${categories.join(", ")})`,
    fix: fix(key),
    ...where,
  }));
}

/**
 * Check one locale's catalog against the sources: it exists and parses, its serializer version matches, it holds each
 * message once (`CatalogDuplicateEntry`), each source message is present, no entry is obsolete, and, in a catalog that is not the source's (`isSourceLocale`), each entry
 * is translated, or left to the locale it inherits from (`isLeftToParent`), and its translation passes `judgeTranslation`.
 *
 * @param catalog - The locale's PO as read.
 * @param sources - The compiled sources, from `checkSources`.
 * @param formats - The app's named styles, resolved.
 * @param inherits - The config's `inherits`.
 * @returns Every problem found, each naming its fix.
 */
export function checkLocale(
  catalog: CatalogRead,
  sources: ReadonlyArray<CompiledSource>,
  formats: ResolvedFormats,
  inherits: ProjectConfig["inherits"]
): Array<Problem> {
  const po = catalog.shown;
  const read = parseCatalog(catalog);

  if (read._tag === "Problem") {
    return [read.problem];
  }

  if (read.file === undefined) {
    return [catalogMissingProblem({ file: po, locale: catalog.locale })];
  }

  const { file } = read;
  const problems: Array<Problem> = [];
  const at = { file: po, locale: catalog.locale };
  const header = serializerHeaderProblem(file, at);

  if (header !== undefined) {
    problems.push(header);
  }

  // Every entry, before the map below keeps one per key: a message held twice is the catalog's own problem.
  const entries = new Map<string, PoEntry>();
  for (const entry of file.entries) {
    const key = keyOf(entry.source, entry.context);

    if (entries.has(key)) {
      problems.push(duplicateEntryProblem(key, at));
    }

    entries.set(key, entry);
  }

  for (const { message } of sources) {
    if (!entries.has(message.key)) {
      problems.push(missingMessageProblem(message.key, at));
    }
  }

  const sourceByKey = new Map(sources.map((source) => [source.message.key, source.slots] as const));
  for (const [key, entry] of entries) {
    const source = sourceByKey.get(key);

    if (source === undefined) {
      problems.push({
        code: "CatalogOutOfSync",
        message: "catalog entry no source uses",
        fix: RUN_EXTRACT,
        ...at,
        key,
      });
      continue;
    }

    // The source catalog's msgstrs are never rendered: no translation in it to judge.
    if (!isSourceLocale(catalog.locale) && !isLeftToParent(entry, catalog.locale, inherits)) {
      problems.push(...judgeTranslation(entry, key, source, { ...at, formats }).problems);
    }
  }

  return problems;
}

function compileProblem(problem: CompileProblem, at: Pick<Problem, "file" | "locale">): Problem {
  const where = { ...at, key: problem.key };
  const fix = problem.english
    ? "fix the message in the source file"
    : `fix the msgstr in ${at.file ?? "the catalog"} (an option Intl rejects: a currency code, a time zone, a skeleton)`;

  switch (problem.pass) {
    case "node":
    case "branch":
      return {
        code: problem.english ? "SourceUnformattable" : "TranslationUnformattable",
        message: `throws when formatted: ${problem.reason}`,
        fix,
        ...where,
      };
    case "probe":
      return {
        code: "ArmProbeMismatch",
        message: problem.reason,
        fix: "report it: the dry-format's sample selected another arm than the runtime (an @elmeragroup/intl defect)",
        ...where,
      };
    case "codec":
      return {
        code: "CatalogCodecMismatch",
        message: problem.reason,
        fix: "report it: the compiled catalog would not decode to this message (an @elmeragroup/intl defect)",
        ...where,
      };
    case "po":
    case "parse":
    case "collision":
      return { code: "CatalogInvalid", message: problem.reason, fix, ...where };
  }
}

// One message's first dry-format failure as `compileCatalog` would report it: its other samples usually fail for the same
// option.
function failureProblem(
  failure: MessageFailure,
  at: { readonly english: boolean; readonly key: string } & Pick<Problem, "file" | "locale">
): Problem {
  const { english, key, ...where } = at;

  return compileProblem({ key, pass: failure.pass, reason: failure.reason, english }, where);
}

/**
 * Judge one translation by every translation-level rule: it is translated, not the English source unless flagged
 * `ignore-same` (and not flagged when it differs), it parses in its locale, it keeps its source's arguments, their
 * kinds and its tags, it keys no plural arm by a category its locale never selects, its plurals show the count wherever
 * the source's do and keep the source's exact `=N` cases (`PluralCountDropped`, `ExactCaseDropped`), and it compiles
 * and dry-formats as the loaders will. The msgstr is parsed once, and that parse serves every rule.
 *
 * @param entry - The PO entry.
 * @param key - `keyOf(source, context)` of the entry.
 * @param source - The source's parse and slots, from `sourceSlots`.
 * @param at - The PO as problems show it, the locale it translates into, and the app's named styles, resolved.
 * @returns Every problem found, each naming its fix.
 */
export function judgeTranslation(
  entry: PoEntry,
  key: string,
  source: SlotsOrError,
  at: JudgeAt
): JudgedTranslation {
  const where = { file: at.file, locale: at.locale, key };

  if (entry.translation === "") {
    return {
      problems: [
        {
          code: "TranslationMissing",
          message: "untranslated",
          fix: `translate it in ${at.file}, then ${RUN_EXTRACT}`,
          ...where,
        },
      ],
    };
  }

  const problems: Array<Problem> = [];
  const ignoresSame = entry.flags.includes(IGNORE_SAME);
  // Exact: whitespace is part of the rendered text, and no catalog holds a near-identical pair.
  const isIdentical = entry.translation === entry.source;

  // The flag answers this one rule: a flagged identical msgstr is still judged by every other rule in its locale.
  if (isIdentical && !ignoresSame) {
    problems.push({
      code: "TranslationIdenticalToSource",
      message: "translation is the English source",
      fix: `translate it in ${at.file}, or flag the entry \`#, ${IGNORE_SAME}\` when the English is correct in ${at.locale} (a loanword, a name, placeholders only)`,
      ...where,
    });
  }

  // Like a lint disable that suppresses nothing: a stale flag would let a later English msgstr pass.
  if (!isIdentical && ignoresSame) {
    problems.push({
      code: "IgnoreSameUnused",
      message: `flagged ${IGNORE_SAME}, and the translation differs from the source`,
      fix: `remove \`${IGNORE_SAME}\` from the entry's \`#,\` flags in ${at.file}`,
      ...where,
    });
  }

  const translated = messageSlots(entry.translation, at.locale);

  if (translated._tag === "IcuSyntaxError") {
    problems.push({
      code: "TranslationInvalid",
      message: `translation does not compile as ICU: ${translated.reason}`,
      fix: `fix the msgstr in ${at.file}`,
      ...where,
    });

    return { problems };
  }

  if (source._tag === "Slots") {
    problems.push(...slotProblems(source.slots, translated.slots, where));
  }

  problems.push(
    ...categoryProblems(translated.ast, at.locale, {
      fix: (arm) =>
        `remove the \`${arm}\` arm from the msgstr in ${at.file}, or key it \`=N\` for an exact number`,
      ...where,
    })
  );

  // The samples give each argument one value, so a message using one as two kinds is reported as the conflict alone
  // (by the source when it conflicts too), never dry-formatted.
  if (kindConflicts(translated.slots).length > 0) {
    return { problems };
  }

  if (source._tag === "Slots") {
    problems.push(...pathProblems(source.ast, translated.ast, { ...where, formats: at.formats }));
  }

  const compiled = compileMessage(translated.ast, at.locale, at.formats, createStyleTable());
  const [failure] = compiled.failures;

  if (failure !== undefined) {
    problems.push(failureProblem(failure, { english: false, ...where }));
  }

  return { problems };
}

const armSelector = ({ argument, kind }: Arm) =>
  kind === "select" ? `{${argument}, select}` : selectorOf(argument, kind);

// A `PluralCountDropped`'s message and fix, naming where the one text renders.
function droppedCountText(
  { argument, witnesses: [first, second], display, through }: DroppedCount,
  file: string
): Pick<Problem, "message" | "fix"> {
  const where = `where the source tells them apart`;
  const exact = `(\`=N\` for one number)`;
  // Both counts show the count, as it is, yet render one text: say so, and nothing of why (a rounding style, most often).
  const shown = ", though it shows the count";
  const full = `show each count in full`;
  const unrounded = `(an unrounded {${argument}, number})`;
  // With no plural on the argument there, no `#` shows it, so no offset shifts it.
  const addPlural =
    display === "Hidden"
      ? `show the count ({${argument}, number}), or select its words with a plural on ${argument}`
      : `${full} ${unrounded}`;
  const counts = `${argument} = ${first} and ${argument} = ${second}, with no plural on ${argument}${
    { Hidden: " and without showing it", Shown: shown, Shifted: "", Mixed: "" }[display]
  }`;
  // Even a single large offset can round two counts to the same number.
  const how = {
    Hidden: " without showing the count",
    Shown: shown,
    Shifted: " (both counts display the same number after applying the offset)",
    Mixed: "",
  }[display];
  const show = (arms: string) =>
    ({
      Hidden: `show the count in ${arms} (\`#\` or {${argument}, number})`,
      Shown: `${full} in ${arms} ${unrounded}`,
      Shifted: `use {${argument}, number} in ${arms} to show the original count (\`#\` subtracts the plural's \`offset\`)`,
      Mixed: `use {${argument}, number} in ${arms} to show each count as it is`,
    })[display];

  switch (through._tag) {
    case "Shared":
      return {
        message: `${armSelector(through.arm)} arm \`${through.arm.key}\` renders one text for ${first} and ${second}${how}, ${where}`,
        fix: `${show("that arm")}, or give the counts it covers arms of their own ${exact} in the msgstr in ${file}`,
      };
    case "Each": {
      const [one, other] = through.arms;
      const arms =
        armSelector(one) === armSelector(other)
          ? `${armSelector(one)} arms \`${one.key}\` for ${first} and \`${other.key}\` for ${second}`
          : `${armSelector(one)} arm \`${one.key}\` for ${first} and ${armSelector(other)} arm \`${other.key}\` for ${second}`;

      return {
        message: `${arms} render one text${how}, ${where}`,
        fix: `${show("those arms")}, or give the counts they cover arms of their own ${exact} in the msgstr in ${file}`,
      };
    }
    case "Branch":
      return {
        message: `${armSelector(through.arm)} arm \`${through.arm.key}\` renders one text for ${counts}, ${where}`,
        fix: `in that arm, ${addPlural} in the msgstr in ${file}`,
      };
    case "Message":
      return {
        message: `the translation renders one text for ${counts}, ${where}`,
        fix: `${addPlural} in the msgstr in ${file}`,
      };
  }
}

// `PluralCountDropped` and `ExactCaseDropped`: what the translation's plurals render for each count, against the source's.
function pathProblems(
  source: ReadonlyArray<MessageFormatElement>,
  translation: ReadonlyArray<MessageFormatElement>,
  {
    formats,
    ...at
  }: {
    readonly file: string;
    readonly locale: string;
    readonly key: string;
    readonly formats: ResolvedFormats;
  }
): Array<Problem> {
  const judged = judgePluralPaths(source, translation, at.locale, formats);

  if (judged._tag === "StoodDown") {
    return [];
  }

  return [
    ...judged.droppedCounts.map((dropped): Problem => ({
      code: "PluralCountDropped",
      ...droppedCountText(dropped, at.file),
      ...at,
    })),
    ...judged.droppedExactCases.map(({ argument, type, key, path }): Problem => ({
      code: "ExactCaseDropped",
      message: `the source's ${selectorOf(argument, type)} arm \`${key}\` renders for ${path.join(", ")}, and the translation renders no \`${key}\` arm of a ${selectorOf(argument, type)} there`,
      fix: `add a \`${key}\` arm to ${selectorOf(argument, type)} in the msgstr in ${at.file}, in every branch that renders for ${argument} = ${key.slice(1)}`,
      ...at,
    })),
  ];
}

// The rules comparing a translation's slots with its source's: arguments, their kinds, and tags.
function slotProblems(
  source: MessageSlots,
  translated: MessageSlots,
  at: { readonly file: string; readonly locale: string; readonly key: string }
): Array<Problem> {
  const problems: Array<Problem> = [];

  if (source.args.join(",") !== translated.args.join(",")) {
    problems.push({
      code: "PlaceholderMismatch",
      message: `translation uses {${translated.args.join("}, {")}}, the source {${source.args.join("}, {")}}`,
      fix: `use exactly the source's placeholders in the msgstr in ${at.file}`,
      ...at,
    });
  }

  // A source conflict is reported once, on the source, and an argument the source lacks as a PlaceholderMismatch.
  const sourceConflicts = new Set(kindConflicts(source).map(({ name }) => name));
  const conflicts = kindConflicts(translated).flatMap(({ name, kinds }) => {
    const expected = source.kinds.get(name);

    return expected === undefined || sourceConflicts.has(name)
      ? []
      : [{ name, kinds, expected: [...expected] }];
  });
  for (const { name, kinds, expected } of conflicts) {
    problems.push({
      code: "ArgumentKindConflict",
      message: `translation uses {${name}} as ${kinds.join(" and ")}, and no one value renders in every use`,
      fix: `format {${name}} as ${expected.join(" or ")} in every branch of the msgstr in ${at.file}`,
      ...at,
    });
  }

  // A conflict implies a mismatch whenever the source is consistent; report it once, as the conflict.
  const conflicted = new Set(conflicts.map(({ name }) => name));
  for (const { name, used, expected } of kindMismatches(source, translated)) {
    if (conflicted.has(name)) {
      continue;
    }

    problems.push({
      code: "ArgumentKindMismatch",
      message: `translation uses {${name}} as ${used}, the source as ${expected.join(" or ")}`,
      fix: `format {${name}} as ${expected.join(" or ")} in the msgstr in ${at.file} (plain {x} or select for text; number, plural or selectordinal for a number; date or time for a date)`,
      ...at,
    });
  }

  const mismatch = tagMismatch(source.tags, translated.tags);

  if (mismatch !== undefined) {
    problems.push({
      code: "TagMismatch",
      message: mismatch,
      fix: `keep each of the source's tags in the msgstr in ${at.file}, as often as the source has it (order may change)`,
      ...at,
    });
  }

  return problems;
}

// How a translation's tags differ from its source's. What renders at once is compared, not what is written: a tag in
// each arm of a plural renders once, however many arms the locale has.
function tagMismatch(source: MessageSlots["tags"], translated: MessageSlots["tags"]): string | undefined {
  const [ours, theirs] = [tagList(translated), tagList(source)];

  if (ours !== theirs) {
    return `translation has tags ${ours}, the source ${theirs}`;
  }

  const dropped = [...source].find(([name, { least }]) => (translated.get(name)?.least ?? 0) < least);

  return dropped === undefined
    ? undefined
    : `translation leaves the tag <${dropped[0]}> out of an arm, and the source has it in every arm`;
}

// Each tag as often as a message renders it at most: `<b>, <b>, <x0>`.
function tagList(tags: MessageSlots["tags"]): string {
  const names = [...tags].flatMap(([name, { most }]) => Array.from({ length: most }, () => name));

  return `<${names.toSorted().join(">, <")}>`;
}
