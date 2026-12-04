// A Catalog sync: what it read, what it may write over, what it wrote, what it left behind, and whether a catalog still
// reads as that. Two entry points, one per caller, over one plan: `extractCatalogs` (`elmera-intl extract`), the
// developer's own command, writes over whatever a catalog holds; `syncCatalogs` (each sync of a watch) never writes
// over a translator's save, and never takes its own write for a save. What each decides from what it read is pure, in
// `catalog-plan.ts`; its file-system edges are `catalog-files.ts`'s.
import * as Effect from "effect/Effect";
import { Buffer } from "node:buffer";
import { relative } from "node:path";

import type { WriteOutcome } from "./catalog-files";
import {
  CatalogFiles,
  readCatalog,
  readRegularText,
  sameBytes,
  sharedCatalogProblems,
} from "./catalog-files";
import type { CatalogPlan, CatalogSnapshot, CatalogRead, WrittenCatalog } from "./catalog-plan";
import { catalogShared, mergeCatalogs } from "./catalog-plan";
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
   * Whether the catalog at `path` still reads exactly what the sync left in it: a change to it is then the sync's own.
   * Reads the catalog when asked, without blocking (`readRegularText`).
   */
  readonly untouched: (path: string) => boolean;
};

/** No record: every catalog change is a change. */
export const NO_RECORD: CatalogRecord = { untouched: () => false };

/**
 * What one watched sync did. A sync with problems (`Failed`, exactly when there is at least one) left no record, and
 * wrote nothing unless a write found its catalog had become another locale's file (`CatalogShared`): the writes before
 * it stand.
 */
export type CatalogSyncResult =
  | { readonly _tag: "Failed"; readonly problems: ReadonlyArray<Problem> }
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
 * whatever a catalog holds, keeps no record. Existing translations, flags and the files are kept when unchanged.
 * Writes nothing when any source or catalog fails, or two locales' catalogs are one file; a write that finds its
 * catalog has become another locale's file (through a directory an earlier write made) stops there, the earlier
 * writes standing.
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

  // Each output over whatever its path holds, skipping one whose text is unchanged (its mtime stays).
  const files = yield* CatalogFiles;
  const written: Array<string> = [];
  for (const output of outputs) {
    const outcome = yield* files.write({
      path: output.path,
      text: output.text,
      guard: { _tag: "Overwrite" },
      others: otherCatalogs(config, output),
    });

    if (outcome._tag === "Shared") {
      return {
        problems: [sharedAtWrite(config, output, outcome)],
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
 * sync takes its record after its last write, reading back each catalog it read (each it wrote, when superseded).
 *
 * @param config - The project config.
 * @returns `Failed` with the problems, or `Synced` with the files written, whether a save superseded it, and the record
 *   it left; fails with `ProjectIoFailed` on I/O the commands do not classify.
 */
export const syncCatalogs = /* @__PURE__ */ Effect.fn("elmera-intl.syncCatalogs")(function* (
  config: ProjectConfig
) {
  const plan: CatalogPlan = yield* planCatalogs(config, "keep");

  if (plan.problems.length > 0) {
    return { _tag: "Failed", problems: plan.problems } satisfies CatalogSyncResult;
  }

  const files = yield* CatalogFiles;

  // Before the first write, every distinct path against its own snapshot: a save to any of them since the plan read it
  // supersedes the sync with nothing written, whichever file it names now.
  for (const [path, snapshot] of plan.read) {
    if (!sameBytes((yield* files.read(path))?.bytes, snapshot?.bytes)) {
      return { _tag: "Synced", written: [], superseded: true, left: NO_RECORD } satisfies CatalogSyncResult;
    }
  }

  // Filled as writes succeed: the one index the guard below and the watch's record judge a text by.
  const own = new Map<string | undefined, Set<string>>();
  // Each catalog written, with its text, in the order written.
  const written = new Map<string, string>();

  // A path may hold its own snapshot, or a text of this sync's own (`isOwnWrite`); anything else is a save since,
  // which this sync never writes over.
  for (const output of plan.outputs) {
    const snapshot = plan.read.get(output.path);
    const outcome = yield* files.write({
      path: output.path,
      text: output.text,
      guard: {
        _tag: "IfHolds",
        holds: (current) =>
          sameBytes(current, snapshot?.bytes) ||
          isOwnWrite(own, snapshot?.text, (text) => sameBytes(current, Buffer.from(text, "utf8"))),
      },
      others: otherCatalogs(config, output),
    });

    if (outcome._tag === "Shared") {
      return {
        _tag: "Failed",
        problems: [sharedAtWrite(config, output, outcome)],
      } satisfies CatalogSyncResult;
    }

    if (outcome._tag === "Changed") {
      return {
        _tag: "Synced",
        written: [...written.keys()],
        superseded: true,
        left: captureRecord({ read: plan.read, written, own, ended: "superseded" }),
      } satisfies CatalogSyncResult;
    }

    if (outcome._tag === "Written") {
      written.set(output.path, output.text);
      own.set(snapshot?.text, (own.get(snapshot?.text) ?? new Set<string>()).add(output.text));
    }
  }

  return {
    _tag: "Synced",
    written: [...written.keys()],
    superseded: false,
    left: captureRecord({ read: plan.read, written, own, ended: "completed" }),
  } satisfies CatalogSyncResult;
});

/**
 * Scan the sources, read each PO and merge: every catalog a sync would write, and the POs it read. Its scan reuses the
 * runtime's parse cache (`SourceCaches`).
 *
 * @param config - The project config.
 * @param unused - Whether entries no source uses any more are dropped (`extract`) or kept (`extract --watch`).
 * @returns The problems (if any), the message count, the POs read and the outputs.
 */
const planCatalogs = /* @__PURE__ */ Effect.fnUntraced(function* (
  config: ProjectConfig,
  unused: UnusedEntries
) {
  const scanned = yield* scanProject(config);

  if (scanned._tag === "Failed") {
    return { problems: scanned.problems, messages: 0, read: new Map(), outputs: [] } satisfies CatalogPlan;
  }

  if (scanned.unmatched.length > 0) {
    return {
      problems: scanned.unmatched,
      messages: scanned.messages.length,
      read: new Map(),
      outputs: [],
    } satisfies CatalogPlan;
  }

  // Two locales whose catalogs are one file (a link, a hard link) would write it in turn, each replacing the other's:
  // refused before anything is read or written (#120).
  const shared = yield* sharedCatalogProblems(config);

  if (shared.length > 0) {
    return {
      problems: shared,
      messages: scanned.messages.length,
      read: new Map(),
      outputs: [],
    } satisfies CatalogPlan;
  }

  // Each locale's PO, in the config's order, keyed by the exact path the storage reads and writes. Every locale's path
  // is a string of its own, which the config guarantees (`sharedCatalogPath`: unique locale identifiers, no `..` after
  // `{locale}`), and no two name one file (`sharedCatalogProblems`), so each is read once with no dedupe. A write can
  // still make a path reach another's file (a directory it creates completes a link), which each write checks itself.
  const catalogs: Array<CatalogRead> = [];
  for (const locale of config.locales) {
    catalogs.push(yield* readCatalog(config, locale));
  }

  return mergeCatalogs(catalogs, scanned.messages, unused);
});

/**
 * Every configured catalog's path but the one a write goes to: what the write must not land on (`CatalogWrite.others`).
 *
 * @param config - The project config.
 * @param output - The locale and path written.
 * @returns The other locales' catalog paths, in the config's order.
 */
export function otherCatalogs(
  config: ProjectConfig,
  output: Pick<WrittenCatalog, "locale" | "path">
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
  output: Pick<WrittenCatalog, "locale" | "path">,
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

/** The texts one sync wrote, by the snapshot the path each went to held at the read (undefined: absent). */
type OwnWrites = ReadonlyMap<string | undefined, ReadonlySet<string>>;

/**
 * Whether a catalog path whose snapshot is `snapshot` holding `text` holds one of the sync's own writes: the one
 * definition the write guard and the watch's record of its own writes share. Configured catalogs that name one file
 * are refused before the sync and at each write (`CatalogShared`), so paths naming one file meet here only through a
 * link made while the sync runs. A text this sync wrote to a path with the same snapshot is its own: paths that name
 * one file (a link, a hard link) read one snapshot once the sync's check before its first write passed. So is a text
 * it wrote to a path that was absent at the read: that write may create a directory that makes a link reach a file
 * another path names, and the sync cannot know which. Anything else, a text this sync
 * wrote over another present snapshot included, is a save since: a catalog a translator copies onto another mid-sync
 * is kept when the copied catalog existed at the read. Left: when two paths' snapshots are one text, or a copied
 * catalog was just created, a copy between them cannot be told from the sync's own write through a link, since
 * content is all this knows.
 *
 * @param own - What the sync wrote, by snapshot.
 * @param snapshot - The path's text as the sync read it (undefined: absent).
 * @param holds - Whether the path holds a given text now: its bytes are that text's for the write guard, its text is
 *   that text for the record.
 * @returns Whether the path holds a text of the sync's own.
 */
function isOwnWrite(own: OwnWrites, snapshot: string | undefined, holds: (text: string) => boolean): boolean {
  return [own.get(snapshot), own.get(undefined)].some(
    (texts) => texts !== undefined && [...texts].some((text) => holds(text))
  );
}

/** How a sync ended: it wrote every output it had to, or a save since its read stopped it. */
type Ending = "completed" | "superseded";

/**
 * The record a clean sync leaves: each catalog path's own text, in one pass over its paths. A path's text is what it
 * reads back right after the writes, when the sync wrote anything and that is a text of the sync's own for the path
 * (`isOwnWrite`, the write guard's own definition, over the sync's own index); else the text the sync wrote to that
 * path; else, when the sync completed, its snapshot. The read-back is taken because links name one file, so an earlier
 * locale's path reads the last locale's write; no file event is classified in between. A read-back that is anything
 * else (a save, a copy that landed since the writes) leaves the path's text as it was, so it is a change. A superseded
 * sync considers only the paths it wrote: the others' snapshots may be stale, and the retry it queued reads them again.
 *
 * @param sync - What the sync read (every configured path, absent ones included, in the config's order), what it
 *   wrote, its index of its own writes, and how it ended.
 * @returns The record.
 */
function captureRecord(sync: {
  readonly read: ReadonlyMap<string, CatalogSnapshot | undefined>;
  readonly written: ReadonlyMap<string, string>;
  readonly own: OwnWrites;
  readonly ended: Ending;
}): CatalogRecord {
  const { read, written, own, ended } = sync;
  const texts = new Map<string, string>();
  for (const path of ended === "superseded" ? written.keys() : read.keys()) {
    const back = written.size > 0 ? readRegularText(path) : undefined;
    const text =
      back?._tag === "Text" && isOwnWrite(own, read.get(path)?.text, (ours) => ours === back.text)
        ? back.text
        : (written.get(path) ?? (ended === "completed" ? read.get(path)?.text : undefined));

    if (text !== undefined) {
      texts.set(path, text);
    }
  }

  return {
    untouched: (path) => {
      const ours = texts.get(path);

      if (ours === undefined) {
        return false;
      }

      // A catalog that is not UTF-8 is never the sync's own: the next sync reads it and refuses it.
      const now = readRegularText(path);

      return now._tag === "Text" && now.text === ours;
    },
  };
}
