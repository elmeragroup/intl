// Where a project's catalogs live: each locale's PO path, and the locale a PO path is the catalog of. A leaf, so a
// catalog import (catalog-import.ts, which Next's po-loader and Vite's `load` share) resolves its catalog without
// loading the extractor.
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import type { ProjectConfig } from "./project-config";
import { identityPathSync, realPathSync } from "./real-path";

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

  return config.locales.filter((locale) => catalogRealPath(catalogPath(config, locale)) === real);
}

// A catalog's real path, as the kernel resolves it (`identityPathSync`), or none when a `..` follows its nearest
// existing ancestor: the kernel climbs out of no missing directory, so joining that `..` onto the ancestor would name a
// file the path never reaches.
function catalogRealPath(path: string): string | undefined {
  const { base, rest } = nearestReal(path, identityPathSync);

  return rest.includes("..") ? undefined : join(base, ...rest);
}

// The kernel's own limit on the links one lookup follows (Linux's MAXSYMLINKS; macOS allows 32): past it a chain is a
// loop, and names no file.
const MAX_LINK_HOPS = 40;

/**
 * The file a write to a catalog's path lands on: its final component's symbolic links followed (a dangling one too, to
 * the file the write would create), then resolved through the nearest existing ancestor as the kernel resolves it.
 * Each relative link target is joined onto its link's directory as written, never collapsed, so `jump/../nb.po`
 * resolves `jump` first. What the catalog identity check and the writer agree on: a link is written through, never
 * replaced.
 *
 * @param path - The catalog's path, absolute.
 * @returns The target's real path; undefined when there is none: a link loop (more than 40 hops), or a `..` after a
 *   directory that does not exist, which a write fails on as Node's does (ENOENT, ELOOP), creating nothing.
 */
export function catalogTarget(path: string): string | undefined {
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
      return undefined;
    }

    // `join` would collapse `jump/..` before the kernel resolves `jump`.
    at = isAbsolute(link) ? link : `${dirname(at)}${sep}${link}`;
  }

  return catalogRealPath(at);
}

/** A file's identity on its device, which every hard link to it shares. */
export type FileId = { readonly dev: bigint; readonly ino: bigint };

/** What a catalog's path names: the file a write lands on, and that file's id when it exists. */
export type CatalogIdentity = {
  /** The real path a write lands on (`catalogTarget`). */
  readonly target: string;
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

  if (target === undefined) {
    return undefined;
  }

  let file: FileId | undefined;
  try {
    const stats = statSync(target, { bigint: true, throwIfNoEntry: false });
    file = stats === undefined ? undefined : { dev: stats.dev, ino: stats.ino };
  } catch {
    // A target that cannot be stated (a file where its directory goes, a denied directory) is compared by path alone.
    file = undefined;
  }

  return { target, file };
}

/**
 * Whether two catalog paths name one file: their targets are one real path, or both exist with one `(dev, ino)` (hard
 * links). An inode of 0 (a file system with no stable inodes) is no id: two such files would match by their number
 * alone, so they match by path only. A path with no identity names no file another could share.
 *
 * @param left - One identity.
 * @param right - The other.
 * @returns Whether a write to either replaces the other.
 */
export function sameCatalog(left: CatalogIdentity | undefined, right: CatalogIdentity | undefined): boolean {
  if (left === undefined || right === undefined) {
    return false;
  }

  return (
    left.target === right.target ||
    (left.file !== undefined &&
      right.file !== undefined &&
      left.file.ino !== 0n &&
      left.file.dev === right.file.dev &&
      left.file.ino === right.file.ino)
  );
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
