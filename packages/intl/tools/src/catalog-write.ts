// How a catalog's bytes land: a temporary file beside the file the path names, renamed onto it, so an interrupted
// process leaves the old catalog or the new one, never part of either. The guarded write (`catalog-files.ts`) decides
// whether to write; this is how.
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, sep } from "node:path";
import { pid } from "node:process";

import { catalogTarget } from "./project-catalogs";

/** The synchronous operations a catalog write runs, Node's own unless a test fails one of them. */
export type CatalogWriteOps = {
  /** The file a write to the path lands on (`catalogTarget`); undefined when it names none. */
  readonly target: (path: string) => string | undefined;
  /** An existing file's mode; undefined when it does not exist. */
  readonly stat: (path: string) => { readonly mode: number } | undefined;
  /** Throws, as `accessSync` does, when the file cannot be written. */
  readonly access: (path: string) => void;
  /** Opens a file for writing with Node's flags (`"wx"`, `"w"`), as `openSync`. */
  readonly open: (path: string, flags: "w" | "wx") => number;
  /** Sets an open file's mode, as `fchmodSync`. */
  readonly chmod: (fd: number, mode: number) => void;
  /** Writes all of the text to an open file, as `writeFileSync` on a descriptor. */
  readonly write: (fd: number, text: string) => void;
  /** Flushes an open file to its device, as `fsyncSync`. */
  readonly fsync: (fd: number) => void;
  /** Closes an open file, as `closeSync`. */
  readonly close: (fd: number) => void;
  /** Moves a file onto another path, replacing what is there, as `renameSync`. */
  readonly rename: (from: string, to: string) => void;
  /** Removes a file, as `unlinkSync`. */
  readonly unlink: (path: string) => void;
  /** What makes a temporary name this write's own: the process id and a random part, `<pid>.<8 hex digits>`. */
  readonly tag: () => string;
};

/** Node's synchronous file system, as `NODE_CATALOG_FILES` writes with it. */
export const NODE_CATALOG_WRITE_OPS: CatalogWriteOps = {
  target: catalogTarget,
  stat: (path) => statSync(path, { throwIfNoEntry: false }),
  access: (path) => {
    accessSync(path, constants.W_OK);
  },
  open: (path, flags) => openSync(path, flags),
  chmod: (fd, mode) => {
    fchmodSync(fd, mode);
  },
  write: (fd, text) => {
    writeFileSync(fd, text);
  },
  fsync: (fd) => {
    fsyncSync(fd);
  },
  close: (fd) => {
    closeSync(fd);
  },
  rename: (from, to) => {
    renameSync(from, to);
  },
  unlink: (path) => {
    unlinkSync(path);
  },
  tag: () => `${pid}.${randomBytes(4).toString("hex")}`,
};

// `.<name>.<pid>.<random>.tmp`: hidden, and outside every include glob, since no source ends in `.tmp`.
const TEMP_NAME = /^\..+\.\d+\.[\da-f]{8}\.tmp$/u;

/**
 * Whether a path is a catalog write's temporary file (`.<name>.<pid>.<random>.tmp`), which a watch takes for no change:
 * each write's file appears and is renamed away within the write.
 *
 * @param path - A path.
 * @returns Whether its last component is such a name.
 */
export function isCatalogTemp(path: string): boolean {
  return TEMP_NAME.test(basename(path));
}

/**
 * Write a catalog's whole text, its directory already made. The bytes go to `.<name>.<pid>.<random>.tmp` beside the
 * target (`catalogTarget`: a link is written through and stays a link, a dangling one creates its target), with the
 * existing target's mode (a new file gets the default one), flushed, then renamed onto the target: the rename is the
 * commit point, so the target holds the old bytes or the new ones. An existing target the user cannot write fails with
 * `EACCES` before any file is made, as `writeFileSync` did: a 0444 catalog is never silently replaced. A failure up to
 * and at the rename removes the temporary file; a crash can leave one, hidden and outside every include glob. The
 * directory is not flushed after the rename: the goal is that no process leaves a partial catalog, not durability
 * across power loss (catalogs live in version control), and a failure after the rename would report a write whose new
 * bytes are already visible.
 *
 * On Windows a rename over a file another process holds open fails (EPERM, EBUSY). Like any catalog I/O failure it is
 * the command's failure, and a watch's `SyncFailed`, which syncs again on the next change; no retry here (#122).
 *
 * @param ops - The operations; Node's unless a test fails one.
 * @param path - The catalog's path, as configured.
 * @param text - The catalog's whole text.
 * @throws What the failed operation threw, as Node's synchronous call throws it: the write is a `ProjectIoFailed`.
 */
export function writeCatalogFile(ops: CatalogWriteOps, path: string, text: string): void {
  const target = ops.target(path);

  if (target === undefined) {
    // No file to land on (a link loop, a `..` after a missing directory): Node's own write fails on the path as it
    // always did (ELOOP, ENOENT), creating nothing.
    const fd = ops.open(path, "w");
    try {
      ops.write(fd, text);
    } finally {
      ops.close(fd);
    }

    return;
  }

  const existing = ops.stat(target);

  if (existing !== undefined) {
    ops.access(target);
  }

  const temp = `${dirname(target)}${sep}.${basename(target)}.${ops.tag()}.tmp`;
  const fd = ops.open(temp, "wx");
  let open = true;
  try {
    if (existing !== undefined) {
      ops.chmod(fd, existing.mode & 0o7777);
    }

    ops.write(fd, text);
    ops.fsync(fd);
    open = false;
    ops.close(fd);
    ops.rename(temp, target);
  } catch (error) {
    discard(ops, temp, open ? fd : undefined);
    throw error;
  }
}

// A failed write's temporary file, closed when still open and removed. Its own failures are dropped: the write's is
// the one to report, and a file left behind is hidden and outside every include glob.
function discard(ops: CatalogWriteOps, temp: string, fd: number | undefined): void {
  try {
    if (fd !== undefined) {
      ops.close(fd);
    }
  } catch {
    // The write's own failure is reported.
  }

  try {
    ops.unlink(temp);
  } catch {
    // Already gone, or the directory refuses it: the write's own failure is reported.
  }
}
