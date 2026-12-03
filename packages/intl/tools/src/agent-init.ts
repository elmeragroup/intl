// `elmera-intl init --agent`: writes the project's agent block, the loop a coding agent follows, into `AGENTS.md` beside
// `elmera-intl.json`. The block sits between two markers, so a rerun replaces only it and keeps the rest of the file the
// user and other tools wrote. The CLI (cli-run.ts) is its only caller: the hosts never run it.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { join } from "node:path";

import { decodeUtf8, ioEdge, platformFailed } from "./catalog-files";
import { NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "./catalog-write";
import { printProblems, ProblemsFound } from "./command-run";
import { renderJsonDocument } from "./json-report";
import type { Problem } from "./problem";
import { readConfig } from "./project-config-read";
import { Reporter } from "./reporter";

/** The file the block goes in, beside the config: the name coding agents read, not ours to prefix. */
const AGENTS_MD = "AGENTS.md";

const START = "<!-- elmera-intl:start -->";
const END = "<!-- elmera-intl:end -->";

// The block, markers included, with LF line breaks. It names commands only, never a path: the agent runs them from the
// directory that holds the config, whatever the project's layout, and passes `--config` when the config is elsewhere.
// Every command and flag here is one `cli-run.ts` parses.
const BLOCK = `${START}
## Translations (elmera-intl)

- Write UI text in English, with \`<T>\` or \`useT\`. Never edit a locale's PO catalog by hand.
- If the project's config is not the \`elmera-intl.json\` in the directory you run commands from, pass \`--config <path>\` to every command below but \`explain\`, which reads no project.
- After changing UI text, run \`elmera-intl extract\`.
- Run \`elmera-intl todo --json\` to see which locales have work left.
- For each locale with work, run \`elmera-intl todo --locale <locale> --json\`, translate its items into a patch, and run \`elmera-intl apply <patch file> --json\`. Fix each rejected entry and apply again. Repeat until \`elmera-intl todo --locale <locale> --json\` reports \`"remaining": 0\`.
- Then run \`elmera-intl check\`, which must pass.
- \`elmera-intl explain agents\` prints the full guide: the patch, what \`apply\` answers, and the rules it judges by.
${END}`;

/** What `init --agent` did to the file. */
export type InitAction = "created" | "updated" | "unchanged";

/** `init --agent`'s own fields in its `--json` document. A refusal carries none. */
export type InitFields = {
  /** The absolute path of the file, as `extract` names the catalogs it wrote. */
  readonly file: string;
  readonly action: InitAction;
};

/** The file's next text, or why its markers leave no block to replace. */
type BlockPlan =
  | { readonly _tag: "Write"; readonly action: InitAction; readonly text: string }
  | { readonly _tag: "Invalid"; readonly reason: string };

// Where each line that is a marker standing alone sits: the marker's own index in the text. A marker counts only as a
// whole line, ignoring the whitespace around it and the line ending; one mentioned inside other text (a backticked
// `<!-- elmera-intl:start -->` in prose) is ordinary text.
function standaloneMarkers(text: string, marker: string): ReadonlyArray<number> {
  const found: Array<number> = [];
  let lineStart = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === marker) {
      found.push(lineStart + line.indexOf(marker));
    }

    lineStart += line.length + 1;
  }

  return found;
}

// What is wrong with a marker layout that is neither none nor one start line before one end line.
function layoutProblem(starts: number, ends: number): string {
  if (starts > 1 || ends > 1) {
    return `holds ${starts} start and ${ends} end markers`;
  }

  return starts === 1
    ? "has a start marker without an end marker"
    : "has an end marker without a start marker";
}

/**
 * The file's next text: the block alone for a file that does not exist; the file, a blank line, then the block for
 * one without marker lines (an empty file gets the block alone); and, for exactly one start marker line before exactly
 * one end marker line, the file with only the span from the one marker to the other replaced. A marker counts only as
 * a line of its own (`standaloneMarkers`). Any other layout is `Invalid`. A file whose first line break is CRLF gets
 * the block with CRLF line breaks, and a byte order mark at the file's start stays there. The action is `unchanged`
 * when the text would be the file's own.
 *
 * @param existing - The file's text; undefined when it does not exist.
 * @returns The next text and what it does, or why the markers are refused.
 */
function planBlock(existing: string | undefined): BlockPlan {
  if (existing === undefined) {
    return { _tag: "Write", action: "created", text: `${BLOCK}\n` };
  }

  // A byte order mark needs no case of its own: an append keeps it as the file's first character, and `trim` reads it
  // as whitespace before a marker on the first line, which the replacement keeps as it keeps an indent.
  const firstBreak = existing.indexOf("\n");
  const eol = firstBreak > 0 && existing[firstBreak - 1] === "\r" ? "\r\n" : "\n";
  const block = BLOCK.replaceAll("\n", eol);
  const starts = standaloneMarkers(existing, START);
  const ends = standaloneMarkers(existing, END);
  const [start] = starts;
  const [end] = ends;
  let text: string;

  if (start === undefined && end === undefined) {
    // After a blank line: as many line breaks as the file's end lacks for one.
    const separator =
      existing === "" || existing.endsWith(`${eol}${eol}`) ? "" : existing.endsWith(eol) ? eol : `${eol}${eol}`;
    text = `${existing}${separator}${block}${eol}`;
  } else if (starts.length === 1 && ends.length === 1 && start !== undefined && end !== undefined) {
    if (end < start) {
      return { _tag: "Invalid", reason: "has its end marker before its start marker" };
    }

    text = `${existing.slice(0, start)}${block}${existing.slice(end + END.length)}`;
  } else {
    return { _tag: "Invalid", reason: layoutProblem(starts.length, ends.length) };
  }

  return { _tag: "Write", action: text === existing ? "unchanged" : "updated", text };
}

/** What an `init --agent` run did: refused, or wrote (or kept) the file. */
type InitReport =
  | { readonly _tag: "Refused"; readonly problems: ReadonlyArray<Problem> }
  | { readonly _tag: "Done"; readonly fields: InitFields };

// The file's text as it is now: undefined when it does not exist (as the file system says: a dangling link is no file
// yet, and the write creates its target), or `NotUtf8` when its bytes are not UTF-8, which no plan may rewrite.
const readAgentsFile = /* @__PURE__ */ Effect.fnUntraced(function* (path: string) {
  const files = yield* FileSystem.FileSystem;
  const bytes = yield* files.exists(path).pipe(
    Effect.flatMap((exists) => (exists ? files.readFile(path) : Effect.undefined)),
    Effect.mapError(platformFailed("read"))
  );

  if (bytes === undefined) {
    return { _tag: "Absent" } as const;
  }

  const text = decodeUtf8(bytes);

  return text === undefined ? ({ _tag: "NotUtf8" } as const) : ({ _tag: "Text", text } as const);
});

const refusal = (reason: string): InitReport => ({
  _tag: "Refused",
  problems: [
    {
      code: "AgentsBlockInvalid",
      message: `${AGENTS_MD} ${reason}`,
      fix: `keep exactly one ${START} line before one ${END} line around the elmera-intl block, or remove every marker to have the block appended, then run \`elmera-intl init --agent\` again`,
      file: AGENTS_MD,
    },
  ],
});

// The file beside the config, planned and, unless unchanged, written: atomically, through the catalogs' writer
// (`writeCatalogFile`), so an interrupted run leaves the old file or the new one, a symlinked file stays a link, the
// file keeps its mode, and a read-only one fails with `EACCES`, a crash as every I/O the commands do not classify. A
// file that is not UTF-8 is refused before any plan: a lenient decoding would write U+FFFD over its bytes.
const initReport = /* @__PURE__ */ Effect.fn("elmera-intl.init")(
  function* (configPath: string) {
    const loaded = yield* readConfig(configPath);

    if (loaded._tag === "ConfigInvalid") {
      return { _tag: "Refused", problems: [loaded.problem] } satisfies InitReport;
    }

    const path = join(loaded.config.root, AGENTS_MD);
    const read = yield* readAgentsFile(path);

    if (read._tag === "NotUtf8") {
      return refusal("is not UTF-8 text");
    }

    const plan = planBlock(read._tag === "Text" ? read.text : undefined);

    if (plan._tag === "Invalid") {
      return refusal(plan.reason);
    }

    if (plan.action !== "unchanged") {
      yield* ioEdge("write", () => {
        writeCatalogFile(NODE_CATALOG_WRITE_OPS, path, plan.text);
      });
    }

    return { _tag: "Done", fields: { file: path, action: plan.action } } satisfies InitReport;
  },
  /* @__PURE__ */ Effect.catchTag("ProjectIoFailed", (failure) => Effect.die(failure.cause))
);

/**
 * Run `init --agent` and report it: with `json` only the JSON document on stdout, otherwise one line naming the file
 * and what was done on stdout, and a refusal's problems on stderr. Created, updated and unchanged all succeed; a
 * config that does not load or a marker layout it cannot replace fails with `ProblemsFound`, the file untouched.
 *
 * @param configPath - The absolute path of the project's `elmera-intl.json`.
 * @param json - Whether stdout carries the JSON document.
 * @returns An effect that writes the report and fails with `ProblemsFound` on a refusal.
 */
export const runInit = /* @__PURE__ */ Effect.fn("elmera-intl.init.report")(function* (
  configPath: string,
  json: boolean
) {
  const reporter = yield* Reporter;
  const report = yield* initReport(configPath);

  if (report._tag === "Refused") {
    yield* json
      ? reporter.stdout(renderJsonDocument(false, report.problems, {}))
      : printProblems(report.problems);

    return yield* new ProblemsFound({ count: report.problems.length });
  }

  const { file, action } = report.fields;

  yield* reporter.stdout(json ? renderJsonDocument(true, [], report.fields) : `${file}: ${action}\n`);
});
