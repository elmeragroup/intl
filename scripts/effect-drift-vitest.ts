/**
 * How the drift job (`scripts/effect-drift.ts`) reads a Vitest run back: its JSON report against the tests the step
 * selected and the ones it requires. Pure: the report comes in parsed.
 */

/** The fields of Vitest's JSON report the steps read. */
export type VitestReport = {
  /** One entry per test file. */
  readonly testResults?: ReadonlyArray<{
    /** The file's absolute path. */
    readonly name?: string;
    /** Each test of the file. */
    readonly assertionResults?: ReadonlyArray<{
      /** The test's name with its describe blocks', as `--testNamePattern` matches it. */
      readonly fullName?: string;
      /** The test's own name. */
      readonly title?: string;
      /** `passed`, `failed`, `skipped`, `pending` or `todo`. */
      readonly status?: string;
    }>;
  }>;
};

/** Which tests of the files a Vitest step selects, and which must be among those that passed. */
export type VitestSelection = {
  /** A name pattern (`--testNamePattern`); every test when absent. */
  readonly pattern?: RegExp;
  /** Tests that must have passed, each a pattern one passed test's full name matches. */
  readonly required: ReadonlyArray<RegExp>;
};

/**
 * The /ui consumer emit test the emit step requires, by its full name, under either title it has: today's, or the one
 * #173 renders from its parameterized `it.each(CONSUMERS)("a consumer's inferred wrappers around %s (conditions %j) …")`
 * for the `./ui` subpath (no conditions, so `[]`). Anchored at both ends, so the `./effect` case or any other subpath's
 * does not satisfy it.
 */
export const UI_EMIT_TEST =
  /^(?:a consumer's exported effect\/ui app root and intlOf helpers|a consumer's inferred wrappers around \.\/ui \(conditions \[\]\)) emit their types through public subpaths$/u;

/** The tests that passed, and what the step requires that the report does not show. */
export type VitestVerdict = {
  /** How many selected tests passed. */
  readonly passed: number;
  /** Each reason the step fails; empty when it passes. */
  readonly problems: ReadonlyArray<string>;
};

/**
 * Every test the selection names (each file's, or the ones whose full name matches the pattern) must have passed, none
 * skipped, pending or todo; each file must have selected one; and each required pattern must match a test that passed.
 *
 * @param files - The test files run, relative to the package.
 * @param selection - The name pattern and the required tests.
 * @param report - Vitest's JSON report.
 * @returns How many passed, and every problem.
 */
export function checkVitestReport(
  files: ReadonlyArray<string>,
  selection: VitestSelection,
  report: VitestReport
): VitestVerdict {
  const results = report.testResults ?? [];
  // Counted apart from the names: two files can each have a test of the same name, and both count.
  let passed = 0;
  const passedNames = new Set<string>();
  const problems: Array<string> = [];

  for (const file of files) {
    const result = results.find(({ name }) => name?.endsWith(`/${file}`) === true);
    const selected = (result?.assertionResults ?? []).filter(
      ({ fullName, title }) => selection.pattern?.test(fullName ?? title ?? "") ?? true
    );

    if (selected.length === 0) {
      problems.push(`${file}: no test selected`);
    }

    for (const { fullName, title, status } of selected) {
      const name = fullName ?? title ?? "(unnamed)";

      if (status === "passed") {
        passed += 1;
        passedNames.add(name);
      } else {
        problems.push(`${file}: ${name} ${String(status)}`);
      }
    }
  }

  for (const required of selection.required) {
    if (![...passedNames].some((name) => required.test(name))) {
      problems.push(`no test that passed matches ${String(required)}`);
    }
  }

  return { passed, problems };
}
