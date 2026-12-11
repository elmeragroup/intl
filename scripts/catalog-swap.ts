/**
 * Puts other versions in place of catalog entries in `pnpm-workspace.yaml`, installs, and checks what each workspace
 * package resolved: the mechanics `scripts/peer-floors.ts` (the floors) and `scripts/effect-drift.ts` (the newest
 * `effect` the peer range allows) share. Each script plans its own swaps and words its own report; this module reads and
 * writes the catalogs only through pnpm (`pnpm config get|set`), so YAML's own syntax stays pnpm's, and refuses a write
 * that changed any entry but the planned ones.
 *
 * Both scripts rewrite `pnpm-workspace.yaml` and `pnpm-lock.yaml` in place, so each first refuses a checkout with
 * uncommitted changes (`cleanCheckout`).
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

/** The workspace root. */
export const ROOT = resolve(import.meta.dirname, "..");

/** The file whose catalogs the swaps rewrite. */
export const WORKSPACE_FILE = "pnpm-workspace.yaml";

/** The name `pnpm config get catalogs` gives the top-level `catalog`. */
export const DEFAULT_CATALOG = "default";

/**
 * The release scripts' catalog: its effect is the release engine's own, which no peer range promises, so no swap
 * replaces it, and the workspace root's dependency on it is no consumer of a swapped version (any other package's is).
 */
export const RELEASE_CATALOG = "release";

/** A command exited non-zero or could not start. */
export class CommandFailed extends Error {
  /** The error's tag. */
  readonly _tag = "CommandFailed" as const;
  /** The command line that failed. */
  readonly command: string;

  constructor(command: string, cause: unknown) {
    super(`${command} failed`, { cause });
    this.command = command;
  }
}

/** A command ran past the time its caller gave it, and was killed: a hang is reported as its step's failure. */
export class CommandTimedOut extends Error {
  /** The error's tag. */
  readonly _tag = "CommandTimedOut" as const;
  /** The command line that was killed. */
  readonly command: string;
  /** The bound it ran past, in milliseconds. */
  readonly timeoutMs: number;

  constructor(command: string, timeoutMs: number, cause: unknown, scanFailure?: string) {
    super(
      `${command} ran past ${String(timeoutMs / 1000)} s and was killed${scanFailure === undefined ? "" : ` (its process group only: the process table could not be read, ${scanFailure})`}`,
      { cause }
    );
    this.command = command;
    this.timeoutMs = timeoutMs;
  }
}

/** A file or a command's output did not have the shape the script reads. */
export class UnexpectedFile extends Error {
  /** The error's tag. */
  readonly _tag = "UnexpectedFile" as const;
  /** The file or command whose content was unexpected. */
  readonly file: string;

  constructor(file: string, detail: string) {
    super(`${file}: ${detail}`);
    this.file = file;
  }
}

/** The checkout has changes the write would mix with its own. */
export class DirtyCheckout extends Error {
  /** The error's tag. */
  readonly _tag = "DirtyCheckout" as const;
  /** `git status --porcelain`'s lines. */
  readonly changes: ReadonlyArray<string>;

  constructor(changes: ReadonlyArray<string>) {
    super(
      `the checkout has uncommitted changes, and this script rewrites ${WORKSPACE_FILE} and pnpm-lock.yaml; run it in a clean (scratch) checkout:\n${changes.join("\n")}`
    );
    this.changes = changes;
  }
}

/** Workspace packages resolved another version than the swap put in place, or no package takes a swapped entry. */
export class SwapNotResolved extends Error {
  /** The error's tag. */
  readonly _tag = "SwapNotResolved" as const;
  /** One line per package that missed, and per swap no package takes. */
  readonly misses: ReadonlyArray<string>;

  constructor(misses: ReadonlyArray<string>) {
    super(`the install did not resolve every swapped version:\n${misses.join("\n")}`);
    this.misses = misses;
  }
}

/** The failures this module returns. */
export type CatalogSwapError =
  | CommandFailed
  | CommandTimedOut
  | UnexpectedFile
  | DirtyCheckout
  | SwapNotResolved;

/** A success or an expected failure. */
export type Result<T, E extends Error> =
  | { readonly _tag: "ok"; readonly value: T }
  | { readonly _tag: "err"; readonly error: E };

/**
 * A success.
 *
 * @param value - The success value.
 * @returns The value as a success.
 */
export function ok<T>(value: T): Result<T, never> {
  return { _tag: "ok", value };
}

/**
 * A failure.
 *
 * @param error - The expected failure.
 * @returns The error as a failure.
 */
export function err<E extends Error>(error: E): Result<never, E> {
  return { _tag: "err", error };
}

/** A command's failure: its exit, or, past the bound its caller gave it, its timeout. */
export type RunError = CommandFailed | CommandTimedOut;

/**
 * The bound on a command that only reads or writes settings or the checkout's state (`git status`, `pnpm config`,
 * `pnpm ls`): seconds in practice, so a minute only catches a hang. An install or a build passes its own bound, or none.
 */
export const QUICK_TIMEOUT_MS = 60_000;

/** What a bounded command's timer records for the run to report once the command has ended. */
type TimeoutState = {
  /** Whether the bound passed and the command was killed. */
  passed: boolean;
  /** Why the process table could not be read, when the kill had to go without it. */
  scanFailure?: string;
};

/** The bound on reading the process table, which takes milliseconds. */
const SCAN_TIMEOUT_MS = 5000;

/** How long a killed command's run waits for its `close` before settling without it: a SIGKILLed tree ends at once. */
const KILL_GRACE_MS = 1000;

/**
 * Every process descended from `pid`, by a snapshot of the process table (`ps`, bounded), children before their own
 * children; or why the table could not be read (no `ps`, a failure, or its bound).
 */
function descendants(pid: number): Result<ReadonlyArray<number>, Error> {
  const scan = spawnSync("ps", ["-A", "-o", "pid=,ppid="], {
    encoding: "utf8",
    timeout: SCAN_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });

  if (scan.error !== undefined || scan.status !== 0) {
    return err(scan.error ?? new Error(`ps exited ${String(scan.status ?? scan.signal)}`));
  }

  const children = new Map<number, Array<number>>();

  for (const line of scan.stdout.split("\n")) {
    const [child, parent] = line.trim().split(/\s+/u).map(Number);

    if (child !== undefined && parent !== undefined && !Number.isNaN(child) && !Number.isNaN(parent)) {
      children.set(parent, [...(children.get(parent) ?? []), child]);
    }
  }

  const found: Array<number> = [];
  const queue = [pid];

  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const own = children.get(next) ?? [];
    found.push(...own);
    queue.push(...own);
  }

  return ok(found);
}

/** Sends SIGKILL, ignoring a process or group that has already gone. */
function kill(target: number): void {
  try {
    process.kill(target, "SIGKILL");
  } catch {
    // ESRCH: it exited between the snapshot and the signal, which is the outcome wanted.
  }
}

/**
 * Kills a bounded child and everything it started: its process group (the child leads one, `detached`), always, then
 * every descendant the process table shows, so one that left the group (Playwright starts its web servers in sessions
 * of their own) is killed too. The table is read before any signal, while the tree is whole (a killed parent's children
 * are orphaned out of it); when it cannot be read, the group is still killed.
 *
 * @returns Why the process table could not be read, when it could not, for the timeout's report.
 */
function killTree(pid: number): string | undefined {
  const tree = descendants(pid);
  kill(-pid);

  if (tree._tag === "err") {
    return tree.error.message;
  }

  tree.value.forEach((descendant) => kill(descendant));

  return undefined;
}

/**
 * The bounded children running now, killed with this process on SIGINT or SIGTERM: a group of their own hears neither.
 * The exit runs the process's `exit` handlers (`scripts/effect-drift.ts` removes its scratch directories in one).
 */
const bounded = new Set<number>();

function killBoundedAndExit(signal: NodeJS.Signals): void {
  bounded.forEach((pid) => {
    killTree(pid);
  });
  process.exit(signal === "SIGINT" ? 130 : 143);
}

/**
 * Runs a command in the workspace root. A bounded command (`timeoutMs` given) leads a process group of its own; past
 * its bound it is killed with every process it started (`killTree`), and the run fails with `CommandTimedOut`, so a
 * hang leaves no install worker writing and no server holding a port, and the run settles within a second of its bound
 * (a process that left the tree before the kill's scan may outlive it; see the timer below).
 *
 * @param command - The executable.
 * @param args - Its arguments.
 * @param output - `capture` returns stdout (stderr inherited); `stream` inherits both.
 * @param timeoutMs - When given, the bound past which the command and its descendants are killed (SIGKILL).
 * @returns Stdout for a capture, nothing for a stream, or why the command failed.
 */
export async function run(
  command: string,
  args: ReadonlyArray<string>,
  output: "capture",
  timeoutMs?: number
): Promise<Result<string, RunError>>;
export async function run(
  command: string,
  args: ReadonlyArray<string>,
  output: "stream",
  timeoutMs?: number
): Promise<Result<void, RunError>>;
export async function run(
  command: string,
  args: ReadonlyArray<string>,
  output: "capture" | "stream",
  timeoutMs?: number
): Promise<Result<string | void, RunError>> {
  const line = [command, ...args].join(" ");
  const child = spawn(command, args, {
    cwd: ROOT,
    stdio: output === "capture" ? ["ignore", "pipe", "inherit"] : "inherit",
    detached: timeoutMs !== undefined,
  });
  const chunks: Array<string> = [];
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => chunks.push(chunk));

  if (timeoutMs !== undefined && child.pid !== undefined) {
    // Once per process, however many bounded commands it runs.
    if (!process.listeners("SIGINT").includes(killBoundedAndExit)) {
      process.on("SIGINT", killBoundedAndExit).on("SIGTERM", killBoundedAndExit);
    }

    bounded.add(child.pid);
  }

  // Set by the timer: read after the child ends, so an object the callback writes, not a local the compiler narrows.
  const bound: TimeoutState = { passed: false };
  let timer: NodeJS.Timeout | undefined;
  let grace: NodeJS.Timeout | undefined;
  // `close` waits for the captured stdout to end as well as the exit, so a capture returns all of it. Past the bound it
  // is not waited for: every process holding the pipe keeps it from ending, and one that left the tree before the scan
  // (detached, and reparented when its launcher exited) is not killed by it. So the timer closes this end of the pipe
  // and settles the run after a short grace whatever `close` does, so no run outlives its bound by more than that. Such
  // a descendant may still be alive then; the workflow step's bound and the runner's teardown end it.
  const exit = await new Promise<{ readonly code: number | null; readonly cause?: Error }>((settle) => {
    child.once("error", (cause) => settle({ code: null, cause }));
    child.once("close", (code) => settle({ code }));

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        bound.passed = true;

        if (child.pid !== undefined) {
          bound.scanFailure = killTree(child.pid);
        }

        child.stdout?.destroy();
        grace = setTimeout(() => settle({ code: null }), KILL_GRACE_MS);
      }, timeoutMs);
    }
  });

  clearTimeout(timer);
  clearTimeout(grace);

  if (child.pid !== undefined) {
    bounded.delete(child.pid);
  }

  if (bound.passed && timeoutMs !== undefined) {
    return err(new CommandTimedOut(line, timeoutMs, exit.cause, bound.scanFailure));
  }
  if (exit.code !== 0) {
    return err(new CommandFailed(line, exit.cause ?? new Error(`exit ${String(exit.code)}`)));
  }

  return ok(output === "capture" ? chunks.join("") : undefined);
}

/**
 * Refuses a checkout with uncommitted changes, since the swap rewrites `pnpm-workspace.yaml` and `pnpm-lock.yaml` in
 * place.
 *
 * @returns Nothing for a clean checkout, `DirtyCheckout` with git's lines, or `CommandFailed`.
 */
export async function cleanCheckout(): Promise<Result<void, RunError | DirtyCheckout>> {
  const status = await run("git", ["status", "--porcelain"], "capture", QUICK_TIMEOUT_MS);

  if (status._tag === "err") {
    return status;
  }

  const changes = status.value.split("\n").filter((line) => line !== "");

  return changes.length > 0 ? err(new DirtyCheckout(changes)) : ok(undefined);
}

/** What `pnpm config get catalogs --json` prints: each catalog by name (`default` for the top-level `catalog`), entry
 * name → version. */
export type CatalogsJson = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** The entries of `pnpm ls --recursive --depth -1 --json` the scripts read. */
type ProjectsJson = ReadonlyArray<{ readonly path: string }>;

/** The fields of a package.json the scripts read. */
export type Manifest = {
  /** The package's version. */
  readonly version?: string;
  /** Its dependencies. */
  readonly dependencies?: Readonly<Record<string, string>>;
  /** Its dev dependencies. */
  readonly devDependencies?: Readonly<Record<string, string>>;
  /** Its optional dependencies. */
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  /** Its peers' ranges. */
  readonly peerDependencies?: Readonly<Record<string, string>>;
};

/**
 * One of the three JSON shapes above, from pnpm's own output or a package.json pnpm wrote or read. A field it lacks
 * reads as absent: every use compares a version to a planned one or lists names, so a shape that differs fails a check.
 */
function parseJson<T extends CatalogsJson | ProjectsJson | Manifest>(
  source: string,
  text: string
): Result<T, UnexpectedFile> {
  try {
    // SAFETY: the text is pnpm's JSON output or a package.json, of the shape T names (see above); no field is trusted
    // further than a comparison with a planned version.
    return ok(JSON.parse(text) as T);
  } catch (cause) {
    return err(new UnexpectedFile(source, `unreadable JSON (${String(cause)})`));
  }
}

/**
 * The catalogs as pnpm itself reads `pnpm-workspace.yaml`, so YAML's own syntax (quotes, comments) is pnpm's.
 *
 * @returns Each catalog by name, or why pnpm's output could not be read.
 */
export async function readCatalogs(): Promise<Result<CatalogsJson, RunError | UnexpectedFile>> {
  const output = await run("pnpm", ["config", "get", "catalogs", "--json"], "capture", QUICK_TIMEOUT_MS);

  return output._tag === "ok" ? parseJson<CatalogsJson>("pnpm config get catalogs", output.value) : output;
}

/** A version put in place of one catalog entry. */
export type Swap = {
  /** The entry's package name. */
  readonly name: string;
  /** The version put in place. */
  readonly version: string;
  /** The catalog that holds the entry. */
  readonly catalog: string;
  /** The entry's version before the swap. */
  readonly from: string;
};

/**
 * The catalogs with each swap's version in place of the entry it replaces.
 *
 * @param catalogs - The catalogs as read.
 * @param swaps - The planned swaps.
 * @returns The catalogs to write.
 */
function applySwaps(catalogs: CatalogsJson, swaps: ReadonlyArray<Swap>): CatalogsJson {
  return Object.fromEntries(
    Object.entries(catalogs).map(([catalog, entries]) => [
      catalog,
      {
        ...entries,
        ...Object.fromEntries(
          swaps.filter((swap) => swap.catalog === catalog).map(({ name, version }) => [name, version])
        ),
      },
    ])
  );
}

/** Writes one settings key of `pnpm-workspace.yaml` as JSON, with pnpm's own YAML writer. */
function setWorkspaceKey(key: "catalog" | "catalogs", json: string): Promise<Result<void, RunError>> {
  return run(
    "pnpm",
    ["config", "set", "--location=project", "--json", key, json],
    "stream",
    QUICK_TIMEOUT_MS
  );
}

/** Writes the catalogs with pnpm's own YAML writer: the top-level `catalog` from `default`, the rest as `catalogs`. */
async function writeCatalogs(catalogs: CatalogsJson): Promise<Result<void, RunError>> {
  const { [DEFAULT_CATALOG]: catalog = {}, ...named } = catalogs;
  // One after the other: both rewrite pnpm-workspace.yaml.
  const written = await setWorkspaceKey("catalog", JSON.stringify(catalog));

  return written._tag === "err" ? written : setWorkspaceKey("catalogs", JSON.stringify(named));
}

/** Each catalog entry as one `catalog name: version` line. */
function entryLines(catalogs: CatalogsJson): ReadonlySet<string> {
  return new Set(
    Object.entries(catalogs).flatMap(([catalog, entries]) =>
      Object.entries(entries).map(([name, version]) => `${catalog} ${name}: ${version}`)
    )
  );
}

/** Every catalog entry where the file as pnpm reads it after the write differs from the plan. */
function writeMisses(planned: CatalogsJson, written: CatalogsJson): ReadonlyArray<string> {
  const want = entryLines(planned);
  const got = entryLines(written);

  return [
    ...[...want].filter((line) => !got.has(line)).map((line) => `expected ${line}`),
    ...[...got].filter((line) => !want.has(line)).map((line) => `found ${line}`),
  ];
}

/**
 * Writes the planned catalogs with `pnpm config set --location=project --json`, then parses the file again and fails
 * unless exactly the planned entries changed (pnpm keeps the file's comments today; one it drops in CI's throwaway
 * checkout would not matter).
 *
 * @param planned - The catalogs to write (`applySwaps`'s result).
 * @param swapped - How the report names the swapped entries (`floors'`: "did not change exactly the floors' entries").
 * @returns Nothing once pnpm reads back exactly the plan, or why not.
 */
async function rewriteCatalogs(
  planned: CatalogsJson,
  swapped: string
): Promise<Result<void, RunError | UnexpectedFile>> {
  const written = await writeCatalogs(planned);

  if (written._tag === "err") {
    return written;
  }

  const after = await readCatalogs();

  if (after._tag === "err") {
    return after;
  }

  const misses = writeMisses(planned, after.value);

  return misses.length > 0
    ? err(
        new UnexpectedFile(
          WORKSPACE_FILE,
          `the write did not change exactly the ${swapped} entries:\n${misses.join("\n")}`
        )
      )
    : ok(undefined);
}

/**
 * A package.json: its fields, or why it cannot be read or parsed as one, with its path.
 *
 * @param file - The package.json's path.
 * @returns Its fields, or `UnexpectedFile`.
 */
export function readManifest(file: string): Result<Manifest, UnexpectedFile> {
  let text: string;

  try {
    text = readFileSync(file, "utf8");
  } catch (cause) {
    return err(new UnexpectedFile(file, `unreadable (${String(cause)})`));
  }

  return parseJson<Manifest>(file, text);
}

/**
 * The workspace's package directories, the root included, as pnpm lists them.
 *
 * @returns Their absolute paths, or why pnpm's listing could not be read.
 */
async function workspaceDirectories(): Promise<Result<ReadonlyArray<string>, RunError | UnexpectedFile>> {
  const output = await run(
    "pnpm",
    ["ls", "--recursive", "--depth", "-1", "--json"],
    "capture",
    QUICK_TIMEOUT_MS
  );
  const json = output._tag === "ok" ? parseJson<ProjectsJson>("pnpm ls", output.value) : output;

  if (json._tag === "err") {
    return json;
  }

  const paths = json.value.map(({ path }) => path);

  return paths.length === 0 ? err(new UnexpectedFile("pnpm ls", "no workspace packages")) : ok(paths);
}

/**
 * Whether a workspace package's direct dependency must resolve the swapped version: every one does, whatever its
 * specifier, but the release scripts' own (the workspace root's `catalog:release`), which is the release engine's and no
 * consumer's.
 */
function takesSwap(directory: string, spec: string | undefined): boolean {
  return spec !== undefined && !(directory === ROOT && spec === `catalog:${RELEASE_CATALOG}`);
}

/**
 * Each swap against every workspace package that takes its entry. It reads each package's direct copy
 * (`<package>/node_modules/<name>`) only: a second copy nested deeper in the tree, one a dependency brought in on another
 * version, is not seen.
 *
 * @param swaps - The swaps installed.
 * @param directories - The workspace's package directories (`workspaceDirectories`).
 * @param noun - How a miss names the swapped version (`floor`: "resolved 4.1.0, not the floor 4.2.0").
 * @returns One `name version: package, package` line per swap; `SwapNotResolved` with each package that resolved
 *   another version and each swap no package takes; or `UnexpectedFile` for a workspace manifest that cannot be read.
 */
function checkResolved(
  swaps: ReadonlyArray<Swap>,
  directories: ReadonlyArray<string>,
  noun: string
): Result<ReadonlyArray<string>, UnexpectedFile | SwapNotResolved> {
  // A workspace package's own manifest that cannot be read would drop its swaps from the check, so it fails the run.
  const takers: Array<{ readonly directory: string; readonly specs: ReadonlyMap<string, string> }> = [];

  for (const directory of directories) {
    const manifest = readManifest(join(directory, "package.json"));

    if (manifest._tag === "err") {
      return manifest;
    }

    const { dependencies, devDependencies, optionalDependencies } = manifest.value;
    takers.push({
      directory,
      specs: new Map(Object.entries({ ...dependencies, ...devDependencies, ...optionalDependencies })),
    });
  }

  const misses: Array<string> = [];
  const resolved: Array<string> = [];

  for (const { name, version: wanted } of swaps) {
    const consumers = takers
      .filter(({ directory, specs }) => takesSwap(directory, specs.get(name)))
      .map(({ directory }) => directory);

    if (consumers.length === 0) {
      misses.push(`${name}: no workspace package takes it`);
    }

    for (const directory of consumers) {
      // An install that left no readable copy resolved nothing: a miss, not a failure of the check.
      const installed = readManifest(join(directory, "node_modules", name, "package.json"));
      const version = installed._tag === "ok" ? installed.value.version : undefined;

      if (version !== wanted) {
        misses.push(`${directory}: ${name} resolved ${version ?? "nothing"}, not the ${noun} ${wanted}`);
      }
    }

    resolved.push(
      `${name} ${wanted}: ${consumers.map((directory) => directory.slice(ROOT.length + 1) || ".").join(", ")}`
    );
  }

  return misses.length > 0 ? err(new SwapNotResolved(misses)) : ok(resolved);
}

/** A swap plan and how to install and report it. */
export type SwapInstall = {
  /** The catalogs as read before the swap (`readCatalogs`). */
  readonly catalogs: CatalogsJson;
  /** The versions to put in place. */
  readonly swaps: ReadonlyArray<Swap>;
  /** How a write that changed other entries names the swapped ones (`floors'`). */
  readonly swapped: string;
  /** How a miss names the swapped version (`floor`, `target`). */
  readonly noun: string;
  /** Use the staged floor lock. Daily drift resolves its target afresh. */
  readonly frozen?: boolean;
  /** The flags `pnpm install` takes (CI's `--no-runtime`). */
  readonly installFlags: ReadonlyArray<string>;
  /** A bound on the install, past which it is killed. */
  readonly installTimeoutMs?: number;
};

/**
 * Applies a swap plan: writes the catalogs with each swapped version in place, verifies pnpm reads back exactly the plan,
 * installs with the planned lockfile policy, and checks that every workspace package taking a swapped entry resolved it.
 *
 * @param plan - The catalogs, the swaps and the caller's wording.
 * @returns One `name version: packages` line per swap, or why the swap did not install (`SwapNotResolved` with every
 *   miss when it installed but some package did not resolve its swap).
 */
export async function installSwaps(
  plan: SwapInstall
): Promise<Result<ReadonlyArray<string>, RunError | UnexpectedFile | SwapNotResolved>> {
  const written = await rewriteCatalogs(applySwaps(plan.catalogs, plan.swaps), plan.swapped);

  if (written._tag === "err") {
    return written;
  }

  const installed = await run(
    "pnpm",
    ["install", ...plan.installFlags, plan.frozen === true ? "--frozen-lockfile" : "--no-frozen-lockfile"],
    "stream",
    plan.installTimeoutMs
  );

  if (installed._tag === "err") {
    return installed;
  }

  const directories = await workspaceDirectories();

  if (directories._tag === "err") {
    return directories;
  }

  return checkResolved(plan.swaps, directories.value, plan.noun);
}
