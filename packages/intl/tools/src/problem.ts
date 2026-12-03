// A problem the tools report, and its one printed form. A leaf: the loaders print problems too, and importing this
// from the CLI would load the CLI, its commands and the watcher into every loader worker.

/**
 * Every problem code the tools report, in one closed list. Each has its page, `docs/problems/<code>.md`, which
 * `elmera-intl explain <code>` prints; a code joins this list with its page (tools/test/problem-pages.test.ts).
 */
export const PROBLEM_CODES = [
  "AgentsBlockInvalid",
  "ArgumentKindConflict",
  "ArgumentKindMismatch",
  "ArmProbeMismatch",
  "CatalogChanged",
  "CatalogClimbsMissing",
  "CatalogCodecMismatch",
  "CatalogDuplicateEntry",
  "CatalogInvalid",
  "CatalogMissing",
  "CatalogOutOfSync",
  "CatalogShared",
  "CatalogUnreadable",
  "ConfigInvalid",
  "EmptyMessage",
  "EntryAlreadyTranslated",
  "EntryChanged",
  "EntryUnknown",
  "ExactCaseDropped",
  "ExtractFailed",
  "FormatsInvalid",
  "IgnoreSameUnused",
  "IncludeUnmatched",
  "KeyCollision",
  "LocaleNotTranslatable",
  "OutsideTurbopackRoots",
  "PatchInvalid",
  "PlaceholderMismatch",
  "PluralCategoryUnreachable",
  "PluralCountDropped",
  "SerializerMismatch",
  "SourceInvalid",
  "SourceUnformattable",
  "SyncFailed",
  "TagMismatch",
  "TranslationIdenticalToSource",
  "TranslationInvalid",
  "TranslationMissing",
  "TranslationUnformattable",
  "WatchFailed",
] as const;

/** A problem code: stable, and explained by `elmera-intl explain <code>`. */
export type ProblemCode = (typeof PROBLEM_CODES)[number];

/** A problem the CLI reports, with the fix it names. */
export type Problem = {
  /** Stable identifier for tooling, explained by `elmera-intl explain <code>`. */
  readonly code: ProblemCode;
  readonly message: string;
  /** What to do about it. */
  readonly fix: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly locale?: string;
  readonly key?: string;
};

/**
 * A problem as the CLI prints it: location, code, message, key, and the fix on its own line.
 *
 * @param problem - The problem.
 * @returns Human-readable text, without a trailing newline.
 */
export function describeProblem(problem: Problem): string {
  const where = [problem.file, problem.line, problem.column].filter((part) => part !== undefined).join(":");
  const key = problem.key === undefined ? "" : ` [${JSON.stringify(problem.key)}]`;

  return `${where ? `${where}: ` : ""}${problem.code}: ${problem.message}${key}\n  fix: ${problem.fix}`;
}
