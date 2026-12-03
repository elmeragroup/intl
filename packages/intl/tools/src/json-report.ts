// The CLI's `--json` document, one envelope for every command: `{ schemaVersion, ok, problems, …the command's fields }`.
// Tooling parses it, so its shape changes only additively within a schema version.

import { hashKey } from "@elmeragroup/intl/internal/message";

import type { Problem } from "./problem";

/**
 * A command's own fields in its `--json` document, after the envelope's, each problem in them already as
 * `jsonProblem` gives it: the command projects its own fields, so this module knows no command's shape. A refusal of a
 * command that leaves its fields empty passes none.
 */
export type JsonFields = { readonly [field: string]: JsonValue };

/** A value the document carries, as JSON.stringify writes it (an undefined field is dropped). */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<JsonValue>
  | { readonly [field: string]: JsonValue };

/** The version of the `--json` document's shape. */
const SCHEMA_VERSION = 1;

/** A problem as the JSON document carries it: a keyed one with its wire key beside its key. */
export type JsonProblem = Problem & {
  /** The wire key the compiled catalog indexes the message by; only on a problem with a non-empty `key`. */
  readonly wire: string | undefined;
};

/**
 * A problem as the JSON document carries it: every field in the README's order, `wire` right after `key`.
 * JSON.stringify drops a field that is undefined, so a file-level problem (no key, or an empty one: a PO the compiler
 * cannot read) carries no `wire`. A field added to `Problem` fails the type-check here until it is listed, so none
 * drops out of the document unseen.
 *
 * @param problem - The problem.
 * @returns It as the document carries it.
 */
export function jsonProblem({
  code,
  message,
  fix,
  file,
  line,
  column,
  locale,
  key,
  ...unlisted
}: Problem): JsonProblem {
  unlisted satisfies Record<string, never>;
  const wire = key === undefined || key === "" ? undefined : hashKey(key);

  return { code, message, fix, file, line, column, locale, key, wire };
}

/**
 * A command's `--json` document: the schema version, `ok`, the problems (each keyed one with its `wire`), then the
 * command's own fields in their order, two-space indented, with a trailing newline.
 *
 * @param ok - Whether the command succeeded.
 * @param problems - The problems it reports.
 * @param fields - The command's own fields, projected by the command.
 * @returns The document's text.
 */
export function renderJsonDocument(
  ok: boolean,
  problems: ReadonlyArray<Problem>,
  fields: JsonFields
): string {
  return `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ok, problems: problems.map((problem) => jsonProblem(problem)), ...fields }, null, 2)}\n`;
}
