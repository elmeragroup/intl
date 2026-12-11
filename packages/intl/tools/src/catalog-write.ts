// How a catalog's bytes land: a temporary file beside the file the path names, renamed onto it, so an interrupted
// process leaves the old catalog or the new one, never part of either. The guarded write (`catalog-files.ts`) decides
// whether to write; this is how.
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, sep } from "node:path";
import { pid } from "node:process";

import type { CatalogTarget } from "./project-catalogs";
import { catalogTarget } from "./project-catalogs";

/** The synchronous operations a catalog write runs, Node's own unless a test fails one of them. */
export type CatalogWriteOps = {
  /** The file a write to the path lands on (`catalogTarget`), or the kernel's error when it names none. */
  readonly target: (path: string) => CatalogTarget;
  /** An existing file's ownership and mode; undefined when it does not exist. */
  readonly stat: (
    path: string
  ) => { readonly mode: number; readonly uid: number; readonly gid: number } | undefined;
  /** Throws, as `accessSync` does, when the file cannot be written. */
  readonly access: (path: string) => void;
  /** Creates a file that must not exist (`"wx"`) with a mode, less the process's umask, as `openSync`. */
  readonly open: (path: string, mode: number) => number;
  /** Carry over ownership where the writer has permission. */
  readonly ownership: (fd: number, uid: number, gid: number) => void;
  /** Sets an open file's mode, as `fchmodSync`. */
  readonly chmod: (fd: number, mode: number) => void;
  /** Writes all of the bytes to an open file, as `writeFileSync` on a descriptor. */
  readonly write: (fd: number, bytes: Uint8Array) => void;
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
  open: (path, mode) => openSync(path, "wx", mode),
  ownership: (fd, uid, gid) => {
    const current = fstatSync(fd);
    // A group member can keep the group even when only root could restore the owner.
    for (const owner of new Set([uid, current.uid])) {
      if (owner === current.uid && gid === current.gid) {
        return;
      }
      try {
        fchownSync(fd, owner, gid);
        return;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EPERM")) {
          throw error;
        }
      }
    }
  },
  chmod: (fd, mode) => {
    fchmodSync(fd, mode);
  },
  write: (fd, bytes) => {
    writeFileSync(fd, bytes);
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

// `.elmera-intl.<pid>.<random>.tmp`: hidden, and of a bounded length whatever the catalog's name, so a catalog whose
// name is near the file system's limit still has room for its temporary file beside it.
const TEMP_NAME = /^\.elmera-intl\.\d+\.[\da-f]{8}\.tmp$/u;

/**
 * Whether a path is a catalog write's temporary file (`.elmera-intl.<pid>.<random>.tmp`), which a watch takes for no
 * change and the source scan skips: each write's file appears and is renamed away within the write, and one a crash
 * left behind is no source, even under an include glob that matches it (`src/**`).
 *
 * @param path - A path.
 * @returns Whether its last component is such a name.
 */
export function isCatalogTemp(path: string): boolean {
  return TEMP_NAME.test(basename(path));
}

/**
 * What a catalog write did: renamed its bytes onto the target, found the target changed before the rename, or found
 * it had become another configured catalog's file.
 */
export type CatalogFileWrite =
  | {
      readonly _tag: "Written";
      /** The bytes renamed onto the target: exactly those the write was handed and staged. */
      readonly bytes: Uint8Array;
    }
  | { readonly _tag: "Changed" }
  | {
      readonly _tag: "Shared";
      /** The other catalog's path, as `sharedWith` named it. */ readonly other: string;
    };

/**
 * What a catalog write checks last, right before its rename. Under either guard, `sharedWith` names the other
 * configured catalog whose path now lands on the file the rename replaces (its real path, `catalogTarget`), if any: a
 * link made or retargeted while the bytes were written would otherwise have this locale's bytes show through it.
 */
export type FinalCheck =
  /** Only the peers: the write replaces whatever the target holds (`extract`, on a catalog that existed at its read). */
  | { readonly _tag: "Overwrite"; readonly sharedWith: (target: string) => string | undefined }
  /**
   * The peers, then that the path still lands on the file the write staged its bytes beside (a retarget wins over a
   * peer), then that `holds` says that file, the one the rename replaces, still holds what the write may replace.
   */
  | {
      readonly _tag: "IfHolds";
      readonly sharedWith: (target: string) => string | undefined;
      readonly holds: (target: string) => boolean;
    };

/**
 * Write a catalog's whole bytes, its directory already made. The bytes go to `.elmera-intl.<pid>.<random>.tmp` beside
 * the target (`catalogTarget`: a link is written through and stays a link, a dangling one creates its target), so the
 * target's directory must be writable. For an existing target it is created 0600, so no other user can open it while
 * it holds the bytes, then given the target's mode once they are written (its set-ID bits too, which a write clears);
 * a new catalog gets the default mode (`0o666` less the umask). ACLs and extended attributes are not
 * carried over. It is flushed and closed, the final check runs, and only
 * then is it renamed onto the target: the rename is the commit point, so the target holds the old bytes or the new
 * ones. The other configured catalogs' paths are looked up first (`sharedWith`). Then, under `IfHolds`, the path is
 * resolved again: when it no longer lands on the target the bytes were staged for (a link retargeted while they were
 * written and flushed, or during that lookup), the temporary file is removed and nothing is renamed (`Changed`), even
 * where a peer was found. Then, under either guard, when another configured catalog's path lands on the target, the
 * temporary file is removed and nothing is renamed (`Shared`). Last, under `IfHolds`, when `holds` says that target
 * changed (a save landed meanwhile), the temporary file is removed and nothing is renamed (`Changed`). A save or a
 * retarget between that byte guard and the rename is still unseen: no lock excludes another process, so one writer per
 * catalog stays the rule. A path with no target (the kernel
 * refuses it: a loop, a link through a file; or a `..` after a missing directory) fails with the kernel's error,
 * opening and creating nothing. An existing target the user cannot write fails with `EACCES` before any file is made,
 * as `writeFileSync` did: a 0444 catalog is never silently replaced. A failure up to and at the rename removes the
 * temporary file; a crash can leave one, hidden, which the watch and the source scan skip (`isCatalogTemp`). The
 * directory is not flushed after the rename: the goal is that no process leaves a partial catalog, not durability
 * across power loss (catalogs live in version control), and a failure after the rename would report a write whose new
 * bytes are already visible.
 *
 * On Windows a rename over a file another process holds open fails (EPERM, EBUSY). Like any catalog I/O failure it is
 * the command's failure, and a watch's `SyncFailed`, which syncs again on the next change; no retry here (#122).
 *
 * @param ops - The operations; Node's unless a test fails one.
 * @param path - The catalog's path, as configured.
 * @param bytes - The catalog's whole bytes, staged as they are and reported by `Written`.
 * @param check - What is checked right before the rename: the other catalogs' paths, looked up first; under `IfHolds`,
 *   that the path still lands on the staged target; that no other catalog's path lands on the target; and under
 *   `IfHolds` that the target still holds what the write may replace.
 * @returns `Written`, with the bytes renamed in; `Changed` when the final check found the path retargeted or the target changed; or `Shared`
 *   when another catalog's path lands on the target the path still lands on.
 * @throws What the failed operation threw, as Node's synchronous call throws it: the write is a `ProjectIoFailed`.
 */
export function writeCatalogFile(
  ops: CatalogWriteOps,
  path: string,
  bytes: Uint8Array,
  check: FinalCheck
): CatalogFileWrite {
  const resolved = ops.target(path);

  if (resolved._tag === "NoTarget") {
    // No file to land on: fail as Node's own write fails on the path, opening nothing (a truncating open of the path
    // would reach the very file the kernel refused to resolve to, `nb.po` through `sv.po -> nb.po/`).
    throw resolved.error;
  }

  const target = resolved.path;
  const existing = ops.stat(target);

  if (existing !== undefined) {
    ops.access(target);
  }

  const temp = `${dirname(target)}${sep}.elmera-intl.${ops.tag()}.tmp`;
  // A new catalog's temporary file is created as `writeFileSync` creates a file (`0o666` less the umask, which only the
  // kernel reads safely: `process.umask()` writes it to read it), so it is no more readable than the catalog will be.
  // An existing catalog's is created 0600 and given the catalog's mode once its bytes are written, before they are
  // flushed: no other user reads a 0600 catalog's bytes from it in between, and the kernel clears the set-user-ID and
  // set-group-ID bits on a write, so a mode copied before it would lose them.
  const fd = ops.open(temp, existing === undefined ? 0o666 : 0o600);
  let open = true;
  try {
    ops.write(fd, bytes);

    if (existing !== undefined) {
      // chown can clear set-ID bits too, so chmod is last.
      ops.ownership(fd, existing.uid, existing.gid);
      ops.chmod(fd, existing.mode & 0o7777);
    }

    ops.fsync(fd);
    open = false;
    ops.close(fd);

    // Last, so a save or a link made while the bytes were written and flushed is seen, and checked on the file the
    // rename replaces: a link retargeted meanwhile would have the guard read one file while the rename lands on another.
    // The peers are looked up first, so that under `IfHolds` whether the path still lands on the staged target is
    // asked after them: a link retargeted during their lookup is seen too. A retarget wins over a peer: it is a change
    // the caller's guarded retry re-plans, even where another catalog's path now lands on the file the path left. Only
    // the byte guard then runs before the rename.
    const other = check.sharedWith(target);

    if (check._tag === "IfHolds" && !landsOn(ops, path, target)) {
      discard(ops, temp, undefined);

      return { _tag: "Changed" };
    }

    if (other !== undefined) {
      discard(ops, temp, undefined);

      return { _tag: "Shared", other };
    }

    if (check._tag === "IfHolds" && !check.holds(target)) {
      discard(ops, temp, undefined);

      return { _tag: "Changed" };
    }

    ops.rename(temp, target);
  } catch (error) {
    discard(ops, temp, open ? fd : undefined);
    throw error;
  }

  return { _tag: "Written", bytes };
}

// Whether the path, resolved again as the write first resolved it, still lands on the target its bytes were staged for.
function landsOn(ops: CatalogWriteOps, path: string, target: string): boolean {
  const now = ops.target(path);

  return now._tag === "Target" && now.path === target;
}

// A failed write's temporary file, closed when still open and removed. Its own failures are dropped: the write's is
// the one to report, and a file left behind is hidden, and skipped by the watch and the source scan.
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
