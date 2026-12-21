// `extract --watch`: one debounced, add-only sync per burst of source or catalog changes. Add-only so a file saved
// mid-edit or a branch switch never drops a translation; explicit `extract` removes unused entries.
//
// The watch runs as ordered stages in scopes it owns (see `watchCatalogs`): the trees' deliveries admitted through a
// stop gate, classification, debounce, one sync at a time, and one fiber that writes every result in order. Which trees,
// and how their changes are delivered, is `watch-trees.ts`.
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { sep } from "node:path";

import { CatalogFiles, ioFailureReason } from "./catalog-files";
import type { CatalogObservation, CatalogRecord, CatalogSyncResult } from "./catalog-sync";
import { NO_RECORD, syncCatalogs } from "./catalog-sync";
import { isCatalogTemp } from "./catalog-write";
import type { Problem } from "./problem";
import { isExcludedDirectory, isProjectSource, SourceCaches, SourceDiscovery } from "./project";
import { catalogPath } from "./project-catalogs";
import type { ProjectConfig } from "./project-config";
import type { ProjectFormats } from "./project-formats-service";
import type { ProjectServices } from "./project-services";
import { projectServices } from "./project-services";
import type { Change, Intake } from "./watch-trees";
import {
  FileEvents,
  catalogStamp,
  followCatalogPath,
  includePrefixes,
  listenNative,
  movesTree,
  startPolling,
  watchRoots,
} from "./watch-trees";

/** What one sync did, or, in a watch that follows its config (`followConfig`), that it restarts on an edit. */
export type SyncResult =
  | { readonly _tag: "Written"; readonly files: ReadonlyArray<string> }
  | { readonly _tag: "Unchanged" }
  /** A catalog was saved during the sync before it wrote anything, so it wrote nothing; another sync follows. */
  | { readonly _tag: "Superseded" }
  | { readonly _tag: "Failed"; readonly problems: ReadonlyArray<Problem> }
  /** The config's text or root changed (see `followConfig`): written as it is accepted, before the watch restarts. */
  | { readonly _tag: "ConfigChanged" }
  /** The watch a restart started has written its first sync's result. */
  | { readonly _tag: "Restarted" };

/**
 * A sync that threw, I/O the extractor does not classify or a report that could not be written, as the result the
 * watch reports in its place.
 *
 * @param message - What the sync threw, as its message.
 * @returns A failed result with one `SyncFailed` problem naming the error.
 */
export function syncFailed(message: string): SyncResult {
  return {
    _tag: "Failed",
    problems: [
      {
        code: "SyncFailed",
        message,
        fix: "fix the file the error names; the next change retries",
      },
    ],
  };
}

/**
 * Where change events come from. `native` is the platform's file events (`fs.watch`, recursive); `poll` stats every
 * watched file again `intervalMs` after its previous pass over them ends, for hosts whose native events arrive late or
 * not at all (a container's bind mount, a network drive, a macOS whose fseventsd is saturated): slower to notice and
 * costlier, but it depends on no event daemon.
 */
export type WatchMode = { readonly _tag: "native" } | { readonly _tag: "poll"; readonly intervalMs: number };

/** The shortest poll interval: below it, a walk per tick of a real project is a continuous scan. */
export const MIN_POLL_MS = 10;
/** The longest delay Node's timers keep; a longer one becomes 1 ms. */
export const MAX_POLL_MS = 2_147_483_647;

/** A poll interval out of the range the poller takes. */
export type PollIntervalOutOfRange = { readonly _tag: "PollIntervalOutOfRange"; readonly intervalMs: number };

/**
 * Parse a poll interval into a polling watch mode.
 *
 * @param intervalMs - Milliseconds between walks.
 * @returns The polling mode, or `PollIntervalOutOfRange` for anything but a whole number from 10 to 2147483647.
 */
export function pollEvery(intervalMs: number): WatchMode | PollIntervalOutOfRange {
  return Number.isInteger(intervalMs) && intervalMs >= MIN_POLL_MS && intervalMs <= MAX_POLL_MS
    ? { _tag: "poll", intervalMs }
    : { _tag: "PollIntervalOutOfRange", intervalMs };
}

// Long enough to fold a branch switch or a formatter's multi-file save into one sync.
const DEBOUNCE_MS = 100;

/** A sync's extract failed on I/O the extractor does not classify, such as a file a checkout deletes mid-scan. */
export class SyncFailed
  extends /* @__PURE__ */ Schema.TaggedError<SyncFailed>()("SyncFailed", {
    /** The thrown error's message. */
    message: Schema.String,
  }) {}

/** What a sync's extract runs on: the commands' services but the formats, which only `check` loads. */
export type SyncServices = Exclude<ProjectServices, ProjectFormats>;

/**
 * One sync's extract: what the watch runs per burst of changes. A service so a test can count a sync, hold it, kill it,
 * or stand in its result. A save between a sync's read and its writes, or between its writes and the record it takes,
 * lands inside the step, so a test makes it through the storage (`CatalogFiles`), never here.
 */
export class CatalogSync
  extends /* @__PURE__ */ Context.Service<
    CatalogSync,
    {
      /** Sync the project's messages into its catalogs, as `syncCatalogs` does. */
      readonly extract: (
        config: ProjectConfig,
        beforeReads?: Effect.Effect<void>
      ) => Effect.Effect<CatalogSyncResult, SyncFailed>;
    }
  >()("elmera-intl/CatalogSync")
{
  /**
   * `syncCatalogs`, its failure a `SyncFailed`: I/O it does not classify, and, as when the extract was one
   * synchronous call whose every throw was the sync's failure, any defect of the step (the merge's and the record's
   * included). The watch reports it and retries on the next change.
   *
   * @returns A layer whose extract runs `syncCatalogs` on the host's services.
   */
  static layer(): Layer.Layer<CatalogSync, never, SyncServices> {
    return Layer.effect(
      CatalogSync,
      Effect.gen(function* () {
        // Only these services, never the rest of the builder's context: its current span (the layer's build) would
        // otherwise parent every sync's spans, which belong under `CatalogSync.extract`.
        const services = Context.pick(
          CatalogFiles,
          FileSystem.FileSystem,
          Path.Path,
          SourceDiscovery,
          SourceCaches
        )(yield* Effect.context<SyncServices>());

        return {
          extract: Effect.fn("CatalogSync.extract")(function* (
            config: ProjectConfig,
            beforeReads?: Effect.Effect<void>
          ) {
            return yield* syncCatalogs(config, beforeReads).pipe(
              Effect.provideContext(services),
              Effect.mapError((failure) => new SyncFailed({ message: ioFailureReason(failure) })),
              Effect.catchDefect((defect) =>
                Effect.fail(
                  new SyncFailed({ message: defect instanceof Error ? defect.message : String(defect) })
                )
              )
            );
          }),
        };
      })
    );
  }
}

/** Where a watch writes, each write in order, from one fiber. */
export type WatchOutput<R> = {
  /**
   * Writes one result: a sync's, or a problem that leaves part of the project unwatched. A write that fails is
   * written again as that sync's `SyncFailed`; when that fails too, the watch ends with the failure.
   */
  readonly report: (result: SyncResult) => Effect.Effect<void, never, R>;
  /** Writes that the watch has started, after the first sync's result. A failure ends the watch. */
  readonly ready: Effect.Effect<void, never, R>;
};

/** A started watch. */
export type Watching = {
  /**
   * Waits for the watch to stop (the stop signal, a write that fails for good, a defect, or its scope closing), then
   * ends as the stop ended (see `watchCatalogs`): dying with the failure of a write that failed for good, a worker's
   * defect, or a watcher that failed to close.
   */
  readonly done: Effect.Effect<void>;
  /**
   * Waits until the first sync's result and the ready line are written; dies with the failure of a write that failed
   * for good before then. For a host that starts the watch on its own call and must fail that call.
   */
  readonly reported: Effect.Effect<void>;
};

/**
 * What a watch's writer writes, in order: a result (a sync's, or a problem that leaves part of the project unwatched),
 * or the ready line.
 */
export type Output = { readonly _tag: "Result"; readonly result: SyncResult } | { readonly _tag: "Ready" };

/**
 * A problem that leaves part of the project unwatched, as the output its writer writes.
 *
 * @param problem - The problem.
 * @returns A failed result naming it.
 */
export const failed = (problem: Problem): Output => ({
  _tag: "Result",
  result: { _tag: "Failed", problems: [problem] },
});

// A superseded sync that wrote catalogs before it stopped reports them: they are written, and the retry follows.
function syncResult(result: CatalogSyncResult): SyncResult {
  return result._tag === "Failed"
    ? { _tag: "Failed", problems: result.problems }
    : result.written.length > 0
      ? { _tag: "Written", files: result.written }
      : result.superseded
        ? { _tag: "Superseded" }
        : { _tag: "Unchanged" };
}

// What every stage of one watch shares.
type Pipeline = {
  readonly config: ProjectConfig;
  readonly catalogs: ReadonlySet<string>;
  readonly includeRoots: ReadonlyArray<string>;
  // The last sync's record of what it left in the catalogs (`CatalogRecord`), opaque to the watch: classification asks
  // it, under the permit, whether a changed catalog is `untouched`, and only then takes the change for our own write.
  readonly record: Ref.Ref<CatalogRecord>;
  // Each admitted change, for classification.
  readonly intake: Queue.Queue<Change>;
  // Every output, in order, for the writer.
  readonly results: Queue.Queue<Output, Cause.Done>;
  // That a change can alter a catalog, for the debounce: coalesced, since one pending trigger restarts it as well as
  // many.
  readonly triggers: Queue.Queue<void>;
  // Held by a sync from its read until it has recorded its writes, and by each classification.
  readonly syncing: Semaphore.Semaphore;
  // Done once the watch must stop, and from then on the stop gate: the caller's stop signal, which the watch completes
  // itself the moment it halts on its own (a write that fails for good, a defect, its scope closing): whoever completed
  // it first started the stop.
  readonly stop: Deferred.Deferred<void>;
  // Done once every tree is watched (a poll's first walks taken): the first sync starts then.
  readonly sourcesOpened: Deferred.Deferred<void>;
  // Done when the first sync starts reading catalogs, after source discovery and preflight.
  readonly readingCatalogs: Deferred.Deferred<void>;
  // What the last clean sync left in each catalog, or what it was as the watch opened, before any.
  readonly clean: Map<string, CatalogObservation["read"]>;
  // Only paths awaiting their first sample. Their latest failed read never suppresses a later save.
  readonly pending: Map<string, CatalogObservation | undefined>;
  // Done once the first sync has run and its result and the ready line are queued: classification starts then.
  readonly firstSynced: Deferred.Deferred<void>;
  // Done once the ready line is written.
  readonly readyWritten: Deferred.Deferred<void>;
};

function asOpened(path: string): CatalogObservation["read"] {
  const stamp = catalogStamp(path);

  return { missing: stamp === undefined, changed: () => catalogStamp(path) !== stamp };
}

const makePipeline = /* @__PURE__ */ Effect.fnUntraced(function* (
  config: ProjectConfig,
  stop: Deferred.Deferred<void>
) {
  const catalogs = new Set(config.locales.map((locale) => catalogPath(config, locale)));
  return {
    config,
    stop,
    catalogs,
    includeRoots: includePrefixes(config),
    record: yield* Ref.make<CatalogRecord>(NO_RECORD),
    intake: yield* Queue.unbounded<Change>(),
    results: yield* Queue.unbounded<Output, Cause.Done>(),
    triggers: yield* Queue.dropping<void>(1),
    syncing: yield* Semaphore.make(1),
    sourcesOpened: yield* Deferred.make<void>(),
    readingCatalogs: yield* Deferred.make<void>(),
    clean: new Map([...catalogs].map((path) => [path, asOpened(path)] as const)),
    pending: new Map([...catalogs].map((path) => [path, undefined] as const)),
    firstSynced: yield* Deferred.make<void>(),
    readyWritten: yield* Deferred.make<void>(),
  } satisfies Pipeline;
});

/**
 * Writes one result, written again as `SyncFailed` when its write fails; it dies when that write fails too. Each call
 * of `report` is deferred into the write, so a host's `report` that throws as it is called, before it returns an
 * effect, fails the write as one that fails inside its effect does.
 *
 * @template R - What the output's writes need.
 * @param output - Where the result is written.
 * @param result - The result.
 * @returns The write.
 */
export const writeResult = <R>(output: WatchOutput<R>, result: SyncResult) =>
  Effect.suspend(() => output.report(result)).pipe(
    Effect.catchDefect((defect) =>
      Effect.suspend(() =>
        output.report(syncFailed(defect instanceof Error ? defect.message : String(defect)))
      )
    )
  );

// The one writer: every output in order, each failed result written again as SyncFailed. A write that fails for good
// halts the watch and ends the writer with its failure.
function writer<R>(pipeline: Pipeline, output: WatchOutput<R>) {
  const write = (next: Output) => (next._tag === "Ready" ? output.ready : writeResult(output, next.result));

  return Effect.gen(function* () {
    for (;;) {
      const next = yield* Queue.take(pipeline.results);
      yield* write(next).pipe(Effect.onError(() => haltOnOwn(pipeline)));

      if (next._tag === "Ready") {
        yield* Deferred.succeed(pipeline.readyWritten, undefined);
      }
    }
  }).pipe(Effect.catchIf(Cause.isDone, () => Effect.void));
}

// One sync. Its read, its writes and their record happen under the permit, so no change is classified against a
// record that is about to change; a trigger queued before the permit was taken is for a change this sync reads. A
// running sync is never cut short: stopping waits for it, and its result is still written.
function syncStep(pipeline: Pipeline, catalogSync: CatalogSync["Service"]) {
  return Effect.gen(function* () {
    yield* Queue.clear(pipeline.triggers);
    const first = !Deferred.isDoneUnsafe(pipeline.firstSynced);
    const result = yield* catalogSync.extract(
      pipeline.config,
      first ? Deferred.succeed(pipeline.readingCatalogs, undefined).pipe(Effect.asVoid) : Effect.void
    );
    // Preflight can observe a conflict without reading the PO. Keep its last read alongside that
    // evidence until a successful sync replaces all failed observations with its own record.
    for (const path of pipeline.pending.keys()) {
      if (result._tag === "Synced") {
        const { left } = result;
        pipeline.pending.set(path, undefined);
        if (left !== NO_RECORD) {
          pipeline.clean.set(path, { missing: false, changed: () => !left.untouched(path) });
        }
      } else {
        const observation = result.observations.get(path);
        if (observation !== undefined) {
          pipeline.pending.set(path, {
            read: observation.read ?? pipeline.pending.get(path)?.read,
            separated: observation.separated,
          });
        }
      }
    }
    // A sync with problems leaves no record: whatever its catalogs hold now, the next change to any of them syncs
    // (and a catalog it could not read is not read again here).
    yield* Ref.set(pipeline.record, result._tag === "Synced" ? result.left : NO_RECORD);

    // A superseded sync queues its retry itself, without waiting for another file event: the save that stopped it may
    // be judged the sync's own by the record, and then no event would start the retry.
    if (result._tag === "Synced" && result.superseded) {
      yield* Queue.offer(pipeline.triggers, undefined);
    }

    return syncResult(result);
  }).pipe(
    // A sync that failed leaves no record either, and may have read no catalog: a path awaiting its first sample with no
    // evidence yet is compared with its latest clean state, so a save no sync has read is still seen (#227).
    Effect.catchTag("SyncFailed", (failure) => {
      for (const [path, evidence] of pipeline.pending) {
        pipeline.pending.set(path, evidence ?? { read: pipeline.clean.get(path), separated: [] });
      }

      return Ref.set(pipeline.record, NO_RECORD).pipe(Effect.as(syncFailed(failure.message)));
    }),
    Semaphore.withPermit(pipeline.syncing),
    Effect.flatMap((result) => Queue.offer(pipeline.results, { _tag: "Result", result })),
    Effect.uninterruptible
  );
}

// A link can return to the very file an early sample saw, after the sync read or wrote something else.
// A later sample can miss a save even if that save deleted the link or replaced it with a plain file.
const catalogBaseline = /* @__PURE__ */ Effect.fnUntraced(function* (
  pipeline: Pipeline,
  path: string,
  alias: boolean,
  refresh: Effect.Effect<void>
) {
  const compareRecord =
    alias || Deferred.isDoneUnsafe(pipeline.readingCatalogs) || Deferred.isDoneUnsafe(pipeline.firstSynced);
  yield* Deferred.await(pipeline.firstSynced);
  const shouldRefresh = yield* pipeline.syncing.withPermit(
    Effect.gen(function* () {
      // Without evidence or a record, a problem in the sources or between two other catalogs ended the last sync, or a
      // save superseded it. Its fix, or the retry, starts a sync that reads this catalog, so the first sample stands.
      if (
        pipeline.pending.get(path) !== undefined ||
        (compareRecord && (yield* Ref.get(pipeline.record)) !== NO_RECORD)
      ) {
        return true;
      }
      pipeline.pending.delete(path);
      return false;
    })
  );
  if (!shouldRefresh) {
    return "sampled" as const;
  }
  // Refresh before comparing against the latest evidence. The metadata lookup can stall, so it
  // must never hold the permit, delay readiness or block shutdown.
  yield* refresh;
  // A later sync may already be running. Consume this path's latest observation under the same permit
  // as ordinary classification, then leave every subsequent save to the normal record.
  return yield* pipeline.syncing.withPermit(
    Effect.gen(function* () {
      const observation = pipeline.pending.get(path);
      pipeline.pending.delete(path);
      if (
        (yield* Ref.get(pipeline.record)) !== NO_RECORD ||
        observation?.read?.changed() === true ||
        observation?.separated.some((separated) => separated()) === true
      ) {
        return "compare" as const;
      }
      if (observation === undefined) {
        return "sampled" as const;
      }
      return observation.read?.missing === true ? ("missing" as const) : ("refreshed" as const);
    })
  );
});

// Whether a change can alter a catalog, against the record as it stood when its batch was taken: a catalog the last
// sync did not leave untouched, a project source, or a rename that moved a tree under an include root. A catalog
// write's temporary file is none of these: it appears and is renamed onto the catalog within the write, so under an
// include root it would read as a tree moved away (or, under `src/**`, a source), and start a second sync for nothing.
function alters(pipeline: Pipeline, record: CatalogRecord, change: Change): boolean {
  if (change.path === null) {
    return true;
  }

  // Before the include globs, which may match a dotfile (`src/**`).
  if (isCatalogTemp(change.path)) {
    return false;
  }

  if (pipeline.catalogs.has(change.path)) {
    if (!record.untouched(change.path)) {
      return true;
    }
  } else if (isProjectSource(pipeline.config, change.path)) {
    return true;
  }

  return change.event === "rename" && movesTree(pipeline.includeRoots, change.path);
}

// Classification, from the first sync on: every change admitted since the last one, under one permit (so never while a
// sync runs, and a catalog's change is judged by asking the last sync's record), queues one trigger when any can alter
// a catalog. A burst is one classification and one trigger.
const classifier = /* @__PURE__ */ Effect.fnUntraced(function* (pipeline: Pipeline) {
  yield* Deferred.await(pipeline.firstSynced);

  for (;;) {
    const changes = yield* Queue.takeAll(pipeline.intake);
    const fires = yield* Ref.get(pipeline.record).pipe(
      Effect.map((record) => changes.some((change) => alters(pipeline, record, change))),
      Semaphore.withPermit(pipeline.syncing)
    );

    if (fires) {
      yield* Queue.offer(pipeline.triggers, undefined);
    }
  }
});

// The debounce: after a trigger, one sync once no trigger has come for DEBOUNCE_MS. Each wait is a relative sleep (the
// live clock's setTimeout, not a wall-clock deadline), so a wall-clock correction neither delays nor hastens a sync.
function debouncer(pipeline: Pipeline, sync: Effect.Effect<void>) {
  const quiet = Queue.take(pipeline.triggers).pipe(
    Effect.as(false),
    Effect.timeoutOrElse({ duration: DEBOUNCE_MS, orElse: () => Effect.succeed(true) })
  );

  return Effect.gen(function* () {
    for (;;) {
      yield* Queue.take(pipeline.triggers);
      let settled = false;

      while (!settled) {
        settled = yield* quiet;
      }

      yield* sync;
    }
  });
}

// The watch halts on its own (a write that fails for good, a defect, its scope closing): it completes the stop signal
// itself, so a stop asked for from then on never counts as the one that stopped it.
const haltOnOwn = (pipeline: Pipeline) => Deferred.succeed(pipeline.stop, undefined);

// The watch's own scope, and the two children its stop closes.
type Scopes = {
  readonly own: Scope.Scope;
  readonly sources: Scope.Closeable;
  readonly workers: Scope.Closeable;
};

// The watch's end as a waiter sees it, told apart from whatever else a `waiting` race may give.
class WatchEnded {
  readonly exit: Exit.Exit<void>;

  constructor(exit: Exit.Exit<void>) {
    this.exit = exit;
  }
}

/**
 * A watch's outcome, `ended`, handed to whoever takes `done`, who then owns reporting it; `unclaimed` is what a scope's
 * close ends as: the outcome, unless a caller took it, so an interrupted caller never hides a defect. The outcome has
 * one recipient: a `done` taken after the scope's close reported it ends clean. Each caller
 * claims the outcome in the step it begins to wait, and the scope's close honours every claim until its caller has
 * taken the outcome, declined it or been interrupted, so who reports it never rests on which fiber runs first.
 * `claiming` is that wait for a caller that may decline the outcome once the watch has ended (a start the host
 * stopped, whose end is `done`'s to report), which then ends clean, taking nothing, and that waits for it inside
 * `waiting` (a race with its other outcomes).
 *
 * @param ended - Waits for the watch's end, and ends as it did.
 * @returns `done` and `claiming`, for the callers, and `unclaimed`, for the scope's close.
 */
export function handOff(ended: Effect.Effect<Exit.Exit<void>>) {
  // Whether a caller took the outcome, so the scope's close reports nothing; and whether the close reported it, so a
  // caller who takes it after the close takes nothing. Each is decided in one synchronous step.
  let delivered = false;
  let reported = false;
  // The callers waiting, each released once it has taken the outcome, declined it or been interrupted.
  const claims = new Set<Deferred.Deferred<void>>();
  const claiming = <A, E, R>(
    declines: () => boolean,
    waiting: (end: Effect.Effect<WatchEnded>) => Effect.Effect<A | WatchEnded, E, R>,
    onCleanEnd: () => A
  ) =>
    // The claim, delivery commit, and release run uninterruptibly; only `waiting` itself is interruptible. `ended`
    // succeeds with the watch's `Exit` value so an interrupted waiter never observes a failure before committing
    // ownership; failure is replayed only after `delivered = true` commits uninterruptibly.
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const claim = Deferred.makeUnsafe<void>();
        claims.add(claim);
        const end: Effect.Effect<WatchEnded> = ended.pipe(Effect.map((exit) => new WatchEnded(exit)));

        return restore(waiting(end)).pipe(
          Effect.flatMap((result): Effect.Effect<A> => {
            if (!(result instanceof WatchEnded)) {
              return Effect.succeed(result);
            }

            if (declines() || reported || delivered) {
              return Effect.succeed(onCleanEnd());
            }

            delivered = true;

            return Exit.isSuccess(result.exit)
              ? Effect.succeed(onCleanEnd())
              : Effect.failCause(result.exit.cause);
          }),
          Effect.ensuring(
            Effect.sync(() => {
              claims.delete(claim);
              Deferred.doneUnsafe(claim, Effect.void);
            })
          )
        );
      })
    );

  return {
    done: claiming(
      () => false,
      (end) => end,
      () => undefined
    ),
    claiming,
    unclaimed: ended.pipe(
      Effect.flatMap((exit) =>
        Effect.forEach([...claims], Deferred.await, { discard: true }).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (delivered) {
                return Effect.void;
              }

              reported = true;

              return exit;
            })
          )
        )
      )
    ),
  };
}

// The watch's one stop, and the outcome everyone who waits for it shares. One fiber runs it, uninterruptibly, once the
// stop signal comes (the gate, shut by the caller or a halt): it closes `sources`, so the watchers close at once; closes
// `workers`, which drops a pending sync and waits for a running one; ends the results; and joins the writer, so every
// result already made is written. It ends as the writing ended, then as a worker's defect, then as the watchers closed,
// and settles `finished` with that.
//
// The writer and that stopper are acquired together on `own`, each forked detached, so neither depends on `own` being
// open: an acquire is uninterruptible and its release always runs, at once when `own` is closed already (a caller
// scope closed before the watch, or during its setup), else first as `own` closes, whatever the caller's strategy. The
// release halts the watch, waits for the stopper, and fails with the stop's outcome unless `done` handed it to someone,
// so an interrupted caller never hides a defect.
const ownedStop = /* @__PURE__ */ Effect.fnUntraced(function* <R>(
  pipeline: Pipeline,
  scopes: Scopes,
  writes: Effect.Effect<void, never, R>
) {
  // A worker's defect: it halts the watch, and the stop ends with it.
  let defect: Cause.Cause<never> | undefined;
  const finished = yield* Deferred.make<Exit.Exit<void>>();
  // The stop's outcome, for `done`'s caller or a start that failed with it.
  const outcome = handOff(Deferred.await(finished));
  const shutdown = Effect.fnUntraced(
    function* (writing: Fiber.Fiber<void>) {
      const closed = yield* Effect.exit(Scope.close(scopes.sources, Exit.void));
      yield* Scope.close(scopes.workers, Exit.void);
      yield* Queue.end(pipeline.results);
      yield* Fiber.join(writing);

      if (defect !== undefined) {
        return yield* Effect.failCause(defect);
      }

      return yield* closed;
    },
    (effect) =>
      Effect.exit(effect).pipe(
        Effect.flatMap((exit) => Deferred.succeed(finished, exit)),
        Effect.uninterruptible
      )
  );
  const fibers = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const writing = yield* Effect.forkDetach(writes);
      const stopping = yield* Deferred.await(pipeline.stop).pipe(
        Effect.andThen(shutdown(writing)),
        Effect.forkDetach
      );

      return { writing, stopping };
    }),
    ({ stopping }) =>
      haltOnOwn(pipeline).pipe(Effect.andThen(Fiber.await(stopping)), Effect.andThen(outcome.unclaimed))
  ).pipe(Scope.provide(scopes.own));

  return {
    // The writer, for a host that waits for its first writes.
    writing: fibers.writing,
    // Waits for the stop, then hands its outcome to the caller.
    done: outcome.done,
    // Races startup against the stop without losing the outcome when the other branch wins.
    claiming: outcome.claiming,
    // A worker whose defect halts the watch, the stop then ending with it.
    supervised: <A>(worker: Effect.Effect<void, never, A>) =>
      worker.pipe(
        Effect.onError((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.suspend(() => {
                defect ??= cause;

                return haltOnOwn(pipeline);
              })
        )
      ),
  };
});

/**
 * Sync the catalogs now, then after every change to a source file the config includes or to a catalog. Syncs add
 * messages and references and never remove an entry or a translation; a sync that finds a problem writes nothing.
 * The catalogs it writes do not trigger another sync.
 *
 * The watch owns a scope inside the caller's, with two children: `sources`, which opens the trees and holds their
 * native listeners or poll walks, and `workers`, the first sync, classification and the debounce. Each delivery is
 * admitted through the stop gate as it happens: its warnings to the writer, its changes to classification, which (never
 * while a sync runs) queues a trigger for the debounce; then one sync runs, and its result joins the outputs, which one
 * fiber writes in order. Syncs never overlap, and no sync waits for a write.
 *
 * Returns once the trees are watched (a poll's first walks taken, the next ones timed from the first sync) and the first
 * sync has run, so no change after it returns is missed. A stop during the start (or before it) ends the start once the
 * stop has run, with no first sync unless that had begun, and with the stop's outcome when that is a failure.
 *
 * One stop, whatever asks first (the stop signal, a write that fails for good, a defect, a tree that fails to open, or
 * the caller's scope closing): the gate shuts, so nothing delivered after it is admitted; `sources` closes, so the
 * watchers close at once (a tree still opening first, so a watcher it is acquiring is closed too); `workers` closes,
 * dropping a pending sync and waiting for a running one; then every result already made is written. It ends as the
 * writing ended, then as the workers ended, then as the watchers closed. `done` delivers that outcome; when nothing
 * does (an interrupted `done`, or no `done`), the scope's close fails with it, so no defect is lost, and a `done` taken
 * after that ends clean, so none is reported twice.
 *
 * @param config - The project config.
 * @param mode - Where change events come from.
 * @param stop - Done when the watch should stop; from then on no change is accepted. The watch completes it itself the
 *   moment it halts on its own, before any cleanup, so a caller that completes it (`Deferred.doneUnsafe` returning
 *   true) knows its stop is the one that stopped the watch.
 * @param output - Where the results and the ready line are written.
 * @returns An effect that starts the watch in its scope.
 */
export const watchCatalogs = /* @__PURE__ */ Effect.fn("elmera-intl.watch.start")(function* <R>(
  config: ProjectConfig,
  mode: WatchMode,
  stop: Deferred.Deferred<void>,
  output: WatchOutput<R>
) {
  const catalogSync = yield* CatalogSync;
  const pipeline = yield* makePipeline(config, stop);
  const { results } = pipeline;
  // The watch's own scope: closed in order whatever the caller's strategy, its stop first.
  const own = yield* Scope.fork(yield* Effect.scope, "sequential");
  const sources = yield* Scope.fork(own, "sequential");
  // `sources` closes `opening` before `watchers` (the last child first), so a watcher a tree is still acquiring as the
  // stop lands is held by `watchers` when that closes it.
  const watchers = yield* Scope.fork(sources, "sequential");
  const opening = yield* Scope.fork(sources, "sequential");
  const workers = yield* Scope.fork(own, "sequential");
  const owned = yield* ownedStop(pipeline, { own, sources, workers }, writer(pipeline, output));
  const isHalted = () => Deferred.isDoneUnsafe(stop);

  const notifications = new Map<string, Queue.Queue<Change>>();
  for (const path of pipeline.catalogs) {
    notifications.set(path, yield* Queue.dropping<Change>(1));
  }
  // The stop gate, at delivery: each warning and change is admitted at once, synchronously, as the tree delivers it
  // (warnings to the writer, catalog changes to their sampler, everything else to classification).
  // A metadata lookup, like a poll walk, only delivers a change if it finishes before the stop.
  const admit = (item: Intake): void => {
    if (isHalted()) {
      return;
    }

    if (item.problems.length > 0) {
      Queue.offerAllUnsafe(
        results,
        item.problems.map((problem) => failed(problem))
      );
    }

    for (const change of item.changes) {
      const queue = change.path === null ? undefined : notifications.get(change.path);
      // The catalog's one slot keeps a genuine edit over a pending `rename`: the follow may suppress that `rename` as
      // a delayed duplicate of a transition already delivered, and a dropped `change` would be lost with it.
      if (queue !== undefined && change.event === "change" && Queue.isFullUnsafe(queue)) {
        Queue.takeUnsafe(queue);
      }
      Queue.offerUnsafe(queue ?? pipeline.intake, change);
    }
  };
  // A directory the config excludes holds no source; one holding a catalog is still walked.
  const prune = (directory: string): boolean =>
    isExcludedDirectory(config, directory) &&
    ![...pipeline.catalogs].some((catalog) => catalog.startsWith(`${directory}${sep}`));
  // A recursive watcher can normalize a climb lexically before opening it (Linux), or name its
  // events relative to the directory the kernel reached (macOS). Neither tree is a source root.
  const roots = watchRoots(
    pipeline.includeRoots,
    [...pipeline.catalogs].filter((path) => !path.split(sep).includes(".."))
  );
  const followAliases = Effect.forEach(
    notifications,
    ([path, events]) =>
      owned
        .supervised(
          followCatalogPath(
            path,
            mode._tag === "poll" ? mode.intervalMs : 250,
            mode._tag,
            events,
            (change) => {
              if (!isHalted()) {
                Queue.offerUnsafe(pipeline.intake, change);
              }
            },
            (alias, refresh) => catalogBaseline(pipeline, path, alias, refresh)
          )
        )
        .pipe(Effect.forkIn(watchers, { startImmediately: true })),
    { discard: true }
  );
  // This halt check only saves work (#137). A stop can still land between the check and a subscription or
  // first poll walk. Closing `opening` and `watchers` gives the same end state either way, so the scope sweeps
  // assert that outcome, never a scheduler-dependent count of calls. A failure to open stops the watch.
  const open = Effect.suspend(() =>
    isHalted()
      ? Effect.void
      : (mode._tag === "poll"
          ? startPolling(
              roots,
              mode.intervalMs,
              prune,
              admit,
              owned.supervised,
              Deferred.await(pipeline.firstSynced)
            )
          : listenNative(roots, admit)
        ).pipe(
          Scope.provide(watchers),
          Effect.andThen(followAliases),
          Effect.andThen(Deferred.succeed(pipeline.sourcesOpened, undefined))
        )
  );
  yield* owned.supervised(open).pipe(Effect.forkIn(opening));
  const sync = syncStep(pipeline, catalogSync);
  // Once the trees are watched: the first sync, then its result and the ready line, in one step the stop waits for;
  // none once the stop has begun.
  const firstSync = Deferred.await(pipeline.sourcesOpened).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        isHalted()
          ? Effect.void
          : sync.pipe(
              Effect.andThen(Queue.offer(results, { _tag: "Ready" })),
              // Not once the watch has halted meanwhile: the start then waits for the stop, and ends as it did.
              Effect.andThen(
                Effect.suspend(() =>
                  isHalted() ? Effect.void : Deferred.succeed(pipeline.firstSynced, undefined)
                )
              )
            )
      ).pipe(Effect.uninterruptible)
    )
  );
  // Every worker forks into `workers`; once the stop has closed it, none starts.
  for (const worker of [firstSync, classifier(pipeline), debouncer(pipeline, sync)]) {
    yield* owned.supervised(worker).pipe(Effect.forkIn(workers));
  }
  // Until the first sync is queued, or the stop has run: then the start ends as the stop did.
  yield* owned.claiming(
    () => false,
    (end) => Effect.raceFirst(Deferred.await(pipeline.firstSynced), end),
    () => undefined
  );

  return {
    done: owned.done,
    reported: Effect.raceFirst(Deferred.await(pipeline.readyWritten), Fiber.join(owned.writing)),
  } satisfies Watching;
});

/** The services a watch runs on: the sync's extract, the file events, and the file system its config is read from. */
export type WatchServices = CatalogSync | FileEvents | FileSystem.FileSystem | Path.Path;

/**
 * The services a host provides its watch and its commands, in production: the project's services on Node (with the
 * session's own memos), the sync's extract on them, and Node's file events. Built once per session.
 *
 * @returns The layer.
 */
export function hostServices(): Layer.Layer<WatchServices | ProjectServices> {
  return Layer.mergeAll(Layer.provideMerge(CatalogSync.layer(), projectServices()), FileEvents.layer());
}
