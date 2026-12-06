// Where a project's catalogs live: each locale's PO path, the locale a PO path is the catalog of, and which locale's is
// the source catalog. A leaf, so a catalog import (catalog-import.ts, which Next's po-loader and Vite's `load` share)
// resolves its catalog without loading the extractor.
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { SOURCE_LOCALE } from "@elmeragroup/intl/internal/catalog";

import type { ProjectConfig } from "./project-config";
import { identityPathSync, realPathSync } from "./real-path";

/**
 * Whether a configured locale's catalog is the source catalog: `en`, whose text is the msgids. The compiler renders it
 * from them and ignores its msgstrs, so nothing translates into it: the to-do list counts no work for it, `apply`
 * refuses it, `check` judges no translation in it, only its integrity and its sync with the sources, and a catalog
 * import refuses `?source` while it is configured, since `check` compiles it from its own PO.
 *
 * @param locale - The locale, as configured or given.
 * @returns Whether it is the source locale.
 */
export function isSourceLocale(locale: string): boolean {
  return locale === SOURCE_LOCALE;
}

/**
 * Path of a locale's PO file.
 *
 * @param config - The project config.
 * @param locale - The locale.
 * @returns The absolute path.
 */
export function catalogPath(config: ProjectConfig, locale: string): string {
  const pattern = config.catalogs.replaceAll("{locale}", locale);

  return isAbsolute(pattern) ? pattern : join(config.root, pattern);
}

/**
 * Every configured locale whose catalog resolves to a PO file: what a loader compiles an imported `.po` for when it is
 * one, and refuses naming them when it is several (a file their catalogs share through a link), or as no catalog when
 * it is none.
 *
 * @param config - The project config.
 * @param file - An absolute path.
 * @returns The locales, in the config's order.
 */
export function catalogLocales(config: ProjectConfig, file: string): ReadonlyArray<string> {
  // Each locale is matched, also when one locale's catalog names the file as written (`locales/sv -> nb`: compiled for
  // `nb`, `sv`'s import would get `nb`'s plural rules and formats). So each import resolves the file and every locale's
  // catalog, one real-path lookup each, with no as-written shortcut: an as-written match says nothing of the other
  // locales' links (#98). A host hands over the file at its real path (Turbopack's loader, Vite's resolved id), so
  // catalogs the config names through a link match too. Each catalog's path is resolved as `extract` writes it, never
  // collapsed: a `..` in an absolute pattern climbs where the kernel takes it, and one after a directory that does not
  // exist names no file (`extract` refuses it as `CatalogClimbsMissing`), while the imported file exists. Whether the
  // file is a catalog is a question of identity, so both sides take the kernel's answer (`identityPathSync`).
  const { base, rest } = nearestReal(resolve(file), identityPathSync);
  const real = join(base, ...rest);

  return config.locales.filter((locale) => missingTarget(catalogPath(config, locale))?.path === real);
}

// The file a write lands on, on its nearest existing ancestor's real path as the kernel resolves it, or none when a
// `..` follows that ancestor: the kernel climbs out of no missing directory, so joining that `..` onto the ancestor
// would name a file the path never reaches.
function missingTarget(path: string): { readonly path: string; readonly existing: string } | undefined {
  const { base, rest } = nearestReal(path, identityPathSync);

  return rest.includes("..") ? undefined : { path: join(base, ...rest), existing: base };
}

// A guard on the dangling-link walk below, which runs only on a chain the kernel already followed to a missing file
// (so within its own limit: 32 links on macOS, 40 on Linux); past it the links changed under the walk.
const MAX_LINK_HOPS = 40;

/** What a write to a catalog's path lands on (`catalogTarget`). */
export type CatalogTarget =
  | {
      readonly _tag: "Target";
      /** The real path of the file a write lands on, which may not exist yet. */
      readonly path: string;
      /** Its nearest existing ancestor's real path: the path itself when it exists. */
      readonly existing: string;
    }
  | {
      readonly _tag: "NoTarget";
      /** The kernel's error resolving the path (ENOTDIR, ELOOP, EACCES, ENOENT, …): what Node's write throws. */
      readonly error: Error;
    };

/**
 * The file a write to a catalog's path lands on. The kernel answers first (`stat`, which follows every link as the
 * write's `open` does): a path it resolves is that file's real path; one it refuses with anything but ENOENT (a
 * dangling link to `nb.po/` where `nb.po` is a file, a chain past its link limit, a denied directory) is no target,
 * carrying the kernel's error. `realpath(3)` is not asked first because on macOS it accepts both of those first two
 * where `open` fails (ENOTDIR, ELOOP). On ENOENT the final component's links are followed by hand to the file the
 * write would create, then resolved through the nearest existing ancestor. Each relative link target is joined onto
 * its link's directory as written, never collapsed, so `jump/../nb.po` resolves `jump` first. What the catalog
 * identity check and the writer agree on: a link is written through, never replaced.
 *
 * @param path - The catalog's path, absolute.
 * @returns The target; `NoTarget` with the kernel's error when there is none: the kernel refuses the path, a `..`
 *   follows a directory that does not exist, or the missing file is named by a trailing separator, `.` or `..`, all of
 *   which a write fails on as Node's does, creating nothing.
 */
export function catalogTarget(path: string): CatalogTarget {
  try {
    statSync(path);
  } catch (error) {
    // Node's errors are `Error`s; anything else thrown is wrapped, so a `NoTarget` always carries one.
    const failure = error instanceof Error ? error : new Error(String(error));

    return "code" in failure && failure.code === "ENOENT"
      ? danglingTarget(path, failure)
      : { _tag: "NoTarget", error: failure };
  }

  try {
    const real = identityPathSync(path);

    return { _tag: "Target", path: real, existing: real };
  } catch (error) {
    return { _tag: "NoTarget", error: error instanceof Error ? error : new Error(String(error)) };
  }
}

// The file a path the kernel found missing (`missing`, its ENOENT) would be created as: its final component's links
// followed by hand, the last of them dangling.
function danglingTarget(path: string, missing: Error): CatalogTarget {
  const none = { _tag: "NoTarget", error: missing } as const;
  let at = path;
  for (let hops = 0; ; hops += 1) {
    let link: string;
    try {
      if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() !== true) {
        break;
      }

      link = readlinkSync(at);
    } catch {
      // An ancestor the kernel cannot pass (a loop, a file where a directory goes): no link to follow here, and the
      // ancestor walk below decides what the path reaches.
      break;
    }

    if (hops === MAX_LINK_HOPS) {
      return none;
    }

    // `join` would collapse `jump/..` before the kernel resolves `jump`.
    at = isAbsolute(link) ? link : `${dirname(at)}${sep}${link}`;
  }

  // The file the write creates is the final component, read before any normalization: `missing.po/` (empty),
  // `missing.po/.` and `missing.po/..` name a directory, so no write creates a file there (ENOENT), while `join` and
  // `dirname` would drop or collapse them onto `missing.po` or its parent.
  const name = at.slice(Math.max(at.lastIndexOf(sep), at.lastIndexOf("/")) + 1);

  if (name === "" || name === "." || name === "..") {
    return none;
  }

  const target = missingTarget(at);

  return target === undefined ? none : { _tag: "Target", ...target };
}

/** A file's identity on its device, which every hard link to it shares. */
export type FileId = { readonly dev: bigint; readonly ino: bigint };

/** What a catalog's path names: the file a write lands on, and that file's id when it exists. */
export type CatalogIdentity = {
  /** The real path a write lands on (`catalogTarget`). */
  readonly target: string;
  /** The target's nearest existing ancestor's real path: the target itself when it exists. */
  readonly existing: string;
  /** The target's device and inode; undefined when it does not exist or cannot be stated. */
  readonly file: FileId | undefined;
};

/**
 * A catalog path's identity, as one synchronous lookup: its target (`catalogTarget`) and, when that file exists, its
 * `(dev, ino)`, read as bigints so no inode loses precision.
 *
 * @param path - The catalog's path, absolute.
 * @returns Its identity; undefined when it has no target, and so matches no other catalog.
 */
export function catalogIdentity(path: string): CatalogIdentity | undefined {
  const target = catalogTarget(path);

  if (target._tag === "NoTarget") {
    return undefined;
  }

  let file: FileId | undefined;
  try {
    const stats = statSync(target.path, { bigint: true, throwIfNoEntry: false });
    file = stats === undefined ? undefined : { dev: stats.dev, ino: stats.ino };
  } catch {
    // A target that cannot be stated (a file where its directory goes, a denied directory) is compared by path alone.
    file = undefined;
  }

  return { target: target.path, existing: target.existing, file };
}

// A missing target's part below its nearest existing ancestor, folded as a volume that ignores case and Unicode
// normalization (APFS, NTFS, HFS+ by default) compares names. Upper-casing first takes the case aliases lower-casing
// alone keeps apart (`ſ` and `S`, `ς` and `σ`) to one letter, so they fold together as such a volume folds them; it
// may fold a few names a volume keeps apart, which errs toward refusing, as the case rule below does.
const folded = (identity: CatalogIdentity) =>
  identity.target.slice(identity.existing.length).normalize("NFD").toUpperCase().toLowerCase();

/**
 * Whether two catalog paths name one file: their targets are one real path, or both exist with one `(dev, ino)` (hard
 * links), or neither exists yet and both lie below one existing directory under names that differ only by case or
 * Unicode normalization (`ſ.po` and `S.po` too). On a volume that folds case (macOS, Windows by default) such names are
 * one file the first write creates and the second replaces; the kernel cannot say so before either exists, so they are
 * taken as one everywhere. The rare cost is a config whose catalog paths differ by case alone (or by such an alias), on
 * a case-sensitive volume, refused until its catalogs exist. An inode of 0 (a file system with no stable inodes) is no
 * id: two such files would match by their number alone, so they match by path only. A path with no identity names no
 * file another could share.
 *
 * @param left - One identity.
 * @param right - The other.
 * @returns Whether a write to either replaces the other.
 */
export function sameCatalog(left: CatalogIdentity | undefined, right: CatalogIdentity | undefined): boolean {
  if (left === undefined || right === undefined) {
    return false;
  }

  if (left.target === right.target) {
    return true;
  }

  if (left.file === undefined || right.file === undefined) {
    return (
      left.file === undefined &&
      right.file === undefined &&
      left.existing !== left.target &&
      right.existing !== right.target &&
      left.existing === right.existing &&
      folded(left) === folded(right)
    );
  }

  return left.file.ino !== 0n && left.file.dev === right.file.dev && left.file.ino === right.file.ino;
}

/** A catalog that shares its file with an earlier one, by their indexes in the identities given. */
export type SharedCatalog = { readonly index: number; readonly first: number };

/**
 * The catalogs that share a file with an earlier one (`sameCatalog`): each names the first it shares with, so a group
 * of three is two pairs, each with the group's first.
 *
 * @param identities - Each catalog's identity, in the config's order of locales (undefined: no target).
 * @returns Each catalog sharing an earlier one's file, in order; none when every catalog is a file of its own.
 */
export function sharedCatalogs(
  identities: ReadonlyArray<CatalogIdentity | undefined>
): ReadonlyArray<SharedCatalog> {
  return identities.flatMap((identity, index) => {
    const first = identities.findIndex((other, at) => at < index && sameCatalog(identity, other));

    return first === -1 ? [] : [{ index, first }];
  });
}

/**
 * A path resolved through the links of its nearest existing ancestor, as a bundler resolves it: what follows that
 * ancestor (a `{locale}` pattern, a file not written yet) stays as written.
 *
 * @param path - The path, absolute.
 * @returns The real path.
 */
export function realPath(path: string): string {
  const { base, rest } = nearestReal(path, realPathSync);

  return join(base, ...rest);
}

// A path's nearest existing ancestor, at its real path as `resolveReal` reads it (the hosts' `realPathSync`, or the
// kernel's `identityPathSync` for a comparison), and the segments after it as written.
function nearestReal(path: string, resolveReal: (path: string) => string) {
  let ancestor = path;
  const rest: Array<string> = [];

  for (;;) {
    const parent = dirname(ancestor);
    let resolved: string | undefined;
    try {
      resolved = resolveReal(ancestor);
    } catch {
      resolved = undefined;
    }

    if (resolved !== undefined || parent === ancestor) {
      return { base: resolved ?? ancestor, rest };
    }

    rest.unshift(basename(ancestor));
    ancestor = parent;
  }
}
