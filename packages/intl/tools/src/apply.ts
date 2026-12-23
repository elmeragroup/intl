// `elmera-intl apply`: writes a coding agent's translations into one locale's catalog, through the gate the to-do list
// hands work out under. The patch names each entry by its wire key; each value fills an empty entry or repairs a failing
// one, echoing the `basis` the to-do list gave it, or marks the English as correct (`{ "same": true }`). Each entry is judged against the
// msgid the catalog holds (no project scan) and gets one result; what passes is written in one guarded write. The CLI
// (cli-run.ts) is its only caller: the hosts never run it, so neither their graphs nor `check` load it. (The rule
// against to-do markers in comments reads that command's name as one, so comments spell it "to-do".)
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { resolveFormats } from "@elmeragroup/intl/internal/icu";
import type { ResolvedFormats } from "@elmeragroup/intl/internal/icu";
import { hashKey } from "@elmeragroup/intl/internal/message";

import type { JudgeAt } from "./catalog-check";
import { IGNORE_SAME, judgeTranslation, sourceKindConflicts, sourceSlots } from "./catalog-check";
import { CatalogFiles } from "./catalog-files";
import type { PreflightedCatalog } from "./catalog-preflight";
import { loadProject, preflightCatalog } from "./catalog-preflight";
import { dieOnUnclassifiedIo, printProblems, ProblemsFound, refuseCommand } from "./command-run";
import { entryBasis } from "./entry-basis";
import { scanJsonMembers } from "./json-members";
import type { JsonFields } from "./json-report";
import { jsonProblem, renderJsonDocument } from "./json-report";
import type { PoEntry } from "./po";
import { canonicalFlags, formatPo } from "./po";
import type { Problem } from "./problem";
import type { ProjectConfig } from "./project-config";
import { Reporter } from "./reporter";

/** The version of the patch's shape, as the `--json` documents' `schemaVersion`. */
const PATCH_VERSION = 1;

/**
 * One patch value: what the agent asks an entry to become, and the `basis` it saw the entry at, if it echoes one. With
 * a basis the entry must still be the one the basis names (its source, msgstr and flags); without one, it must be empty.
 */
export type PatchValue =
  /** A plain string, or `{ text, basis }`: the msgstr to write, filling an empty entry or repairing a failing one. */
  | { readonly _tag: "Text"; readonly text: string; readonly basis: string | undefined }
  /** `{ same: true }`, with an optional `basis`: the msgstr is the msgid on purpose. */
  | { readonly _tag: "Same"; readonly basis: string | undefined };

/** A parsed patch: one locale, and each entry's value in the patch's order. */
export type Patch = {
  readonly locale: string;
  readonly translations: ReadonlyArray<{ readonly wire: string; readonly value: PatchValue }>;
};

/** Where a patch is read from: a file (as given, resolved in the working directory), or standard input. */
export type PatchSource = { readonly _tag: "File"; readonly path: string } | { readonly _tag: "Stdin" };

/** One rejected entry: its wire key and every problem that rejects it. */
export type RejectedEntry = { readonly wire: string; readonly problems: ReadonlyArray<Problem> };

/** `apply`'s own fields in its `--json` document. A refusal carries none. */
export type ApplyFields = {
  /** The entries written, by wire key, in the patch's order. */
  readonly applied: ReadonlyArray<string>;
  /** The entries that already held the requested state, which passes. */
  readonly unchanged: ReadonlyArray<string>;
  /** The entries refused, each with its problems. */
  readonly rejected: ReadonlyArray<RejectedEntry>;
};

/** What an `apply` run did: refused before judging any entry, or judged each one. */
export type ApplyReport =
  | { readonly _tag: "Refused"; readonly problems: ReadonlyArray<Problem> }
  | {
      readonly _tag: "Judged";
      /** Problems with the run as a whole after the entries were judged: the write was refused or lost. */
      readonly problems: ReadonlyArray<Problem>;
      readonly fields: ApplyFields;
    };

const PATCH_SYNTAX =
  '{ "schemaVersion": 1, "locale": "nb", "translations": { "<wire key>": "<text>" | { "text": "<text>", "basis": "<basis>" } | { "same": true } } }';

/**
 * A patch that is not one `apply` reads, as the problem that refuses it.
 *
 * @param reason - What is wrong with it.
 * @param file - The patch file as given; undefined for standard input.
 * @returns A `PatchInvalid` problem.
 */
export function patchInvalid(reason: string, file: string | undefined): Problem {
  const problem: Problem = {
    code: "PatchInvalid",
    message: `the patch ${reason}`,
    fix: `write the patch as ${PATCH_SYNTAX}; \`elmera-intl explain agents\` describes it`,
  };

  return file === undefined ? problem : { ...problem, file };
}

// The patch document: exactly these fields, each value one of the three forms. A value matches the first form it fits.
const PatchDocument = /* @__PURE__ */ Schema.fromJsonString(
  /* @__PURE__ */ Schema.Struct({
    schemaVersion: /* @__PURE__ */ Schema.Literal(PATCH_VERSION),
    locale: Schema.NonEmptyString,
    translations: /* @__PURE__ */ Schema.Record(
      Schema.String,
      /* @__PURE__ */ Schema.Union([
        Schema.String,
        /* @__PURE__ */ Schema.Struct({ text: Schema.String, basis: Schema.String }),
        /* @__PURE__ */ Schema.Struct({
          same: /* @__PURE__ */ Schema.Literal(true),
          basis: /* @__PURE__ */ Schema.optionalKey(Schema.String),
        }),
      ])
    ),
  })
);

// Strict: a field the document does not define (a misspelled `translation`, a `text` beside `same`) is an error, not
// silently dropped. The first error is the one reported.
const decodePatchDocument = /* @__PURE__ */ Schema.decodeUnknownResult(PatchDocument, {
  onExcessProperty: "error",
  errors: "first",
});

// A decoded value as its form.
function patchValue(value: (typeof PatchDocument.Type)["translations"][string]): PatchValue {
  if (Predicate.isString(value)) {
    return { _tag: "Text", text: value, basis: undefined };
  }

  return "same" in value
    ? { _tag: "Same", basis: value.basis }
    : { _tag: "Text", text: value.text, basis: value.basis };
}

/**
 * Parse a patch's text: JSON with no object naming a member twice, `{ schemaVersion: 1, locale, translations }` and no
 * other field, a non-empty locale, and each value one of the three forms (`PatchValue`), in the text's order. Whether
 * the locale and the wire keys exist is the run's to judge.
 *
 * @param text - The patch as read.
 * @returns The patch, or what is wrong with it, on one line.
 */
export function parsePatch(
  text: string
): { readonly _tag: "Patch"; readonly patch: Patch } | { readonly _tag: "Invalid"; readonly reason: string } {
  // Member names as written, before the decoding that reads only the last of two with one name: valid JSON only, so
  // text that is not JSON gets the decoder's own wording.
  const members = isJson(text) ? scanJsonMembers(text, ["translations"]) : undefined;

  if (members?._tag === "Duplicate") {
    const where = members.path.map((name) => `[${JSON.stringify(name)}]`).join("");

    return {
      _tag: "Invalid",
      reason: `names the member ${JSON.stringify(members.name)} twice${where === "" ? "" : ` at ${where}`}`,
    };
  }

  const decoded = decodePatchDocument(text);

  if (Result.isFailure(decoded)) {
    return {
      _tag: "Invalid",
      reason: `does not parse: ${decoded.failure.message.replaceAll(/\s*\n\s*/gu, " ")}`,
    };
  }

  const { locale, translations } = decoded.success;
  // The patch's order is the text's: an object's own keys put integer-like names (an all-digit wire key) first.
  const wires = members?.names ?? Object.keys(translations);

  return {
    _tag: "Patch",
    patch: {
      locale,
      translations: wires.flatMap((wire) => {
        const value = translations[wire];

        return value === undefined ? [] : [{ wire, value: patchValue(value) }];
      }),
    },
  };
}

// Whether the text is JSON.
function isJson(text: string): boolean {
  try {
    JSON.parse(text);

    return true;
  } catch {
    return false;
  }
}

/** One entry's result, decided by the first rule it fails. */
type EntryResult =
  | { readonly _tag: "Write"; readonly wire: string; readonly key: string; readonly entry: PoEntry }
  | { readonly _tag: "Unchanged"; readonly wire: string }
  | { readonly _tag: "Rejected"; readonly wire: string; readonly problems: ReadonlyArray<Problem> };

const rerunTodo = (locale: string) => `rerun \`elmera-intl todo --locale ${locale} --json\``;

// The same where the entry may be one the locale leaves to its parent (`inherits`), which its work leaves out.
function rerunToList(locale: string, inherits: ProjectConfig["inherits"]): string {
  const parent = inherits.get(locale);

  return parent === undefined
    ? rerunTodo(locale)
    : `${rerunTodo(locale)}, with --inherited for an entry it leaves to ${parent}`;
}

/** The catalog an entry is judged in, and the config's `inherits`, which decides the list that shows the entry. */
type ApplyAt = JudgeAt & { readonly inherits: ProjectConfig["inherits"] };

// The entry the value asks for: any text clears `ignore-same`, `same` sets it and the msgstr to the msgid; every
// other flag (`fuzzy`, …) stays.
function requested(entry: PoEntry, value: PatchValue): PoEntry {
  const flags = entry.flags.filter((flag) => flag !== IGNORE_SAME);

  return value._tag === "Same"
    ? { ...entry, translation: entry.source, flags: [...flags, IGNORE_SAME] }
    : { ...entry, translation: value.text, flags };
}

// Whether two entries hold one translation state: the same msgstr and the same flag set.
function sameState(left: PoEntry, right: PoEntry): boolean {
  const leftFlags = canonicalFlags(left.flags);
  const rightFlags = canonicalFlags(right.flags);

  return (
    left.translation === right.translation &&
    leftFlags.length === rightFlags.length &&
    leftFlags.every((flag, index) => flag === rightFlags[index])
  );
}

// The precondition the value sets, as the problem when the entry fails it: with a basis the entry must be the one the
// basis names, its source as well as its msgstr and flags (two sources can share a wire key); without one it must be
// empty, and the wire key alone names the entry.
function changedSince(entry: PoEntry, value: PatchValue, at: ApplyAt, key: string): Problem | undefined {
  const { basis } = value;
  const where = { file: at.file, locale: at.locale, key };

  if (basis === undefined) {
    return entry.translation === ""
      ? undefined
      : {
          code: "EntryChanged",
          message: "the entry holds a translation, and a value without a basis fills only an empty entry",
          fix: `${rerunTodo(at.locale)}, and repair the entry with { "text", "basis" } and the basis it lists`,
          ...where,
        };
  }

  return entryBasis(entry) === basis
    ? undefined
    : {
        code: "EntryChanged",
        message: `the entry's source, translation or flags changed since basis ${JSON.stringify(basis)} was handed out`,
        fix: `${rerunToList(at.locale, at.inherits)}, and write the entry as it stands now, with the basis it lists`,
        ...where,
      };
}

// The code unit index of the first lone surrogate in `text`, or undefined when it is well-formed UTF-16. A string's
// iterator yields a lone surrogate as a one-unit character of its own.
function loneSurrogate(text: string): number | undefined {
  let index = 0;
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0;

    if (point >= 0xd800 && point <= 0xdfff) {
      return index;
    }

    index += character.length;
  }

  return undefined;
}

/**
 * One patch entry's result, by the first rule it fails, in the plan's order: an unknown wire key; a msgid that is not
 * an English source; a requested text that is not well-formed Unicode or fails `judgeTranslation`; the entry already
 * holding exactly that state (unchanged); the value's precondition (`EntryChanged`); an entry as the agent saw it whose
 * translation now passes (`EntryAlreadyTranslated`). An entry that fails none is written.
 */
function judgeEntry(
  byWire: ReadonlyMap<string, { readonly key: string; readonly entry: PoEntry }>,
  wire: string,
  value: PatchValue,
  at: ApplyAt
): EntryResult {
  const found = byWire.get(wire);
  const reject = (problems: ReadonlyArray<Problem>): EntryResult => ({ _tag: "Rejected", wire, problems });

  if (found === undefined) {
    return reject([
      {
        code: "EntryUnknown",
        message: `no entry in ${at.file} has wire key ${JSON.stringify(wire)}`,
        fix: `${rerunToList(at.locale, at.inherits)}, and name each entry by a wire key it lists`,
        file: at.file,
        locale: at.locale,
      },
    ]);
  }

  const { key, entry } = found;
  const where = { file: at.file, locale: at.locale, key };
  const slots = sourceSlots(entry.source);

  if (slots._tag === "IcuSyntaxError") {
    return reject([
      {
        code: "SourceInvalid",
        message: `source does not compile as ICU: ${slots.reason}`,
        fix: "fix the message in the source file, then run `elmera-intl extract`",
        ...where,
      },
    ]);
  }

  // The compiler rejects a source whose argument has two kinds in any catalog; the judge leaves that conflict to the
  // source's check, so a translation sharing it would pass the judge and still fail the catalog's compile.
  const conflicts = sourceKindConflicts(slots.slots, where, ", then run `elmera-intl extract`");

  if (conflicts.length > 0) {
    return reject(conflicts);
  }

  const next = requested(entry, value);
  // JSON carries a lone surrogate (`"\ud800"`), the UTF-8 write does not: written, it would read back as U+FFFD.
  const lone = loneSurrogate(next.translation);

  if (lone !== undefined) {
    return reject([
      {
        code: "TranslationInvalid",
        message: `translation is not well-formed Unicode: a lone surrogate at code unit ${lone}`,
        fix: "send the text as well-formed Unicode: pair the surrogate, or drop it",
        ...where,
      },
    ]);
  }

  const judged = judgeTranslation(next, key, slots, at).problems;

  if (judged.length > 0) {
    return reject(judged);
  }

  if (sameState(entry, next)) {
    return { _tag: "Unchanged", wire };
  }

  const changed = changedSince(entry, value, at, key);

  if (changed !== undefined) {
    return reject([changed]);
  }

  // The entry is as the agent saw it; a translation in it that passes is never overwritten.
  if (entry.translation !== "" && judgeTranslation(entry, key, slots, at).problems.length === 0) {
    return reject([
      {
        code: "EntryAlreadyTranslated",
        message:
          "the entry's translation passes every rule now, and apply never overwrites a passing translation",
        fix: `${rerunTodo(at.locale)} for the work left; change a passing translation in the catalog by hand`,
        ...where,
      },
    ]);
  }

  return { _tag: "Write", wire, key, entry: next };
}

/** The patch judged against one read of the catalog: each entry's result, and the catalog text to write, if any. */
type Judgement = {
  readonly results: ReadonlyArray<EntryResult>;
  /** The catalog with every written entry, in `extract`'s canonical form; undefined when nothing is written. */
  readonly text: string | undefined;
};

/**
 * Judge every patch entry against the catalog as the preflight read it.
 *
 * @param ready - The catalog, preflighted.
 * @param patch - The patch.
 * @param formats - The app's named styles, resolved.
 * @param inherits - The config's `inherits`.
 * @returns Each entry's result, and the text to write.
 */
function judgePatch(
  ready: PreflightedCatalog,
  patch: Patch,
  formats: ResolvedFormats,
  inherits: ProjectConfig["inherits"]
): Judgement {
  const { catalog } = ready;
  const at = { file: catalog.shown, locale: catalog.locale, formats, inherits };
  const byWire = new Map(ready.entries.map((each) => [hashKey(each.key), each] as const));
  const results = patch.translations.map(({ wire, value }) => judgeEntry(byWire, wire, value, at));
  const written = new Map(
    results.flatMap((result) => (result._tag === "Write" ? [[result.key, result.entry] as const] : []))
  );

  return {
    results,
    text:
      written.size === 0
        ? undefined
        : formatPo(
            catalog.locale,
            ready.entries.map(({ key, entry }) => written.get(key) ?? entry)
          ),
  };
}

// The fields of a judgement whose writes `applied` says landed or not.
function fieldsOf(results: ReadonlyArray<EntryResult>, applied: "Written" | "NotWritten"): ApplyFields {
  return {
    applied:
      applied === "Written"
        ? results.flatMap((result) => (result._tag === "Write" ? [result.wire] : []))
        : [],
    unchanged: results.flatMap((result) => (result._tag === "Unchanged" ? [result.wire] : [])),
    rejected: results.flatMap((result) =>
      result._tag === "Rejected" ? [{ wire: result.wire, problems: result.problems }] : []
    ),
  };
}

const refuse = (problems: ReadonlyArray<Problem>): ApplyReport => ({ _tag: "Refused", problems });

/** One try: preflight, judge and write, or the catalog changed under the write. */
type Attempt =
  | { readonly _tag: "Done"; readonly report: ApplyReport }
  | { readonly _tag: "Changed"; readonly judged: Judgement; readonly shown: string };

// Preflight the catalog, judge the patch against it, and write what passes, guarded on the bytes the preflight read.
const attempt = /* @__PURE__ */ Effect.fnUntraced(function* (
  config: ProjectConfig,
  patch: Patch,
  formats: ResolvedFormats
) {
  const ready = yield* preflightCatalog(config, patch.locale);

  if (ready._tag === "Refused") {
    return { _tag: "Done", report: refuse(ready.problems) } satisfies Attempt;
  }

  const judged = judgePatch(ready, patch, formats, config.inherits);
  const { catalog } = ready;

  if (judged.text === undefined) {
    return {
      _tag: "Done",
      report: { _tag: "Judged", problems: [], fields: fieldsOf(judged.results, "NotWritten") },
    } satisfies Attempt;
  }

  const files = yield* CatalogFiles;
  const outcome = yield* files.write({
    config,
    locale: catalog.locale,
    text: judged.text,
    // The bytes the preflight read: a save since, even of bytes that decode to the same text, is never written over.
    guard: { _tag: "IfHolds", bytes: catalog.bytes },
  });

  switch (outcome._tag) {
    case "Written":
    case "Unchanged":
      return {
        _tag: "Done",
        report: { _tag: "Judged", problems: [], fields: fieldsOf(judged.results, "Written") },
      } satisfies Attempt;
    case "Shared":
      return {
        _tag: "Done",
        report: {
          _tag: "Judged",
          problems: [outcome.problem],
          fields: fieldsOf(judged.results, "NotWritten"),
        },
      } satisfies Attempt;
    case "Changed":
      return { _tag: "Changed", judged, shown: catalog.shown } satisfies Attempt;
  }
});

/**
 * `apply` of `patch` on the project whose config is at `configPath`: refused on a config or formats module that does
 * not load, a locale that is not translatable, or a failed catalog preflight; otherwise each entry is judged and what
 * passes is written in one guarded write. When the catalog changed since the read, the run reads, judges and writes
 * once more; a second change writes nothing (`CatalogChanged`, `applied` empty), and a retry the preflight refuses
 * writes nothing either, reporting the first judgment's results with the refusal as the run's problems.
 *
 * @param configPath - The absolute path of the project's `elmera-intl.json`.
 * @param patch - The parsed patch.
 * @returns The report; I/O the commands do not classify is a defect, as for `check`.
 */
export const applyReport = /* @__PURE__ */ Effect.fn("elmera-intl.apply")(function* (
  configPath: string,
  patch: Patch
) {
  const loaded = yield* loadProject(configPath, patch.locale);

  if (loaded._tag === "Refused") {
    return refuse(loaded.problems);
  }

  const { config } = loaded;
  const resolved = resolveFormats(loaded.formats);
  const first = yield* attempt(config, patch, resolved);

  if (first._tag === "Done") {
    return first.report;
  }

  const second = yield* attempt(config, patch, resolved);

  if (second._tag === "Done") {
    // A run that judged its entries keeps their results: a retry refused before it judged (the catalog now unreadable,
    // say) reports the first judgment, nothing written, and the refusal as the run's problems.
    return second.report._tag === "Refused"
      ? ({
          _tag: "Judged",
          problems: second.report.problems,
          fields: fieldsOf(first.judged.results, "NotWritten"),
        } satisfies ApplyReport)
      : second.report;
  }

  const at = { file: second.shown, locale: patch.locale };

  return {
    _tag: "Judged",
    problems: [
      {
        code: "CatalogChanged",
        message: `${at.file} changed while apply wrote it, on the retry too; nothing was written`,
        fix: `${rerunToList(patch.locale, config.inherits)} and apply again, with one writer per catalog at a time (no second apply, editor or one-shot extract saving it meanwhile)`,
        ...at,
      },
    ],
    fields: fieldsOf(second.judged.results, "NotWritten"),
  } satisfies ApplyReport;
}, dieOnUnclassifiedIo);

/** A patch as read: its text, or why it could not be read, and the file it came from (undefined: standard input). */
export type PatchRead =
  | { readonly _tag: "Read"; readonly text: string; readonly file: string | undefined }
  /** The bytes read are not UTF-8: a patch is JSON, which is UTF-8 text. */
  | { readonly _tag: "NotUtf8"; readonly file: string | undefined }
  | { readonly _tag: "Unreadable"; readonly reason: string; readonly file: string | undefined };

// The fields as the JSON document carries them: each rejected entry's problems as every other problem.
function jsonFields({ applied, unchanged, rejected }: ApplyFields): JsonFields {
  return {
    applied,
    unchanged,
    rejected: rejected.map(({ wire, problems }) => ({
      wire,
      problems: problems.map((problem) => jsonProblem(problem)),
    })),
  };
}

// The report as text: one line of counts; the rejected entries' problems go to stderr.
const textReport = (locale: string, fields: ApplyFields) =>
  `${locale}: ${fields.applied.length} applied, ${fields.unchanged.length} unchanged, ${fields.rejected.length} rejected\n`;

/**
 * Run `apply` and report it: with `json` only the JSON document on stdout, otherwise a line of counts on stdout and
 * every problem (the run's, then each rejected entry's) on stderr. Fails with `ProblemsFound` when the run was refused,
 * its write refused or lost, or any entry rejected.
 *
 * @param configPath - The absolute path of the project's `elmera-intl.json`.
 * @param read - The patch as read.
 * @param json - Whether stdout carries the JSON document.
 * @returns An effect that writes the report and fails with `ProblemsFound` unless every entry was applied or unchanged.
 */
export const runApply = /* @__PURE__ */ Effect.fn("elmera-intl.apply.report")(function* (
  configPath: string,
  read: PatchRead,
  json: boolean
) {
  const reporter = yield* Reporter;
  const parsed: ReturnType<typeof parsePatch> =
    read._tag === "Read"
      ? parsePatch(read.text)
      : read._tag === "NotUtf8"
        ? { _tag: "Invalid", reason: "is not UTF-8 text: save it as UTF-8" }
        : { _tag: "Invalid", reason: `cannot be read: ${read.reason}` };

  if (parsed._tag === "Invalid") {
    // A refusal carries no command fields, as the to-do list's does: nothing was judged.
    return yield* refuseCommand([patchInvalid(parsed.reason, read.file)], json);
  }

  const report = yield* applyReport(configPath, parsed.patch);

  if (report._tag === "Refused") {
    return yield* refuseCommand(report.problems, json);
  }

  const { problems, fields } = report;
  const shown = [...problems, ...fields.rejected.flatMap((rejected) => rejected.problems)];

  yield* json
    ? reporter.stdout(renderJsonDocument(shown.length === 0, problems, jsonFields(fields)))
    : Effect.andThen(reporter.stdout(textReport(parsed.patch.locale, fields)), printProblems(shown));

  if (shown.length > 0) {
    return yield* new ProblemsFound({ count: shown.length });
  }
});
