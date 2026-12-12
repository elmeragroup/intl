// The commands' file-system edges: where a catalog is read and written, how a project's text is read through
// `FileSystem`, and the failure of any I/O the commands do not classify. Every read goes through `FileSystem`, which
// each host provides at its edge; the three exceptions are a catalog's guarded write (see `CatalogFiles.layer`), the
// lookup of which file a catalog path names (`CatalogFiles.identity`), which runs the write's own synchronous lookup
// so that the check before a sync and the check inside each write agree, and a watch's synchronous read of what a
// sync left in a catalog (`readRegularFile`), whose open never waits on a FIFO's writer.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { Buffer } from "node:buffer";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, relative, sep } from "node:path";

import type { CatalogRead } from "./catalog-plan";
import { catalogShared } from "./catalog-plan";
import type { CatalogFileWrite, FinalCheck } from "./catalog-write";
import { NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "./catalog-write";
import type { Problem } from "./problem";
import type { CatalogIdentity } from "./project-catalogs";
import { catalogIdentity, catalogPath, sameCatalog, sharedCatalogs } from "./project-catalogs";
import type { ProjectConfig } from "./project-config";

/**
 * I/O the commands do not classify threw, such as a file a checkout deletes mid-scan or a directory where a catalog
 * goes. The one-shot hosts take it as the crash it was (`elmera-intl failed: ` and its stack); a watch reports it as a
 * `SyncFailed` and retries on the next change.
 */
export class ProjectIoFailed
  extends /* @__PURE__ */ Schema.TaggedError<ProjectIoFailed>()("ProjectIoFailed", {
    /** What the commands were doing. */
    operation: /* @__PURE__ */ Schema.Literals(["scan", "formats", "read", "write"]),
    /** What was thrown, as thrown. */
    cause: /* @__PURE__ */ Schema.Defect(),
  }) {}

/**
 * What a `ProjectIoFailed` says: the thrown Error's message, or the thrown value.
 *
 * @param failure - The failure.
 * @returns Its reason, as one line of a problem.
 */
export function ioFailureReason(failure: ProjectIoFailed): string {
  return failure.cause instanceof Error ? failure.cause.message : String(failure.cause);
}

/**
 * Run a synchronous edge, its throw a `ProjectIoFailed`.
 *
 * @template A - What the edge returns.
 * @param operation - What the edge does.
 * @param run - The edge.
 * @returns An effect that runs it.
 */
export function ioEdge<A>(
  operation: ProjectIoFailed["operation"],
  run: () => A
): Effect.Effect<A, ProjectIoFailed> {
  return Effect.try({ try: run, catch: (cause) => new ProjectIoFailed({ operation, cause }) });
}

/**
 * The error Node's synchronous call throws for the failure a `FileSystem` operation reports, so every message and
 * crash line built from it reads as the synchronous reads' did: the one place a `PlatformError` becomes text.
 *
 * - A system error is Node's own, except that Node's asynchronous read may name the path where the synchronous one
 *   does not (`EISDIR: illegal operation on a directory, read`): the `read` syscall's message drops the path again.
 * - A rejected argument (a NUL in the path) is the TypeError Node throws, without `FileSystem.readFile: ` before it.
 *
 * @param error - What the operation failed with.
 * @returns The error as Node's synchronous call throws it.
 */
export function nodeSyncError(error: PlatformError.PlatformError): Error {
  const { reason } = error;

  if (reason._tag === "BadArgument") {
    return new TypeError(reason.description ?? reason.message);
  }

  const { cause } = reason;

  if (!(cause instanceof Error)) {
    return error;
  }

  const syscall = Predicate.hasProperty(cause, "syscall") ? cause.syscall : undefined;
  const path = Predicate.hasProperty(cause, "path") ? cause.path : undefined;
  const suffix = Predicate.isString(path) ? ` '${path}'` : undefined;

  if (syscall !== "read" || suffix === undefined || !cause.message.endsWith(suffix)) {
    return cause;
  }

  // Node's errno error, as the synchronous read builds it: no path, the rest as raised.
  return Object.assign(new Error(cause.message.slice(0, -suffix.length)), {
    errno: Predicate.hasProperty(cause, "errno") ? cause.errno : undefined,
    code: Predicate.hasProperty(cause, "code") ? cause.code : undefined,
    syscall,
  });
}

/**
 * A `PlatformError` as the commands' failure, its cause the error Node's synchronous call throws (`nodeSyncError`).
 *
 * @param operation - What the commands were doing.
 * @returns The failure for one `PlatformError`.
 */
export function platformFailed(
  operation: ProjectIoFailed["operation"]
): (error: PlatformError.PlatformError) => ProjectIoFailed {
  return (error) => new ProjectIoFailed({ operation, cause: nodeSyncError(error) });
}

/**
 * A file's text as `readFileSync(path, "utf8")` decodes it, a byte order mark kept: `withIntl` parses the config with
 * that decoding. (`FileSystem.readFileString`'s TextDecoder drops the mark.) Lenient: the config, the formats module
 * and the sources are read, never written back; a catalog's bytes are decoded strictly where they are parsed
 * (`parseCatalog`).
 *
 * @param files - The file system.
 * @param path - The file.
 * @returns Its text; fails with the file system's error, which `nodeSyncError` words as Node's synchronous read.
 */
export const readText = (
  files: FileSystem.FileSystem,
  path: string
): Effect.Effect<string, PlatformError.PlatformError> =>
  files
    .readFile(path)
    .pipe(
      Effect.map((bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8"))
    );

/**
 * Whether two files' bytes are the same (undefined: absent), the comparison a guarded write makes: the decoded texts
 * can be equal where the bytes differ (a Windows-1252 `é` and a literal U+FFFD both decode to U+FFFD).
 *
 * @param left - One file's bytes.
 * @param right - The other's.
 * @returns Whether both are absent, or both hold the same bytes.
 */
export function sameBytes(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  return left === undefined || right === undefined ? left === right : Buffer.compare(left, right) === 0;
}

/**
 * A file's bytes, or undefined when the file system says it does not exist. On Node that is `existsSync`
 * (project-services.ts): any failure to reach the file (a self-looping link, a file where a directory goes) reads as
 * absent, so it surfaces where the file is next used, while a denied read fails here, as it always did. A file removed
 * between that check and the read (`NotFound`) is absent too, as the guarded write's synchronous read takes it
 * (`readIfExists`): the caller reports a missing catalog, or plans a new file, rather than crashing.
 *
 * @param files - The file system.
 * @param path - The file.
 * @returns Its bytes; undefined when it is unreachable.
 */
const readBytesIfExists = /* @__PURE__ */ Effect.fnUntraced(function* (
  files: FileSystem.FileSystem,
  path: string
) {
  const exists = yield* files.exists(path);

  return exists
    ? yield* files.readFile(path).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined
        )
      )
    : undefined;
});

/**
 * The first prefix of a path, as written, that does not resolve, when a `..` segment follows it (#29). It asks
 * `files.exists`, which follows links (a dangling link does not resolve), about the prefix before the last `..`: when
 * that resolves, so did every component before it. Only when it does not, it walks back to the first that does not,
 * so it never asks about a directory above the deepest one that exists. Nothing is normalised; no `..` asks nothing.
 *
 * @param files - The file system.
 * @param path - The path, exactly as read.
 * @returns That prefix; undefined when every component before the last `..` resolves.
 */
const missingBeforeClimb = /* @__PURE__ */ Effect.fnUntraced(function* (
  files: FileSystem.FileSystem,
  path: string
) {
  const segments = path.split(sep);
  const prefix = (end: number) => segments.slice(0, end).join(sep);
  let end = segments.lastIndexOf("..");

  if (end < 2 || (yield* files.exists(prefix(end)))) {
    return undefined;
  }

  while (end > 2 && !(yield* files.exists(prefix(end - 1)))) {
    end -= 1;
  }

  return prefix(end);
});

/**
 * A catalog's bytes as a watched sync's record is compared with: those of a regular file; undefined when there is no
 * file there, something other than a regular file (a directory, a FIFO), or an existing path that cannot be opened or
 * read. Synchronous: the open is non-blocking (`O_NONBLOCK`), so it never waits on a FIFO's writer, and the read, also
 * synchronous, happens only when the path is a regular file.
 *
 * @param path - The catalog.
 * @returns Its bytes, or undefined.
 * @throws When closing the file's descriptor fails (`closeSync`), a defect of whatever step read it.
 */
export function readRegularFile(path: string): Uint8Array | undefined {
  let fd: number;
  try {
    // Opened without blocking and read only when a regular file: a FIFO put where a catalog goes is the sync's to read
    // (it blocks until a writer opens), never the classifier's or the record's. Windows has no O_NONBLOCK, which `|`
    // reads as 0 there.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }

  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** How a catalog write treats the text it replaces. */
export type WriteGuard =
  /** Write over whatever the catalog holds (`extract`, on a catalog that existed at its read). */
  | { readonly _tag: "Overwrite" }
  /**
   * Write only while the catalog holds exactly `bytes` (undefined: absent), what the caller read it as, so a save since
   * is never written over. Bytes, not text: a save since the read need not be UTF-8, and a lenient decoding gives one
   * text for different bytes. Compared synchronously, in the same call as the read and the write (`sameBytes`).
   */
  | {
      readonly _tag: "IfHolds";
      /** The bytes the catalog was read as; undefined when it did not exist. */
      readonly bytes: Uint8Array | undefined;
    };

// The configured locale determines both the file and the peers it must never replace.
type CatalogWrite = {
  readonly config: ProjectConfig;
  readonly locale: string;
  readonly text: string;
  readonly guard: WriteGuard;
};

type GuardedFileWrite = {
  readonly path: string;
  readonly text: string;
  readonly read: Uint8Array | undefined;
};

type Shared = { readonly _tag: "Shared"; readonly other: string; readonly problem: Problem };
type WriteOutcome<Refusal = never> = CatalogFileWrite<Refusal> | { readonly _tag: "Unchanged" };

/**
 * The synchronous file operations a guarded write runs as one call, so its lookups, read, comparison and write never
 * yield in between.
 */
export type CatalogFileSystem = {
  /** A file's bytes; undefined when it does not exist, or is removed while it is read. */
  readonly read: (path: string) => Uint8Array | undefined;
  /** Which file a catalog path names (`catalogIdentity`); undefined when it names none. */
  readonly identity: (path: string) => CatalogIdentity | undefined;
  /** Makes the directories a file's path needs. */
  readonly makeDirectory: (path: string) => void;
  /**
   * Writes a file's whole bytes, its directory already made, unless the final check, run last, finds the file another
   * catalog's, the path retargeted or the file changed: on Node, atomically (`writeCatalogFile`), the check run between the flush and the
   * rename.
   */
  readonly write: <Refusal>(
    path: string,
    bytes: Uint8Array,
    check: FinalCheck<Refusal>
  ) => CatalogFileWrite<Refusal>;
};

// A file's bytes, undefined when it does not exist: a file removed between the existence check and the read (ENOENT) is
// absent too, which a guard holding bytes takes for a change, so the caller re-plans or refuses rather than crashing.
function readIfExists(path: string): Uint8Array | undefined {
  if (!existsSync(path)) {
    return undefined;
  }

  try {
    return readFileSync(path);
  } catch (error) {
    if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

/** Node's synchronous file system, as `CatalogFiles.layer()` writes with it. */
export const NODE_CATALOG_FILES: CatalogFileSystem = {
  read: readIfExists,
  identity: catalogIdentity,
  makeDirectory: (path) => {
    mkdirSync(dirname(path), { recursive: true });
  },
  write: (path, bytes, check) => writeCatalogFile(NODE_CATALOG_WRITE_OPS, path, bytes, check),
};

// Keep the configured names for diagnostics, but resolve the file each path names anew at every check.
// The last check compares against the target of the rename, which can differ from the configured path.
function writeCatalog(fs: CatalogFileSystem, write: CatalogWrite): WriteOutcome<Shared> {
  const { config, locale, text, guard } = write;
  const path = catalogPath(config, locale);
  const peers = config.locales
    .filter((other) => other !== locale)
    .map((other) => ({ locale: other, path: catalogPath(config, other) }));
  const sharedWith = (target: string): Shared | undefined => {
    const own = fs.identity(target);
    if (own === undefined) {
      return undefined;
    }
    const peer = peers.find((other) => sameCatalog(own, fs.identity(other.path)));

    return peer === undefined
      ? undefined
      : {
          _tag: "Shared",
          other: peer.path,
          problem: catalogShared(
            { locale, shown: relative(config.root, path) },
            { locale: peer.locale, shown: relative(config.root, peer.path) }
          ),
        };
  };

  return writeFile(fs, path, text, guard, sharedWith);
}

// What a catalog's read can fail with because its path cannot be read as a file, as Node codes it: a directory at the
// path, or a file the user cannot read.
const UNREADABLE = new Set<unknown>(["EISDIR", "EACCES"]);

/**
 * Whether a catalog's read failed because its path cannot be read as a file: a directory at the path, or a file the
 * user cannot read. That is the project's state, not a crash: the `todo`/`apply` preflight refuses it
 * (`CatalogUnreadable`), and a guarded write takes it for a change, so the caller's retry reads the path again and
 * refuses it there, with what it had judged, rather than crashing on the write's read.
 *
 * @param failure - The read's failure.
 * @returns Whether it is one of those failures.
 */
export function isUnreadable(failure: ProjectIoFailed): boolean {
  const { cause } = failure;

  return Predicate.hasProperty(cause, "code") && UNREADABLE.has(cause.code);
}

/** What a write's read of the path found: what it holds, or, under `IfHolds`, a change since the snapshot. */
type GuardedRead =
  | { readonly _tag: "Holds"; readonly current: Uint8Array | undefined }
  | { readonly _tag: "Changed" };

/**
 * Read what a path holds for a write: under `Overwrite`, whatever it is; under `IfHolds`, only while it holds exactly the
 * guard's bytes, a path that cannot be read as a file (`UNREADABLE`) being a change.
 *
 * @param fs - The operations.
 * @param path - The catalog's path.
 * @param guard - How the write treats what the path holds.
 * @returns What it holds, or `Changed`.
 * @throws What the read threw, unless the guard takes it for a change.
 */
function guardedRead(fs: CatalogFileSystem, path: string, guard: WriteGuard): GuardedRead {
  if (guard._tag === "Overwrite") {
    return { _tag: "Holds", current: fs.read(path) };
  }

  let current: Uint8Array | undefined;
  try {
    current = fs.read(path);
  } catch (error) {
    if (Predicate.hasProperty(error, "code") && UNREADABLE.has(error.code)) {
      return { _tag: "Changed" };
    }

    throw error;
  }

  return sameBytes(current, guard.bytes) ? { _tag: "Holds", current } : { _tag: "Changed" };
}

/**
 * One guarded file write, as one synchronous call. Its order: the identity check (no directory made), the read and the
 * guard, `Unchanged` when the text is already there, the missing directories, the identity check again (a directory
 * just made can let a link reach another catalog, `sv/catalog.po -> ../da/../da/catalog.po`), then the bytes. Between
 * their flush and their rename (`writeCatalogFile`), the identity check runs a third time on the file the rename
 * replaces, then (under `IfHolds`) the path is found to land there still, and the guard is asked once more on it, so a
 * link to or from another catalog, a save or a retargeted link made while they were written, or during that third
 * check, is seen too; only a change between that last guard and the rename goes unseen. So a write the first read
 * finds `Changed` or `Unchanged` makes no directory; one refused after the directories, or found `Changed` or `Shared`
 * before the rename, leaves them and writes no catalog.
 *
 * @param fs - The operations.
 * @param path - The file to update.
 * @param text - The new file contents.
 * @param guard - What the file must hold to accept the update.
 * @param sharedWith - The conflict check, always accepting for an ordinary file.
 * @returns What it did.
 */
function writeFile<Refusal>(
  fs: CatalogFileSystem,
  path: string,
  text: string,
  guard: WriteGuard,
  sharedWith: (target: string) => Refusal | undefined
): WriteOutcome<Refusal> {
  const before = sharedWith(path);

  if (before !== undefined) {
    return before;
  }

  const read = guardedRead(fs, path, guard);

  if (read._tag === "Changed") {
    return read;
  }

  // Encoded once: the bytes compared here are the bytes staged and renamed in, which `Written` reports and a watch's
  // record compares a file with.
  const bytes = Buffer.from(text, "utf8");

  // On the bytes, not a decoding of them: the plan read only UTF-8 catalogs (`parseCatalog`), but one saved since,
  // under `Overwrite`, need not be, and a lenient decoding reads a lone 0xE9 and a literal U+FFFD alike, so only the
  // bytes tell a catalog that holds the text from one the write must replace.
  if (sameBytes(read.current, bytes)) {
    return { _tag: "Unchanged" };
  }

  fs.makeDirectory(path);
  const after = sharedWith(path);

  if (after !== undefined) {
    return after;
  }

  // Both guards ask, last, whether another catalog's path lands on the file the rename replaces (`target`): a link
  // made since the check above would show this locale's bytes through it. `Overwrite` replaces whatever is there, so
  // it reads nothing more. `IfHolds` reads `target`, which the writer has just found the path still lands on.
  return fs.write(
    path,
    bytes,
    guard._tag === "Overwrite"
      ? { _tag: "Overwrite", sharedWith }
      : {
          _tag: "IfHolds",
          sharedWith,
          holds: (target) => guardedRead(fs, target, guard)._tag === "Holds",
        }
  );
}

/** Where catalogs are read and written. */
export class CatalogFiles
  extends /* @__PURE__ */ Context.Service<
    CatalogFiles,
    {
      /** A catalog's bytes; undefined when it does not exist. */
      readonly read: (path: string) => Effect.Effect<Uint8Array | undefined, ProjectIoFailed>;
      /** The first prefix of a catalog's path that does not resolve, when a `..` follows it (`missingBeforeClimb`). */
      readonly climbsOutOf: (path: string) => Effect.Effect<string | undefined, ProjectIoFailed>;
      /** A catalog's bytes; a catalog that does not exist fails as its read did. */
      readonly readExisting: (path: string) => Effect.Effect<Uint8Array, ProjectIoFailed>;
      /**
       * Which file a catalog path names (`catalogIdentity`), by the lookup each write runs: what the check before a
       * sync compares (`sharedCatalogProblems`).
       */
      readonly identity: (path: string) => Effect.Effect<CatalogIdentity | undefined, ProjectIoFailed>;
      /**
       * Write a catalog's text, making its directory, unless its file is another configured catalog's, it already
       * holds the text, or (under `IfHolds`) it no longer holds exactly the guard's bytes. One operation: its lookups, its
       * read, its comparison and its write never yield to another fiber in between, so a save made from this process
       * meanwhile is either seen or lands after the write.
       */
      readonly write: (write: CatalogWrite) => Effect.Effect<WriteOutcome<Shared>, ProjectIoFailed>;
      /** Write a non-catalog file atomically while it still holds the bytes read. */
      readonly writeFile: (write: GuardedFileWrite) => Effect.Effect<WriteOutcome, ProjectIoFailed>;
    }
  >()("elmera-intl/CatalogFiles")
{
  /**
   * The catalogs read through `FileSystem`, and written by one synchronous call of `fs`.
   *
   * The write stays synchronous on purpose. A watch's translator may save a catalog from this process (an editor
   * plugin, a test) while a sync runs: with an asynchronous re-read and write, another fiber runs in between and its
   * save is written over, the lost save layer 5 closed. A lock would exclude only writers that take it, never a save
   * made around it, so one synchronous call is the only in-process atomicity there is (`watch-saves.test.ts`, "yields
   * inside a guarded write").
   *
   * @param fs - The guarded write's operations; Node's unless a test runs something between them.
   * @returns A layer reading through the host's `FileSystem` and writing through `fs`.
   */
  static layer(
    fs: CatalogFileSystem = NODE_CATALOG_FILES
  ): Layer.Layer<CatalogFiles, never, FileSystem.FileSystem> {
    return Layer.effect(
      CatalogFiles,
      FileSystem.FileSystem.useSync((files) => ({
        read: Effect.fn("CatalogFiles.read")(function* (path: string) {
          return yield* readBytesIfExists(files, path).pipe(Effect.mapError(platformFailed("read")));
        }),
        climbsOutOf: Effect.fn("CatalogFiles.climbsOutOf")(function* (path: string) {
          return yield* missingBeforeClimb(files, path).pipe(Effect.mapError(platformFailed("read")));
        }),
        readExisting: Effect.fn("CatalogFiles.readExisting")(function* (path: string) {
          return yield* files.readFile(path).pipe(Effect.mapError(platformFailed("read")));
        }),
        // The write's own lookup, so the check before a sync and the check inside each write cannot disagree.
        identity: Effect.fn("CatalogFiles.identity")(function* (path: string) {
          return yield* ioEdge("read", () => fs.identity(path));
        }),
        // The lookups, the read, the comparison and the write are one synchronous call: nothing can run between them.
        write: Effect.fn("CatalogFiles.write")(function* (write: CatalogWrite) {
          return yield* ioEdge("write", () => writeCatalog(fs, write));
        }),
        writeFile: Effect.fn("CatalogFiles.writeFile")(function* (write: GuardedFileWrite) {
          return yield* ioEdge("write", () =>
            writeFile<never>(
              fs,
              write.path,
              write.text,
              { _tag: "IfHolds", bytes: write.read },
              () => undefined
            )
          );
        }),
      }))
    );
  }
}

/**
 * A locale's PO as it is now, read through `CatalogFiles`: what a sync merges, and what `check` checks.
 *
 * @param config - The project config.
 * @param locale - The locale.
 * @returns The PO's bytes (undefined when it does not exist), which `parseCatalog` decodes, and where it is.
 */
export const readCatalog = /* @__PURE__ */ Effect.fnUntraced(function* (
  config: ProjectConfig,
  locale: string
) {
  const files = yield* CatalogFiles;
  const path = catalogPath(config, locale);
  const bytes = yield* files.read(path);
  const climbs = bytes === undefined ? yield* files.climbsOutOf(path) : undefined;

  return {
    locale,
    path,
    shown: relative(config.root, path),
    bytes,
    // As written: `jump/../fresh` through a link is not `fresh`.
    climbsOutOf:
      climbs?.startsWith(`${config.root}${sep}`) === true ? climbs.slice(config.root.length + 1) : climbs,
  } satisfies CatalogRead;
});

/** Each configured locale's catalog, as problems show it, and the file its path names now (`CatalogFiles.identity`). */
export type CatalogIdentities = ReadonlyArray<{
  readonly locale: string;
  readonly shown: string;
  readonly identity: CatalogIdentity | undefined;
}>;

/**
 * Which file each configured locale's catalog path names now, one lookup per locale: what `sharedCatalogProblems` and
 * the `todo`/`apply` preflight compare to refuse a catalog another locale shares. A run that preflights several
 * locales looks them up once for all of them.
 *
 * @param config - The project config.
 * @returns Each locale's catalog and its identity, in the config's order.
 */
export const catalogIdentities = /* @__PURE__ */ Effect.fnUntraced(function* (config: ProjectConfig) {
  const files = yield* CatalogFiles;
  const catalogs: Array<CatalogIdentities[number]> = [];
  for (const locale of config.locales) {
    const path = catalogPath(config, locale);
    catalogs.push({ locale, shown: relative(config.root, path), identity: yield* files.identity(path) });
  }

  return catalogs satisfies CatalogIdentities;
});

/**
 * The configured paths in each conflicting pair and its diagnostic, in config order. A watch needs
 * both paths to see a repair, even when the separated catalogs still hold identical bytes.
 */
export const catalogConflicts = /* @__PURE__ */ Effect.fnUntraced(function* (config: ProjectConfig) {
  const catalogs = yield* catalogIdentities(config);

  return sharedCatalogs(catalogs.map(({ identity }) => identity)).flatMap(({ index, first }) => {
    const at = catalogs[index];
    const other = catalogs[first];

    return at === undefined || other === undefined
      ? []
      : [
          {
            path: catalogPath(config, at.locale),
            other: catalogPath(config, other.locale),
            problem: catalogShared(at, other),
          },
        ];
  });
});

/** Whether two configured paths that shared a file now resolve to distinct catalogs. */
export function catalogsSeparated(path: string, other: string): boolean {
  return !sameCatalog(catalogIdentity(path), catalogIdentity(other));
}

/** The preflight diagnostics alone for `check`, which watches no catalog identities. */
export const sharedCatalogProblems = /* @__PURE__ */ Effect.fnUntraced(function* (config: ProjectConfig) {
  return (yield* catalogConflicts(config)).map(({ problem }): Problem => problem);
});
