// `elmera-intl explain <code>`: the page of a problem code, as the package ships it in `docs/problems`, and
// `elmera-intl explain agents`: the agent guide, `docs/agents.md`. Only the CLI loads this module; problem.ts, which the loaders print problems with, stays a leaf that imports nothing.

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { fileURLToPath } from "node:url";

import type { ProblemCode } from "./problem";
import { PROBLEM_CODES } from "./problem";

// How far a mistyped code may be from a real one to be suggested: a typo or two, a dropped word ending.
const NEAR = 3;

/** An argument that names a problem code. */
export type KnownProblemCode = {
  /** The tag. */
  readonly _tag: "KnownProblemCode";
  /** The code. */
  readonly code: ProblemCode;
};

/** An argument that names no problem code, with the codes it is near (none when it is near none). */
export type UnknownProblemCode = {
  /** The tag. */
  readonly _tag: "UnknownProblemCode";
  /** The codes nearest to it, in the registry's order; empty when none is near. */
  readonly nearest: ReadonlyArray<ProblemCode>;
};

/**
 * Read a problem code from a command-line argument. Only a code in the registry names a page, so the argument never
 * reaches a path.
 *
 * @param given - The argument.
 * @returns The code, or `UnknownProblemCode` with the codes nearest to it.
 */
export function parseProblemCode(given: string): KnownProblemCode | UnknownProblemCode {
  const code = PROBLEM_CODES.find((candidate) => candidate === given);

  if (code !== undefined) {
    return { _tag: "KnownProblemCode", code };
  }

  // Near: a code that contains the argument, or one within a few edits of it, ignoring case. Every code at the least
  // distance is named, in the registry's order.
  const folded = given.toLowerCase();
  const distances = PROBLEM_CODES.map((candidate) => {
    const lower = candidate.toLowerCase();

    return { candidate, distance: lower.includes(folded) ? 0 : editDistance(folded, lower) };
  });
  const least = Math.min(...distances.map(({ distance }) => distance));
  const nearest =
    least > NEAR
      ? []
      : distances.filter(({ distance }) => distance === least).map(({ candidate }) => candidate);

  return { _tag: "UnknownProblemCode", nearest };
}

// Levenshtein distance between two strings, by UTF-16 code unit.
function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = (previous[column - 1] ?? 0) + (left[row - 1] === right[column - 1] ? 0 : 1);
      current.push(Math.min((previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1, substitution));
    }
    previous = current;
  }

  return previous[right.length] ?? 0;
}

/**
 * The page of a problem code, as shipped: what the problem means, why it fails, and the fix. A page missing from the
 * package is a defect of its build, so its read failing stays one.
 *
 * @param code - The problem code.
 * @returns The page's text, byte for byte.
 */
export const problemPage = /* @__PURE__ */ Effect.fn("elmera-intl.explain")(function* (code: ProblemCode) {
  return yield* shippedDoc(`problems/${code}.md`);
});

/** The topic `explain` prints beside the problem codes: the agent guide. */
export const AGENTS_TOPIC = "agents";

/**
 * The agent guide, as shipped (`docs/agents.md`): the loop from `extract` to `check` a coding agent runs, and the
 * contracts it works under.
 *
 * @returns The guide's text, byte for byte.
 */
export const agentsGuide = /* @__PURE__ */ Effect.fn("elmera-intl.explain.agents")(function* () {
  return yield* shippedDoc("agents.md");
});

// A page under the package's `docs`. Two directories up from this module wherever it runs: `tools/src` in the workspace,
// and the flat `dist/tools` of the build, which holds every chunk at its top level. Both sit two levels below the
// package root, beside `docs`. A page missing from the package is a defect of its build, so its read failing stays one.
const shippedDoc = (path: string) =>
  FileSystem.FileSystem.use((files) =>
    files.readFileString(fileURLToPath(new URL(`../../docs/${path}`, import.meta.url)))
  ).pipe(Effect.orDie);
