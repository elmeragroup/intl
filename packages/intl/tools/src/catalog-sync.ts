// A Catalog sync: what it read, what it may write over, what it wrote, what it left behind, and whether a catalog still
// reads as that. Two entry points, one per caller, over one plan: `extractCatalogs` (`elmera-intl extract`), the
// developer's own command, writes over whatever a catalog that existed at its read holds, and refuses one it read as
// absent whose path its write finds changed since; `syncCatalogs` (each sync of a watch) never writes over a
// translator's save, and never takes its own write for a save. What each decides from what it read is pure, in
// `catalog-plan.ts`; its file-system edges are `catalog-files.ts`'s.
import * as Effect from "effect/Effect";
import { relative } from "node:path";

import type { WriteOutcome } from "./catalog-files";
import {
  CatalogFiles,
  readCatalog,
  readRegularFile,
  sameBytes,
  catalogConflicts,
  catalogsSeparated,
} from "./catalog-files";
import type { CatalogPlan, CatalogRead, PlannedCatalog } from "./catalog-plan";
import { catalogChangedSinceAbsent, catalogShared, mergeCatalogs } from "./catalog-plan";
import type { UnusedEntries } from "./po";
import type { Problem } from "./problem";
import { scanProject } from "./project";
import { catalogPath } from "./project-catalogs";
import type { ProjectConfig } from "./project-config";

/** What a one-shot extract did. */
export type ExtractReport = {
  readonly problems: ReadonlyArray<Problem>;
  readonly messages: number;
  /** The catalogs it wrote. */
  readonly written: ReadonlyArray<string>;
};

/** What a watched sync left in the project's catalogs. */
export type CatalogRecord = {
  /**
   * Whether the catalog at `path` still holds exactly the bytes the sync left in it: a change to it is then the sync's
   * own. Reads the catalog when asked, synchronously (`readRegularFile`): its open never waits on a FIFO's writer, and
   * only a regular file is read.
   */
  readonly untouched: (path: string) => boolean;
};

/** No record: every catalog change is a change. */
export const NO_RECORD: CatalogRecord = { untouched: () => false };

/** A failed sync's per-path evidence for a first metadata sample. Absence supersedes even an earlier stamp. */
export type CatalogObservation = {
  readonly read: { readonly missing: boolean; readonly changed: () => boolean } | undefined;
  readonly separated: ReadonlyArray<() => boolean>;
};

/**
 * What one watched sync did. A sync with problems (`Failed`, exactly when there is at least one) left no record, and
 * wrote nothing unless a write found its catalog had become another locale's file (`CatalogShared`): the writes before
 * it stand.
 */
export type CatalogSyncResult =
  | {
      readonly _tag: "Failed";
      readonly problems: ReadonlyArray<Problem>;
      /** Per-path comparisons for a delayed first sample only. A failed sync never claims a later save as its own. */
      readonly observations: ReadonlyMap<string, CatalogObservation>;
    }
  | {
      readonly _tag: "Synced";
      /** The catalogs it wrote. */
      readonly written: ReadonlyArray<string>;
      /** A catalog was saved after the sync read it, so it wrote nothing more; another sync must follow. */
      readonly superseded: boolean;
      /** What it left. */
      readonly left: CatalogRecord;
    };

/**
 * Extract messages and write each locale's PO, for `elmera-intl extract`: drops entries no source uses, writes over
 * whatever a catalog that existed at its read holds, keeps no record. Existing translations, flags and the files are
 * kept when unchanged. Writes nothing when any source or catalog fails, or two locales' catalogs are one file; a write
 * that finds its catalog has become another locale's file (through a directory an earlier write made, `CatalogShared`),
 * or finds the path of a catalog it read as absent changed since (`CatalogChanged`, #187), stops there, the earlier
 * writes standing. The write sees a link retargeted after it chose the file to write up to its last lookup of where
 * the path leads, and a file at the path up to its last check, right before the rename (`writeCatalogFile`).
 *
 * @param config - The project config.
 * @returns The problems (if any), the message count and the files written; fails with `ProjectIoFailed` on I/O the
 *   commands do not classify.
 */
export const extractCatalogs = /* @__PURE__ */ Effect.fn("elmera-intl.extractCatalogs")(function* (
  config: ProjectConfig
) {
  // A plan with problems has no outputs (`CatalogPlan`), so it writes nothing.
  const { problems, messages, outputs } = yield* planCatalogs(config, "drop");

  // Each output in turn, skipping one whose text is unchanged (its mtime stays). An existing catalog is written over
  // whatever it holds: a directory made since cannot change the file an existing path names, so only a save since is
  // lost, which `extract` documents. A catalog read as absent is written only while its write's checks find nothing
  // changed at its path: its text was merged from nothing, so whatever the path reaches now (a file a second writer
  // created, or one a directory an earlier write made lets its link reach, #187) holds what the plan never read.
  const files = yield* CatalogFiles;
  const written: Array<string> = [];
  for (const output of outputs) {
    const outcome = yield* files.write({
      path: output.path,
      text: output.text,
      guard: output.read === undefined ? { _tag: "IfHolds", bytes: undefined } : { _tag: "Overwrite" },
      others: otherCatalogs(config, output),
    });

    if (outcome._tag === "Shared") {
      return {
        problems: [sharedAtWrite(config, output, outcome)],
        messages,
        written,
      } satisfies ExtractReport;
    }

    if (outcome._tag === "Changed") {
      return {
        problems: [
          catalogChangedSinceAbsent({ locale: output.locale, shown: relative(config.root, output.path) }),
        ],
        messages,
        written,
      } satisfies ExtractReport;
    }

    if (outcome._tag === "Written") {
      written.push(output.path);
    }
  }

  return { problems, messages, written } satisfies ExtractReport;
});

/**
 * One sync of a watch: keeps entries no source uses, and never writes over a catalog saved since it was read. A clean
 * sync leaves a record of the bytes it left in each catalog (`recordOf`).
 *
 * @param config - The project config.
 * @param beforeReads - Signal that a sample from now on can miss a save to a catalog the sync has read.
 * @returns `Failed` with the problems, or `Synced` with the files written, whether a save superseded it, and the record
 *   it left; fails with `ProjectIoFailed` on I/O the commands do not classify.
 */
export const syncCatalogs = /* @__PURE__ */ Effect.fn("elmera-intl.syncCatalogs")(function* (
  config: ProjectConfig,
  beforeReads: Effect.Effect<void> = Effect.void
) {
  const plan = yield* planCatalogs(config, "keep", beforeReads);

  if (plan.problems.length > 0) {
    return {
      _tag: "Failed",
      problems: plan.problems,
      observations: plan.observations,
    } satisfies CatalogSyncResult;
  }

  const files = yield* CatalogFiles;

  // Before the first write, every distinct path against its own snapshot: a save to any of them since the plan read it
  // supersedes the sync with nothing written, whichever file it names now.
  for (const output of plan.outputs) {
    if (!sameBytes(yield* files.read(output.path), output.read)) {
      return { _tag: "Synced", written: [], superseded: true, left: NO_RECORD } satisfies CatalogSyncResult;
    }
  }

  // Each catalog written, with the bytes the writer renamed onto it, in the order written; on completion, each catalog
  // left as it was read too: what the record vouches for (`recordOf`).
  const left = new Map<string, Uint8Array>();

  // A catalog may hold only the bytes it was read as: anything else is a save since the read, which this sync never
  // writes over. A text this sync wrote to another catalog is a save here too (a translator copying a catalog just
  // written onto the one being written, #145): each path is written once per sync, so no write of this sync's own can
  // be on it yet, and a write that would reach another catalog's file is refused as `Shared`, never taken for its own.
  for (const output of plan.outputs) {
    const outcome = yield* files.write({
      path: output.path,
      text: output.text,
      guard: { _tag: "IfHolds", bytes: output.read },
      others: otherCatalogs(config, output),
    });

    if (outcome._tag === "Shared") {
      // Earlier writes stand, so compare their committed bytes and the other paths' original reads.
      const observations = new Map(
        plan.outputs.map(({ path, read }) => [path, observationOf(path, left.get(path) ?? read)] as const)
      );

      observeConflicts(observations, [{ path: output.path, other: outcome.other }]);

      return {
        observations,
        _tag: "Failed",
        problems: [sharedAtWrite(config, output, outcome)],
      } satisfies CatalogSyncResult;
    }

    if (outcome._tag === "Changed") {
      return {
        _tag: "Synced",
        written: [...left.keys()],
        superseded: true,
        // Only what it wrote: the other catalogs may have been saved since the read, and the retry reads them again.
        left: recordOf(left),
      } satisfies CatalogSyncResult;
    }

    if (outcome._tag === "Written") {
      left.set(output.path, outcome.bytes);
    }
  }

  const written = [...left.keys()];
  for (const output of plan.outputs) {
    if (!left.has(output.path) && output.read !== undefined) {
      left.set(output.path, output.read);
    }
  }

  return { _tag: "Synced", written, superseded: false, left: recordOf(left) } satisfies CatalogSyncResult;
});

/**
 * Scan the sources, read each PO and merge: every catalog a sync would write, with what it was read as. Its scan reuses the
 * runtime's parse cache (`SourceCaches`).
 *
 * @param config - The project config.
 * @param unused - Whether entries no source uses any more are dropped (`extract`) or kept (`extract --watch`).
 * @param beforeReads - The watch's signal before the first PO read.
 * @returns The problems (if any), the message count, the outputs and the failed merge's observations.
 */
const planCatalogs = /* @__PURE__ */ Effect.fnUntraced(function* (
  config: ProjectConfig,
  unused: UnusedEntries,
  beforeReads: Effect.Effect<void> = Effect.void
) {
  const scanned = yield* scanProject(config);
  const refused = (problems: ReadonlyArray<Problem>) => {
    const plan: CatalogPlan = {
      problems,
      messages: scanned._tag === "Failed" ? 0 : scanned.messages.length,
      outputs: [],
    };
    return { ...plan, observations: new Map<string, CatalogObservation>() };
  };

  if (scanned._tag === "Failed") {
    return refused(scanned.problems);
  }

  if (scanned.unmatched.length > 0) {
    return refused(scanned.unmatched);
  }

  // Two locales whose catalogs are one file (a link, a hard link) would write it in turn, each replacing the other's:
  // refused before anything is read or written (#120).
  const shared = yield* catalogConflicts(config);

  if (shared.length > 0) {
    const plan = refused(shared.map(({ problem }) => problem));
    observeConflicts(plan.observations, shared);
    return plan;
  }

  // Each locale's PO, in the config's order, keyed by the exact path the storage reads and writes. Every locale's path
  // is a string of its own, which the config guarantees (`sharedCatalogPath`: unique locale identifiers, no `..` after
  // `{locale}`), and no two name one file (`catalogConflicts`), so each is read once with no dedupe. A write can
  // still make a path reach another's file (a directory it creates completes a link), which each write checks itself.
  yield* beforeReads;
  const catalogs: Array<CatalogRead> = [];
  for (const locale of config.locales) {
    catalogs.push(yield* readCatalog(config, locale));
  }

  const plan = mergeCatalogs(catalogs, scanned.messages, unused);
  // A refused merge has no outputs, but we still know what each path held, including an absent PO behind
  // a missing directory. Keep that evidence independent of which diagnostic refused the merge.
  const observations = new Map<string, CatalogObservation>();
  if (unused === "keep" && plan.problems.length > 0) {
    for (const { path, bytes } of catalogs) {
      observations.set(path, observationOf(path, bytes));
    }
  }

  return { ...plan, observations };
});

function observationOf(path: string, bytes: Uint8Array | undefined): CatalogObservation {
  return {
    read: { missing: bytes === undefined, changed: () => !sameBytes(readRegularFile(path), bytes) },
    separated: [],
  };
}

// Either path can be repaired before its first sample, without changing a byte. Recheck only
// the pairs that were actually sharing a file, including a link that changed during a write.
function observeConflicts(
  observations: Map<string, CatalogObservation>,
  conflicts: ReadonlyArray<{ readonly path: string; readonly other: string }>
): void {
  for (const { path, other } of conflicts) {
    const separated = () => catalogsSeparated(path, other);
    for (const member of [path, other]) {
      const current = observations.get(member);
      observations.set(member, {
        read: current?.read,
        separated: [...(current?.separated ?? []), separated],
      });
    }
  }
}

/**
 * Every configured catalog's path but the one a write goes to: what the write must not land on (`CatalogWrite.others`).
 *
 * @param config - The project config.
 * @param output - The locale and path written.
 * @returns The other locales' catalog paths, in the config's order.
 */
export function otherCatalogs(
  config: ProjectConfig,
  output: Pick<PlannedCatalog, "locale" | "path">
): ReadonlyArray<string> {
  return config.locales
    .filter((locale) => locale !== output.locale)
    .map((locale) => catalogPath(config, locale));
}

/**
 * The problem a write refused as `Shared` reports: the locale written, and the locale whose catalog it reached.
 *
 * @param config - The project config.
 * @param output - The locale and path written.
 * @param outcome - The write's outcome.
 * @returns A `CatalogShared` problem.
 */
export function sharedAtWrite(
  config: ProjectConfig,
  output: Pick<PlannedCatalog, "locale" | "path">,
  outcome: Extract<WriteOutcome, { readonly _tag: "Shared" }>
): Problem {
  // `outcome.other` is one of the write's `others`, each a configured locale's path; the path stands in otherwise.
  const other =
    config.locales.find((locale) => catalogPath(config, locale) === outcome.other) ?? outcome.other;

  return catalogShared(
    { locale: output.locale, shown: relative(config.root, output.path) },
    { locale: other, shown: relative(config.root, outcome.other) }
  );
}

/**
 * The record a clean sync leaves: each catalog's bytes as the sync left it, keyed by that catalog's path alone. A
 * superseded sync's record holds the catalogs it wrote, each with the bytes the writer renamed onto it. A completed
 * sync's also holds each catalog it did not write that existed, with the bytes it was read as: a catalog left as it
 * was, or one that already held the planned text (`Unchanged`). A change is the sync's own only on a path the record
 * holds and only while that path holds exactly those bytes: anything else, the bytes this sync wrote to another catalog
 * (a copy) included, is a change.
 *
 * @param left - Each catalog's path and the bytes the sync left in it; not changed after.
 * @returns The record.
 */
function recordOf(left: ReadonlyMap<string, Uint8Array>): CatalogRecord {
  return {
    untouched: (path) => {
      const ours = left.get(path);

      return ours !== undefined && sameBytes(readRegularFile(path), ours);
    },
  };
}
