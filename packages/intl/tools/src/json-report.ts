// The CLI's `--json` document, one envelope for every command: `{ schemaVersion, ok, problems, …the command's fields }`.
// Tooling parses it, so its shape changes only additively within a schema version.

import { hashKey } from "@elmeragroup/intl/internal/message";

import type { InitFields } from "./agent-init";
import type { ApplyFields } from "./apply";
import type { CommandReport } from "./commands";
import type { Problem } from "./problem";
import type { TodoFields, TodoItem } from "./todo";

/**
 * A command's own fields in its `--json` document, after the envelope's: `extract` and `check`'s report, `todo`'s,
 * `apply`'s, `init`'s, or none (a refusal of a command that leaves its fields empty).
 */
type CommandFields =
  | Omit<CommandReport, "problems">
  | TodoFields
  | ApplyFields
  | InitFields
  | Record<string, never>;

/** The version of the `--json` document's shape. */
const SCHEMA_VERSION = 1;

/** A problem as the JSON document carries it: a keyed one with its wire key beside its key. */
type JsonProblem = Problem & {
  /** The wire key the compiled catalog indexes the message by; only on a problem with a non-empty `key`. */
  readonly wire: string | undefined;
};

// Every problem's fields in the README's order, `wire` right after `key`. JSON.stringify drops a field that is
// undefined, so a file-level problem (no key, or an empty one: a PO the compiler cannot read) carries no `wire`. A
// field added to `Problem` fails the type-check here until it is listed, so none drops out of the document unseen.
function jsonProblem({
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

// A to-do item in the plan's order, its problems as every other problem (`wire` included, so `wire` has one source).
// A field added to `TodoItem` fails the type-check here until it is listed.
function jsonItem({
  wire,
  source,
  context,
  translation,
  basis,
  problems,
  tags,
  sites,
  ...unlisted
}: TodoItem) {
  unlisted satisfies Record<string, never>;

  return {
    wire,
    source,
    context,
    translation,
    basis,
    problems: problems.map((problem) => jsonProblem(problem)),
    tags,
    sites: sites.map(({ file, line, column }) => ({ file, line, column })),
  };
}

// The command's fields as the document carries them: every problem in them as the envelope's are.
function jsonFields(fields: CommandFields) {
  if ("items" in fields) {
    return { ...fields, items: fields.items.map((item) => jsonItem(item)) };
  }

  if ("rejected" in fields) {
    const { applied, unchanged, rejected } = fields;

    return {
      applied,
      unchanged,
      rejected: rejected.map(({ wire, problems }) => ({
        wire,
        problems: problems.map((problem) => jsonProblem(problem)),
      })),
    };
  }

  return fields;
}

/**
 * A command's `--json` document: the schema version, `ok`, the problems (each keyed one with its `wire`), then the
 * command's own fields in their order, two-space indented, with a trailing newline.
 *
 * @param ok - Whether the command succeeded.
 * @param problems - The problems it reports.
 * @param fields - The command's own fields.
 * @returns The document's text.
 */
export function renderJsonDocument(
  ok: boolean,
  problems: ReadonlyArray<Problem>,
  fields: CommandFields
): string {
  return `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ok, problems: problems.map((problem) => jsonProblem(problem)), ...jsonFields(fields) }, null, 2)}\n`;
}
