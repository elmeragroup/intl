// The `elmera-intl` executable's program: the arguments parse into a command line, read once left to right by the
// command's own parser (`COMMANDS`), a one-shot command runs through command-run.ts (which the hosts call directly), a
// watch runs until a signal stops it, the to-do list prints translation work, `apply` writes it and `init --agent`
// writes the agent block (from modules only the CLI loads), and `explain` prints a problem's page or the agent guide. Standard input is read here, for `apply`
// alone: it reaches no module the hosts load.

import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import type * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Buffer } from "node:buffer";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import process from "node:process";

import { runInit } from "./agent-init";
import type { PatchRead, PatchSource } from "./apply";
import { runApply } from "./apply";
import { decodeUtf8, nodeSyncError } from "./catalog-files";
import type { OneShotCommand } from "./command-run";
import { printProblems, ProblemsFound, reportCrash, runOnce } from "./command-run";
import { AGENTS_TOPIC, agentsGuide, parseProblemCode, problemPage } from "./explain";
import type { ProblemCode } from "./problem";
import { PROBLEM_CODES } from "./problem";
import { CONFIG_FILE } from "./project-config";
import { readConfigSnapshot } from "./project-config-read";
import type { ReporterIo } from "./reporter";
import { Reporter } from "./reporter";
import type { TodoRequest } from "./todo";
import { runTodo } from "./todo";
import type { SyncResult, WatchMode } from "./watch";
import { hostServices, MAX_POLL_MS, MIN_POLL_MS, pollEvery } from "./watch";
import { followConfig } from "./watch-follow";

/** The directory the default config path resolves in. */
export type CliOptions = {
  /** Directory the default config path is resolved in. */
  readonly cwd: string;
};

/** Where the CLI writes and resolves paths from. */
export type CliIo = ReporterIo & CliOptions;

const USAGE = `usage: elmera-intl <extract|check> [--json] [--config <path to ${CONFIG_FILE}>]
       elmera-intl extract --watch [--poll <ms>] [--config <path to ${CONFIG_FILE}>]
       elmera-intl todo [--locale <locale> [--limit <n>]] [--json] [--config <path to ${CONFIG_FILE}>]
       elmera-intl apply [<patch file> | -] [--json] [--config <path to ${CONFIG_FILE}>]
       elmera-intl init --agent [--json] [--config <path to ${CONFIG_FILE}>]
       elmera-intl explain <problem code | ${AGENTS_TOPIC}>`;

/** Arguments the CLI refuses, with the reason it prints above the usage text. Exit code 2. */
export class UsageError
  extends /* @__PURE__ */ Schema.TaggedError<UsageError>()("UsageError", { reason: Schema.String })
{
  /** Usage errors exit 2, apart from 1, "problems found". */
  override readonly [Runtime.errorExitCode] = 2;
}

/** Every way the program fails, each carrying its exit code. */
export type CliFailure = UsageError | ProblemsFound;

/** A command line the CLI runs, its config path as given (the program resolves it in the working directory). */
type CommandLine =
  | {
      readonly _tag: "Once";
      readonly command: OneShotCommand;
      readonly json: boolean;
      readonly config: string;
    }
  | { readonly _tag: "Watch"; readonly config: string; readonly mode: WatchMode }
  | { readonly _tag: "Todo"; readonly request: TodoRequest; readonly json: boolean; readonly config: string }
  | { readonly _tag: "Apply"; readonly patch: PatchSource; readonly json: boolean; readonly config: string }
  | { readonly _tag: "Init"; readonly json: boolean; readonly config: string }
  | { readonly _tag: "Explain"; readonly topic: ProblemCode | typeof AGENTS_TOPIC };

const WATCH_WITHOUT_EXTRACT = "--watch goes with extract only, without --json";
const POLL_WITHOUT_WATCH = "--poll goes with extract --watch only";

const refuse = (reason: string) => new UsageError({ reason });

// A `--poll` value as its watch mode: digits only (`-5`, `1e3` and `1.5` are no interval), within the poller's range.
function parsePoll(value: string): WatchMode | UsageError {
  if (!/^\d+$/u.test(value)) {
    return refuse("--poll needs an interval in milliseconds, such as --poll 200");
  }

  const mode = pollEvery(Number(value));

  return mode._tag === "PollIntervalOutOfRange"
    ? refuse(`--poll ${value}: the interval must be between ${MIN_POLL_MS} and ${MAX_POLL_MS} milliseconds`)
    : mode;
}

/**
 * `extract` and `check`'s syntax: the command, then each flag once, a flag's value as the next argument, and every argument one
 * whole token (no `--flag=value`, no `--` terminator, no `-abc` cluster). The line is read left to right and the first
 * syntax error wins. An invalid `--poll` value is judged where it is read, so it wins over an error in a later
 * argument. The rules between flags apply after the whole line is read.
 */
function parseRun(command: OneShotCommand, rest: ReadonlyArray<string>): CommandLine | UsageError {
  let json = false;
  let watch = false;
  let config = CONFIG_FILE;
  let poll: WatchMode | undefined;
  // The flags given so far: a second of any is a repeat.
  const given = new Set<string>();
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    const value = rest[index + 1];

    if (given.has(arg)) {
      return refuse(`unexpected argument: ${arg}`);
    }

    given.add(arg);

    // Every command reads every flag, so that a flag used with the wrong command gets its own reason (`check --watch`),
    // not "unexpected argument". The booleans are presence-only: `--no-json`, `--json=…` and a following `false` are
    // arguments no case knows.
    switch (arg) {
      case "--json": {
        json = true;
        break;
      }
      case "--watch": {
        watch = true;
        break;
      }
      case "--config": {
        // `--config` takes the next argument unless that starts with `--`: `-x` is a path, `--draft.json` is not.
        if (value === undefined || value.startsWith("--")) {
          return refuse("--config needs a path");
        }

        config = value;
        index += 1;
        break;
      }
      case "--poll": {
        // `--poll` takes the next argument, or none at the end, as its value, whatever it reads like.
        const parsed = parsePoll(value ?? "");

        if (parsed._tag === "UsageError") {
          return parsed;
        }

        poll = parsed;
        index += 1;
        break;
      }
      default: {
        return refuse(`unexpected argument: ${arg}`);
      }
    }
  }

  if (watch && (command !== "extract" || json)) {
    return refuse(WATCH_WITHOUT_EXTRACT);
  }

  if (poll !== undefined && !watch) {
    return refuse(POLL_WITHOUT_WATCH);
  }

  return watch
    ? { _tag: "Watch", config, mode: poll ?? { _tag: "native" } }
    : { _tag: "Once", command, json, config };
}

// `--limit`'s value: digits only, at least 1 (a limit of 0 would list no work while some is left).
function parseLimit(
  value: string | undefined
): { readonly _tag: "Limit"; readonly items: number } | UsageError {
  return value !== undefined && /^\d+$/u.test(value) && Number(value) >= 1
    ? { _tag: "Limit", items: Number(value) }
    : refuse("--limit needs a number of items, at least 1, such as --limit 40");
}

/**
 * `todo`'s syntax, by `extract` and `check`'s rules (each flag once, a value as the next argument, the first syntax
 * error wins): `--json`, `--config <path>`, `--locale <locale>` and `--limit <n>`, which goes with `--locale` only. A
 * locale is checked against the config when the command runs, not here.
 */
function parseTodo(rest: ReadonlyArray<string>): CommandLine | UsageError {
  let json = false;
  let config = CONFIG_FILE;
  let locale: string | undefined;
  let limit: number | undefined;
  const given = new Set<string>();
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    const value = rest[index + 1];

    if (given.has(arg)) {
      return refuse(`unexpected argument: ${arg}`);
    }

    given.add(arg);

    switch (arg) {
      case "--json": {
        json = true;
        break;
      }
      case "--config":
      case "--locale": {
        // As `--config` reads it: the next argument unless that starts with `--`.
        if (value === undefined || value.startsWith("--")) {
          return refuse(
            arg === "--config" ? "--config needs a path" : "--locale needs a locale, such as --locale nb"
          );
        }

        if (arg === "--config") {
          config = value;
        } else {
          locale = value;
        }

        index += 1;
        break;
      }
      case "--limit": {
        const parsed = parseLimit(value);

        if (parsed._tag === "UsageError") {
          return parsed;
        }

        limit = parsed.items;
        index += 1;
        break;
      }
      default: {
        return refuse(`unexpected argument: ${arg}`);
      }
    }
  }

  if (limit !== undefined && locale === undefined) {
    return refuse("--limit goes with --locale only");
  }

  return {
    _tag: "Todo",
    request: locale === undefined ? { _tag: "Summary" } : { _tag: "Locale", locale, limit },
    json,
    config,
  };
}

/**
 * `apply`'s syntax, by the same rules: `--json`, `--config <path>`, and at most one patch file, any argument not
 * starting with `--`; `-`, or none, reads the patch from standard input. The patch itself is read when the command runs.
 */
function parseApply(rest: ReadonlyArray<string>): CommandLine | UsageError {
  let json = false;
  let config = CONFIG_FILE;
  let patch: PatchSource | undefined;
  const given = new Set<string>();
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    const value = rest[index + 1];

    if (given.has(arg) || (patch !== undefined && !arg.startsWith("--"))) {
      return refuse(`unexpected argument: ${arg}`);
    }

    given.add(arg);

    if (arg === "--json") {
      json = true;
    } else if (arg === "--config") {
      if (value === undefined || value.startsWith("--")) {
        return refuse("--config needs a path");
      }

      config = value;
      index += 1;
    } else if (arg.startsWith("--")) {
      return refuse(`unexpected argument: ${arg}`);
    } else {
      patch = arg === "-" ? { _tag: "Stdin" } : { _tag: "File", path: arg };
    }
  }

  return { _tag: "Apply", patch: patch ?? { _tag: "Stdin" }, json, config };
}

/**
 * `init`'s syntax, by the same rules: `--agent`, `--json` and `--config <path>`. `--agent` is required, checked once the
 * whole line is read: the agent block is the one thing `init` writes, and a bare `init` must not read as a setup it
 * does not do.
 */
function parseInit(rest: ReadonlyArray<string>): CommandLine | UsageError {
  let agent = false;
  let json = false;
  let config = CONFIG_FILE;
  const given = new Set<string>();
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    const value = rest[index + 1];

    if (given.has(arg)) {
      return refuse(`unexpected argument: ${arg}`);
    }

    given.add(arg);

    if (arg === "--agent") {
      agent = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--config") {
      if (value === undefined || value.startsWith("--")) {
        return refuse("--config needs a path");
      }

      config = value;
      index += 1;
    } else {
      return refuse(`unexpected argument: ${arg}`);
    }
  }

  return agent
    ? { _tag: "Init", json, config }
    : refuse("init needs --agent: it writes the agent block to AGENTS.md");
}

// Every code, for an argument that names none and is near none.
const everyCode = () => `the codes are ${PROBLEM_CODES.join(", ")}`;

// `explain`'s syntax: one argument, a problem code exactly as problems carry it. A flag is no code: it is refused as
// the other commands refuse an argument they do not know.
function parseExplain(rest: ReadonlyArray<string>): CommandLine | UsageError {
  const [given, ...extra] = rest;

  if (given === undefined) {
    return refuse(`explain needs a problem code; ${everyCode()}`);
  }

  const unexpected = [given, ...extra].find((arg) => arg.startsWith("--")) ?? extra[0];

  if (unexpected !== undefined) {
    return refuse(`unexpected argument: ${unexpected}`);
  }

  // The guide before the codes, so the nearest-code match never weighs it.
  if (given === AGENTS_TOPIC) {
    return { _tag: "Explain", topic: AGENTS_TOPIC };
  }

  const parsed = parseProblemCode(given);

  if (parsed._tag === "KnownProblemCode") {
    return { _tag: "Explain", topic: parsed.code };
  }

  return refuse(
    parsed.nearest.length > 0
      ? `unknown problem code: ${given}; did you mean ${parsed.nearest.join(", ")}?`
      : `unknown problem code: ${given}; ${everyCode()}`
  );
}

// The commands, each with the parser of the arguments after its name. A new command is a row here and a line of USAGE.
const COMMANDS = {
  extract: (rest) => parseRun("extract", rest),
  check: (rest) => parseRun("check", rest),
  todo: parseTodo,
  apply: parseApply,
  init: parseInit,
  explain: parseExplain,
} as const satisfies Record<string, (rest: ReadonlyArray<string>) => CommandLine | UsageError>;

// The table's own keys only: `toString` is no command.
function isCommand(name: string | undefined): name is keyof typeof COMMANDS {
  return name !== undefined && Object.hasOwn(COMMANDS, name);
}

// The command line: the command's name, then its own syntax.
function parseArgs(args: ReadonlyArray<string>): CommandLine | UsageError {
  const [command, ...rest] = args;

  return isCommand(command) ? COMMANDS[command](rest) : refuse(`unknown command: ${command ?? "(none)"}`);
}

/**
 * The `elmera-intl` program for `args`: parse them, apply the rules between flags, and run the command (`explain`
 * prints the problem's page). A defect (an
 * exception the commands do not classify) stays a defect. A watch syncs through the `CatalogSync`, and listens through
 * the `FileEvents`, that the host provides for the whole program (`hostServices()` in the executable), so both outlive
 * the watch.
 *
 * @param args - The arguments after the program name.
 * @param options - The directory the default config path resolves in.
 * @returns An effect that writes the command's output and fails with `UsageError` (printed with the usage text) or
 *   `ProblemsFound` (printed by the command).
 */
export const cliProgram = /* @__PURE__ */ Effect.fn("elmera-intl")(
  function* (args: ReadonlyArray<string>, options: CliOptions) {
    const line = parseArgs(args);

    if (line._tag === "UsageError") {
      return yield* line;
    }

    if (line._tag === "Explain") {
      const page = yield* line.topic === AGENTS_TOPIC ? agentsGuide() : problemPage(line.topic);

      return yield* Reporter.use((reporter) => reporter.stdout(page));
    }

    const configPath = resolve(options.cwd, line.config);

    if (line._tag === "Todo") {
      return yield* runTodo(configPath, line.request, line.json);
    }

    if (line._tag === "Init") {
      return yield* runInit(configPath, line.json);
    }

    if (line._tag === "Apply") {
      return yield* runApply(configPath, yield* readPatch(line.patch, options.cwd), line.json);
    }

    return line._tag === "Watch"
      ? yield* watchUntilSignal(configPath, line.mode)
      : yield* runOnce(line.command, line.json, configPath);
  },
  /* @__PURE__ */ Effect.tapErrorTag("UsageError", (error) =>
    Reporter.use((reporter) => reporter.stderr(`${error.reason}\n${USAGE}\n`))
  )
);

// The patch's text: a file through the file system, in the working directory as the kernel resolves it (`patchPath`),
// or standard input through
// `Stdio` (the executable's, or a test's), its bytes decoded as UTF-8 as a whole, strictly (`decodeUtf8`), so a
// character split across chunks stays one and a byte that is not UTF-8 refuses the patch instead of becoming U+FFFD.
// A byte order mark before the JSON is dropped, wherever the patch came from. A read that fails is the patch's problem
// (`PatchInvalid`), worded as Node's synchronous read words it.
// A patch path as a shell's command resolves it: an absolute one as written, a relative one under the working
// directory, with nothing normalised. `resolve` would collapse a `..` before the kernel follows the link before it:
// `stage/current/../patch.json`, with `stage/current -> ../work/inner`, is `work/patch.json`, not `stage/patch.json`.
const patchPath = (cwd: string, path: string) => (isAbsolute(path) ? path : `${cwd}${sep}${path}`);

const readPatch = /* @__PURE__ */ Effect.fnUntraced(function* (source: PatchSource, cwd: string) {
  const file = source._tag === "File" ? source.path : undefined;
  const read: Effect.Effect<Uint8Array, PlatformError.PlatformError, FileSystem.FileSystem | Stdio.Stdio> =
    source._tag === "File"
      ? FileSystem.FileSystem.use((files) => files.readFile(patchPath(cwd, source.path)))
      : Stdio.Stdio.use((stdio) => Stream.runCollect(stdio.stdin)).pipe(
          Effect.map((chunks) => Buffer.concat(chunks))
        );
  const result = yield* Effect.result(read);

  if (Result.isFailure(result)) {
    return { _tag: "Unreadable", reason: nodeSyncError(result.failure).message, file } satisfies PatchRead;
  }

  const text = decodeUtf8(result.success);

  return text === undefined
    ? ({ _tag: "NotUtf8", file } satisfies PatchRead)
    : ({ _tag: "Read", text: text.replace(/^\uFEFF/u, ""), file } satisfies PatchRead);
});

// The signals that stop the watch. On just before the watch starts (a one-shot command, or a config still being read,
// keeps Node's default and ends at once), so they are on before the first sync, and off again when the watch's scope
// closes, a failed start included. The first signal takes both off, so a second gets Node's default.
const signalListeners = (stop: Deferred.Deferred<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const off = () => {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      };
      const onSignal = () => {
        off();
        Deferred.doneUnsafe(stop, Effect.void);
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);

      return off;
    }),
    (off) => Effect.sync(off)
  );

const watchUntilSignal = /* @__PURE__ */ Effect.fn("elmera-intl.watch")(function* (
  configPath: string,
  mode: WatchMode
) {
  const reporter = yield* Reporter;
  const first = yield* readConfigSnapshot(configPath);

  if (first.loaded._tag === "ConfigInvalid") {
    yield* printProblems([first.loaded.problem]);

    return yield* new ProblemsFound({ count: 1 });
  }

  // The root of the watch in force: the config's root is its directory's real path, which a link to the directory
  // repointed moves (the follow restarts on it), so each watch's writes are named from its own.
  let { root } = first.loaded.config;
  const stop = yield* Deferred.make<void>();
  yield* signalListeners(stop);
  // The watch writes every result, and the ready line after the first, in order, one at a time, so the Reporter may be
  // asynchronous; it follows each edit of the config, and each move of its root. Until a signal, or a write
  // that fails for good: then it closes its watchers, drains and ends as the writing did; a watcher that failed to close
  // is a crash, after every report. A start a signal stopped is no failure: the program ends as the watch's end does.
  // Its extract is the program's `CatalogSync`, which the host provides around the whole program, so it outlives the
  // watch's stop, an interruption's included.
  yield* followConfig(configPath, first, mode, stop, {
    starting: (config) => {
      ({ root } = config);
    },
    report: (result) => reportSync(configPath, root, result),
    ready: Effect.suspend(() => reporter.stdout(`watching ${root} for message changes; Ctrl-C stops\n`)),
  }).pipe(Effect.flatMap((watching) => watching.done));
}, Effect.scoped);

const reportSync = /* @__PURE__ */ Effect.fn("elmera-intl.watch.report")(function* (
  configPath: string,
  root: string,
  result: SyncResult
) {
  const reporter = yield* Reporter;

  if (result._tag === "Written") {
    yield* reporter.stdout(`wrote ${result.files.map((file) => relative(root, file)).join(", ")}\n`);
  } else if (result._tag === "Failed") {
    yield* printProblems(result.problems);
  } else if (result._tag === "ConfigChanged") {
    // The config's own name: its root is the real path of its directory, which another spelling of the path reaches.
    yield* reporter.stdout(`${basename(configPath)} changed, restarting the watch\n`);
  }
});

/**
 * The executable's program: the arguments from `Stdio`, the command's output on `io`, the project's services on Node,
 * the extract and Node's file events for a watch (`hostServices()`), provided once for the whole program, and a crash
 * printed.
 *
 * @param io - The process's working directory and output streams.
 * @returns The program to run as the process's main fiber; `exitCodeOf` reads its exit.
 */
export function executable(io: CliIo): Effect.Effect<void, CliFailure> {
  return Effect.gen(function* () {
    const args = yield* Stdio.Stdio.use((stdio) => stdio.args);
    yield* cliProgram(args, io);
  }).pipe(reportCrash, Effect.provide([CliPlatform, Reporter.layer(io), hostServices()]));
}

/**
 * The exit code of a finished run: 0 when clean (a watch a signal stopped included), 1 when it found problems, 2 on a
 * usage error or a crash.
 *
 * @param exit - How the program ended.
 * @returns The process exit code.
 */
export function exitCodeOf(exit: Exit.Exit<unknown, unknown>): number {
  if (Exit.isSuccess(exit)) {
    return 0;
  }

  // A defect is a crash, whatever code it carries: 2, never "problems found".
  if (Cause.hasDies(exit.cause)) {
    return 2;
  }

  const failure = Cause.squash(exit.cause);

  // Anything else without its own code is an interruption, which nothing in the CLI sends.
  return Predicate.hasProperty(failure, Runtime.errorExitCode) ? Runtime.getErrorExitCode(failure) : 2;
}

/**
 * The one platform service the executable needs that the project's services do not provide: Node's `Stdio`, the
 * process's arguments.
 */
export const CliPlatform: Layer.Layer<Stdio.Stdio> = NodeStdio.layer;
