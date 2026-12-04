// Unit under test: checkVitestReport, the drift job's reading of a Vitest step's report: the consumer emit step's, with
// its selection (`^a consumer's `) and its /ui requirement (UI_EMIT_TEST), and the source step's, every test of two
// files. Oracle: the test names as Vitest 5.0.5 reports them, written out literally: today's /ui test title in
// packages/intl/test/public-surface.test.ts, and the titles #173's
// `it.each(CONSUMERS)("a consumer's inferred wrappers around %s (conditions %j) …")` renders, `%j` of `[]` being `[]`;
// and the count of tests a report lists as passed.
import { describe, expect, it } from "vitest";

import type { VitestReport } from "../effect-drift-vitest.ts";
import { checkVitestReport, UI_EMIT_TEST } from "../effect-drift-vitest.ts";

const FILE = "test/public-surface.test.ts";
const SELECTION = { pattern: /^a consumer's /u, required: [UI_EMIT_TEST] } as const;

const TODAY_UI =
  "a consumer's exported effect/ui app root and intlOf helpers emit their types through public subpaths";
const TODAY_HOOKS =
  "a consumer's inferred wrappers around /next's and /start's useLocaleSwitch each emit their own host's LocaleSwitch";
const PR_173_UI =
  "a consumer's inferred wrappers around ./ui (conditions []) emit their types through public subpaths";
const PR_173_EFFECT =
  "a consumer's inferred wrappers around ./effect (conditions []) emit their types through public subpaths";
const PR_173_REACT_SERVER =
  'a consumer\'s inferred wrappers around ./react (conditions ["react-server"]) emit their types through public subpaths';
const UNSELECTED = "%s exports its public runtime names";

/** A report of one file's tests, each with its status. */
function report(tests: ReadonlyArray<readonly [string, string]>): VitestReport {
  return {
    testResults: [
      {
        name: `/repo/packages/intl/${FILE}`,
        assertionResults: tests.map(([fullName, status]) => ({ fullName, title: fullName, status })),
      },
    ],
  };
}

describe("checkVitestReport with the consumer emit step's selection", () => {
  it("passes today's tests, the /ui one by its current title", () => {
    const verdict = checkVitestReport(
      [FILE],
      SELECTION,
      report([
        [TODAY_HOOKS, "passed"],
        [TODAY_UI, "passed"],
        [UNSELECTED, "skipped"],
      ])
    );

    expect(verdict).toEqual({ passed: 2, problems: [] });
  });

  it("passes #173's parameterized tests, the /ui one by its rendered title", () => {
    const verdict = checkVitestReport(
      [FILE],
      SELECTION,
      report([
        [PR_173_EFFECT, "passed"],
        [PR_173_REACT_SERVER, "passed"],
        [PR_173_UI, "passed"],
      ])
    );

    expect(verdict).toEqual({ passed: 3, problems: [] });
  });

  it("fails when only the ./effect case passed: it is no /ui test", () => {
    const verdict = checkVitestReport([FILE], SELECTION, report([[PR_173_EFFECT, "passed"]]));

    expect(verdict).toEqual({ passed: 1, problems: [`no test that passed matches ${String(UI_EMIT_TEST)}`] });
  });

  it("fails a skipped /ui test, as skipped and as the requirement missing, under either title", () => {
    for (const title of [TODAY_UI, PR_173_UI]) {
      const verdict = checkVitestReport(
        [FILE],
        SELECTION,
        report([
          [PR_173_EFFECT, "passed"],
          [title, "skipped"],
        ])
      );

      expect(verdict).toEqual({
        passed: 1,
        problems: [`${FILE}: ${title} skipped`, `no test that passed matches ${String(UI_EMIT_TEST)}`],
      });
    }
  });

  it("fails any selected test that did not pass, though the /ui one did", () => {
    const verdict = checkVitestReport(
      [FILE],
      SELECTION,
      report([
        [PR_173_UI, "passed"],
        [PR_173_REACT_SERVER, "failed"],
      ])
    );

    expect(verdict).toEqual({ passed: 1, problems: [`${FILE}: ${PR_173_REACT_SERVER} failed`] });
  });

  it("matches the /ui title whole, not a longer or shorter one", () => {
    expect(UI_EMIT_TEST.test(`${PR_173_UI} (again)`)).toBe(false);
    expect(UI_EMIT_TEST.test(`x ${TODAY_UI}`)).toBe(false);
    expect(
      UI_EMIT_TEST.test(
        "a consumer's inferred wrappers around ./ui-x (conditions []) emit their types through public subpaths"
      )
    ).toBe(false);
  });
});

describe("checkVitestReport with the source step's selection", () => {
  it("counts each passed test, though two files share a test's name", () => {
    // test/effect.test.ts and test/ui.test.ts as the source step runs them, each with one test of this name: two tests
    // ran and passed, so the count is two, not the one name they share.
    const shared = "uses the configured time zone";
    const verdict = checkVitestReport(
      ["test/effect.test.ts", "test/ui.test.ts"],
      { required: [] },
      {
        testResults: ["test/effect.test.ts", "test/ui.test.ts"].map((file) => ({
          name: `/repo/packages/intl/${file}`,
          assertionResults: [{ fullName: shared, title: shared, status: "passed" }],
        })),
      }
    );

    expect(verdict).toEqual({ passed: 2, problems: [] });
  });
});
