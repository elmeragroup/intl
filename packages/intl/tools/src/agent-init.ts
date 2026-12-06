// `elmera-intl init --agent`: writes the project's agent block, the loop a coding agent follows, into `AGENTS.md` beside
// `elmera-intl.json`. The block sits between two markers, so a rerun replaces only it and keeps the rest of the file the
// user and other tools wrote. The CLI (cli-run.ts) is its only caller: the hosts never run it.
import * as Effect from "effect/Effect";
import { join } from "node:path";

import { CatalogFiles, sameBytes } from "./catalog-files";
import { dieOnUnclassifiedIo, refuseCommand } from "./command-run";
import { renderJsonDocument } from "./json-report";
import type { Problem } from "./problem";
import { readConfig } from "./project-config-read";
import { Reporter } from "./reporter";
import { decodeUtf8 } from "./utf8";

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

// A line break, in any of the three conventions: CRLF first, so it is one break, not a CR and an LF.
const LINE_BREAK = /\r\n|\r|\n/gu;

/** One line of the file: where it starts, its text, and the break that ends it (none on the last line). */
type Line = { readonly start: number; readonly content: string; readonly lineBreak: string };

// The file's lines, split once at each line break (LF, CRLF or a lone CR): the block's line break, the marker lines
// and the breaks the file ends with are all read from these, so they agree on what a break is.
function linesOf(text: string): ReadonlyArray<Line> {
  const lines: Array<Line> = [];
  let start = 0;
  for (const lineBreak of text.matchAll(LINE_BREAK)) {
    lines.push({ start, content: text.slice(start, lineBreak.index), lineBreak: lineBreak[0] });
    start = lineBreak.index + lineBreak[0].length;
  }

  lines.push({ start, content: text.slice(start), lineBreak: "" });

  return lines;
}

// How many line breaks end the text, up to `most`: the empty lines it ends with, after its first line.
function trailingBreaks(lines: ReadonlyArray<Line>, most: number): number {
  let count = 0;
  for (let index = lines.length - 1; index > 0 && count < most && lines[index]?.content === ""; index -= 1) {
    count += 1;
  }

  return count;
}

// Where each line that is a marker standing alone sits: the marker's own index in the text. A marker counts only as a
// whole line, ignoring the whitespace around it; one mentioned inside other text (a backticked
// `<!-- elmera-intl:start -->` in prose) is ordinary text.
function standaloneMarkers(lines: ReadonlyArray<Line>, marker: string): ReadonlyArray<number> {
  return lines.flatMap(({ start, content }) =>
    content.trim() === marker ? [start + content.indexOf(marker)] : []
  );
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
 * a line of its own (`standaloneMarkers`). Any other layout is `Invalid`. The block takes the file's first line break,
 * LF, CRLF or a lone CR, and a byte order mark at the file's start stays there. The action is `unchanged`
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
  const lines = linesOf(existing);
  const eol = lines.find(({ lineBreak }) => lineBreak !== "")?.lineBreak ?? "\n";
  const block = BLOCK.replaceAll("\n", eol);
  const starts = standaloneMarkers(lines, START);
  const ends = standaloneMarkers(lines, END);
  const [start] = starts;
  const [end] = ends;
  let text: string;

  if (start === undefined && end === undefined) {
    // After a blank line: as many line breaks as the file's end lacks for one, its own counted whatever their kind. A
    // lone CR the file ends with joins an LF written after it into one CRLF break, so when the LF block appends any
    // separator it takes one LF more; with none appended, the block's first character is no LF and joins nothing.
    const lacking = 2 - trailingBreaks(lines, 2);
    const joins = lacking > 0 && eol === "\n" && existing.endsWith("\r") ? 1 : 0;
    const separator = existing === "" ? "" : eol.repeat(lacking + joins);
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
  const content = yield* (yield* CatalogFiles).read(path);

  if (content === undefined) {
    return { _tag: "Absent" } as const;
  }

  const { bytes } = content;
  const text = decodeUtf8(bytes);

  return text === undefined ? ({ _tag: "NotUtf8" } as const) : ({ _tag: "Text", text, bytes } as const);
});

/** One try: the file read, planned and written while it still holds what was read, or the file changed meanwhile. */
type Attempt = { readonly _tag: "Done"; readonly report: InitReport } | { readonly _tag: "Changed" };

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

// Read the file, plan its text and, unless unchanged, write it through the catalogs' guarded writer
// (`CatalogFiles.write`): atomically, so an interrupted run leaves the old file or the new one, a symlinked file stays
// a link, the file keeps its mode, and a read-only one fails with `EACCES`, a crash as every I/O the commands do not
// classify. The writer reads the file again in the same synchronous call as the write, and once more right before its
// rename, and writes only while it holds the bytes the plan was made from, so an editor's save since is never written
// over, not even one of bytes that decode alike.
const attempt = /* @__PURE__ */ Effect.fnUntraced(function* (path: string) {
  const read = yield* readAgentsFile(path);

  if (read._tag === "NotUtf8") {
    return { _tag: "Done", report: refusal("is not UTF-8 text") } satisfies Attempt;
  }

  const plan = planBlock(read._tag === "Text" ? read.text : undefined);

  if (plan._tag === "Invalid") {
    return { _tag: "Done", report: refusal(plan.reason) } satisfies Attempt;
  }

  const done = {
    _tag: "Done",
    report: { _tag: "Done", fields: { file: path, action: plan.action } },
  } as const;

  if (plan.action === "unchanged") {
    return done satisfies Attempt;
  }

  const files = yield* CatalogFiles;
  const snapshot = read._tag === "Text" ? read.bytes : undefined;
  const outcome = yield* files.write({
    path,
    text: plan.text,
    guard: { _tag: "IfHolds", holds: (current) => sameBytes(current, snapshot) },
    others: [],
  });

  switch (outcome._tag) {
    case "Written":
    case "Unchanged":
      return done satisfies Attempt;
    case "Changed":
      return { _tag: "Changed" } satisfies Attempt;
    case "Shared":
      // No other path is passed, so no other file can be the one written.
      return yield* Effect.die(new Error(`${path} was refused as another catalog's file, with none named`));
  }
});

// The file beside the config, planned and written (`attempt`). When it changed between the read and the write, it is
// read and planned once more from its new text; a second change writes nothing and fails as a crash (exit 2), telling
// the user to rerun: another writer kept saving it.
const initReport = /* @__PURE__ */ Effect.fn("elmera-intl.init")(function* (configPath: string) {
  const loaded = yield* readConfig(configPath);

  if (loaded._tag === "ConfigInvalid") {
    return { _tag: "Refused", problems: [loaded.problem] } satisfies InitReport;
  }

  const path = join(loaded.config.root, AGENTS_MD);
  const first = yield* attempt(path);

  if (first._tag === "Done") {
    return first.report;
  }

  const second = yield* attempt(path);

  if (second._tag === "Done") {
    return second.report;
  }

  return yield* Effect.die(
    new Error(
      `${path} changed while init --agent wrote it, on the retry too; nothing was written. Rerun \`elmera-intl init --agent\` once nothing else is saving it`
    )
  );
}, dieOnUnclassifiedIo);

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
    return yield* refuseCommand(report.problems, json);
  }

  const { file, action } = report.fields;

  yield* reporter.stdout(json ? renderJsonDocument(true, [], report.fields) : `${file}: ${action}\n`);
});
