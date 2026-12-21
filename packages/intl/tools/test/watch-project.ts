import * as NodePath from "@effect/platform-node-shared/NodePath";
import { makeMethods, test } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { mkdirSync, statSync, realpathSync } from "node:fs";

import type { ProjectIoFailed } from "../src/catalog-files";
import { CatalogFiles, ioFailureReason } from "../src/catalog-files";
import type { CatalogSyncResult } from "../src/catalog-sync";
import { catalogPath } from "../src/project-catalogs";
import type { ProjectConfig } from "../src/project-config";
import { loadConfig } from "../src/project-config";
import { readConfigSnapshot } from "../src/project-config-read";
import type { ProjectServices } from "../src/project-services";
import { projectServices } from "../src/project-services";
import type { SyncResult, SyncServices, Watching, WatchMode, WatchOutput, WatchServices } from "../src/watch";
import { CatalogSync, SyncFailed, watchCatalogs } from "../src/watch";
import type { Following } from "../src/watch-follow";
import { followConfig } from "../src/watch-follow";
import type { TreeListener } from "../src/watch-trees";
import { BetweenWalks, FileEvents, SampleCatalog, catalogSample } from "../src/watch-trees";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";
import { SYNC_FILE_SYSTEM } from "./sync-file-system";

// The watch tests' shared project and helpers: the executable's and in-process watches (`watch.test.ts`,
// `watch-lifecycle.test.ts`), and the watch on the test clock: its timing (`watch-clock.test.ts`) and the saves it keeps
// (`watch-saves.test.ts`).

/** The watched project's config: every source under `src`, one Norwegian catalog. */
export const CONFIG = { include: ["src/**/*.{ts,tsx}"], catalogs: "messages/{locale}.po", locales: ["nb"] };
/** The runtime import every source starts with. */
export const IMPORT = `import { T } from "@elmeragroup/intl/react";\n`;

// Every watch here polls: a stat of each watched file every 50 ms sees an edit whatever the host's file events do
// (macOS delivers them through fseventsd, which a busy host delays by seconds or drops), so each wait ends on the edit,
// not on the event daemon. `--poll` and `watchProject`'s mode are the same seam the CLI and the Vite plugin expose to
// such hosts. The native events stay the default: `watch-native.test.ts` runs the executable on them on Linux, and the
// native cases here feed it events by hand.

/** The poll interval, as the CLI takes it. */
export const POLL_MS = "50";
/** The poll interval, as a watch mode. */
export const POLLING: WatchMode = { _tag: "poll", intervalMs: Number(POLL_MS) };

/**
 * A source file with one message.
 *
 * @param text - The message.
 * @returns The file's text.
 */
export function component(text: string): string {
  return `${IMPORT}export const C = () => <T>${text}</T>;\n`;
}

/**
 * The watch tests' `it`: each test owns its project (see `Project`), seeded with the config and one source. Every
 * helper takes the project, and no test reads a shared root after an await, so one that overruns cannot touch the next
 * test's files. Every wait ends by the project's deadline.
 */
export const it = makeMethods(
  test.extend("project", ({ task }, { onCleanup }) => {
    const { project, close } = openProject("elmera-intl-watch-", task.timeout);
    onCleanup(close);
    project.write("elmera-intl.json", JSON.stringify(CONFIG));
    project.write("src/page.tsx", component("Hello"));

    return project;
  })
);

/**
 * The project's config, as the watch reads it.
 *
 * @param project - The project.
 * @returns The parsed config.
 * @throws The config's problem, when the test wrote an invalid one.
 */
export function projectConfig(project: Project): ProjectConfig {
  const loaded = loadConfig(project.path("elmera-intl.json"));

  if (loaded._tag !== "Config") {
    throw new Error(loaded.problem.message);
  }

  return loaded.config;
}

/**
 * The services `watchProject` runs a session on, as the Vite plugin hands them over: `syncCatalogs` on the project's
 * services on Node and Node's file events, built and released by the session itself.
 *
 * @param events - The file events it provides; Node's unless a test delivers its own.
 * @param sync - The sync's extract it provides; `syncCatalogs` unless a test holds it.
 * @returns The layer.
 */
export function watchServices(
  events: Layer.Layer<FileEvents> = FileEvents.layer(),
  sync: Layer.Layer<CatalogSync, never, SyncServices> = CatalogSync.layer()
): Layer.Layer<WatchServices> {
  return Layer.mergeAll(Layer.provideMerge(sync, projectServices()), events);
}

/**
 * The services a host provides a CLI program: the project's services on Node, and the sync's extract on them.
 *
 * @param sync - The sync's extract; `syncCatalogs` unless a test holds it.
 * @returns A layer providing both.
 */
export function catalogServices(
  sync: Layer.Layer<CatalogSync, never, SyncServices> = CatalogSync.layer()
): Layer.Layer<CatalogSync | ProjectServices> {
  return Layer.provideMerge(sync, projectServices());
}

// The synchronous file system, with Node's paths.
const SYNC_PLATFORM = Layer.merge(SYNC_FILE_SYSTEM, NodePath.layer);

/**
 * `catalogServices` built synchronously, on the synchronous file system (`SYNC_FILE_SYSTEM`) and Node's paths: a
 * program forked on it runs up to its first suspension of its own, as when every read was synchronous. Node's services
 * import the platform as they are built, a suspension before the program starts.
 *
 * @returns A layer providing the sync's extract and the commands' services.
 */
export function syncCatalogServices(): Layer.Layer<CatalogSync | ProjectServices> {
  return Layer.provideMerge(CatalogSync.layer(), projectServices(CatalogFiles.layer(), SYNC_PLATFORM));
}

/**
 * Node's catalog files, each operation wrapped by `wrap`: a test's hook after one of a command's storage operations.
 *
 * @param wrap - The operations, given the live ones.
 * @returns A `CatalogFiles` layer running them.
 */
export function wrapped(
  wrap: (live: CatalogFiles["Service"]) => CatalogFiles["Service"]
): Layer.Layer<CatalogFiles, never, FileSystem.FileSystem> {
  return Layer.effect(
    CatalogFiles,
    CatalogFiles.use((live) => Effect.succeed(wrap(live)))
  ).pipe(Layer.provide(CatalogFiles.layer()));
}

/**
 * Node's catalog files, running `after` once, right after the first write to `path` that lands (`Written`) with a text
 * `matches` accepts: inside the sync, after that write and before the sync takes its record.
 *
 * @param path - The catalog.
 * @param after - What the test does then, given the text written.
 * @param matches - Which written text it waits for; any unless given.
 * @returns A `CatalogFiles` layer running it.
 */
export function afterCatalogWrite(
  path: string,
  after: (text: string) => void,
  matches: (text: string) => boolean = () => true
): Layer.Layer<CatalogFiles, never, FileSystem.FileSystem> {
  let done = false;

  return wrapped((live) => ({
    ...live,
    write: (write) =>
      live.write(write).pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            if (
              !done &&
              outcome._tag === "Written" &&
              catalogPath(write.config, write.locale) === path &&
              matches(write.text)
            ) {
              done = true;
              after(write.text);
            }
          })
        )
      ),
  }));
}

/**
 * A failure of the commands' I/O as the watch's `CatalogSync` reports it, for a test's own sync step.
 *
 * @param failure - The failure.
 * @returns The `SyncFailed` naming its reason.
 */
export function asSyncFailed(failure: ProjectIoFailed): SyncFailed {
  return new SyncFailed({ message: ioFailureReason(failure) });
}

/**
 * The watch's sync step as `extract`, an effect a test can count, hold, kill or stand a result in for. It runs on the
 * host's services, as `CatalogSync.layer()` does. A sync's reads, its writes and the record it takes are all inside
 * `syncCatalogs`, so anything `extract` does after it returns lands after the record: a save between a sync's read and
 * its writes, or between its writes and its record, is made through the storage (`wrapped`), never here.
 *
 * @param extract - The sync step.
 * @returns A `CatalogSync` layer running it.
 */
export function syncing(
  extract: (config: ProjectConfig) => Effect.Effect<CatalogSyncResult, ProjectIoFailed, SyncServices>
): Layer.Layer<CatalogSync, never, SyncServices> {
  return Layer.effect(
    CatalogSync,
    Effect.gen(function* () {
      const services = yield* Effect.context<SyncServices>();

      return {
        extract: Effect.fnUntraced(function* (config: ProjectConfig) {
          return yield* extract(config).pipe(Effect.provideContext(services), Effect.mapError(asSyncFailed));
        }),
      };
    })
  );
}

/** A watch a test started on the test clock (see `launchWatch`): `watching` is what its start returned. */
export type ClockedWatch<A = Watching> = {
  /** The tag of each result the watch reported, in order, unless the test writes them itself. */
  readonly reports: Array<SyncResult["_tag"]>;
  /** Each result the watch reported, in order, unless the test writes them itself. */
  readonly results: Array<SyncResult>;
  readonly stop: Deferred.Deferred<void>;
  /** The watch's own scope, inside the test's. */
  readonly scope: Scope.Closeable;
  readonly watching: A;
};

/**
 * Start `effect` from a sleep the test clock wakes, so the clock waits until everything it sets off (the classifying of
 * a backlog, a sync) has suspended before it moves on.
 *
 * @template A - What `effect` returns.
 * @template E - How `effect` fails.
 * @param effect - The effect to start.
 * @returns The fiber that finishes it.
 */
export const wake = /* @__PURE__ */ Effect.fnUntraced(function* <A, E>(effect: Effect.Effect<A, E>) {
  // oxlint-disable-next-line tests/no-fixed-delay -- a test-clock sleep, woken by the TestClock.adjust below: no real time passes.
  const running = yield* Effect.sleep("1 millis").pipe(Effect.andThen(effect), Effect.forkChild);
  yield* TestClock.adjust("1 millis");

  return running;
});

/**
 * Run `effect` from a test-clock wake (see `wake`).
 *
 * @template A - What `effect` returns.
 * @param effect - The effect to run.
 * @returns What it returns.
 */
export const woken = <A>(effect: Effect.Effect<A>): Effect.Effect<A> =>
  wake(effect).pipe(Effect.flatMap((fiber) => Fiber.join(fiber)));

/** How `launchWatch` starts a watch. */
export type ClockedWatchOptions = {
  /** The sync step; `CatalogSync.layer()` unless a test holds or changes it. */
  readonly layer?: Layer.Layer<CatalogSync, never, SyncServices>;
  /** The catalog files the sync reads and writes; Node's unless a test stands between a sync's reads and writes. */
  readonly files?: Layer.Layer<CatalogFiles, never, FileSystem.FileSystem>;
  /** Writes each result; records its tag unless a test writes it. */
  readonly report?: (result: SyncResult) => Effect.Effect<void>;
  /** Writes the ready line; nothing unless a test acts as it is written. */
  readonly ready?: Effect.Effect<void>;
  /** The watch's clock; the test clock unless a test moves the wall clock alone. */
  readonly clock?: Clock.Clock;
  /** Where change events come from; the poll unless a test delivers native events itself. */
  readonly mode?: WatchMode;
  /** Gate for catalog metadata reads that may complete after the first sync. */
  readonly beforeSample?: Effect.Effect<void>;
  /** Hold an already observed revision, as when realpath is still running after stat. */
  readonly afterSample?: Effect.Effect<void>;
  /**
   * The revision stamp each catalog sample reports in place of the real one while it returns a stamp, as on a file
   * system whose timestamps are too coarse to tell two saves apart; the real one when it returns `undefined`.
   */
  readonly stamp?: () => string | undefined;
  /**
   * Whether each catalog sample reports it was taken again, as the Node sampler does when the path changed between its
   * stat and its link lookup; never unless a test says so.
   */
  readonly retried?: () => boolean;
  /** The native file events; Node's unless a test delivers them itself. */
  readonly events?: Layer.Layer<FileEvents>;
  /** How the watch's caller scope runs its finalizers; sequential unless a test closes it in parallel. */
  readonly strategy?: "sequential" | "parallel";
  /** The stop signal; a new one unless a test gives it before the watch starts or as its trees open. */
  readonly stop?: Deferred.Deferred<void>;
  /** The file system the project is read through; the synchronous one unless a test holds or breaks a read. */
  readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>;
};

/** How `launchFollow` starts `followConfig`. */
export type FollowOptions = ClockedWatchOptions & {
  /** The config's path relative to the root; `elmera-intl.json` unless a test follows one elsewhere. */
  readonly config?: string;
  /** Whether the test hands the follow its first read of the config, as the CLI does, or the follow reads it itself. */
  readonly first?: "handed" | "own";
};

// The watch's caller, which starts it on its path, its mode, its stop and the test's output.
type Begin<A> = (
  path: string,
  mode: WatchMode,
  stop: Deferred.Deferred<void>,
  output: WatchOutput<never>
) => Effect.Effect<A, never, WatchServices | ProjectServices | Scope.Scope>;

// Starts the watch in a scope of its own inside the test's (see `launchWatch`).
const launch = /* @__PURE__ */ Effect.fnUntraced(function* <A>(
  project: Project,
  options: FollowOptions,
  begin: Begin<A>
) {
  const reports: Array<SyncResult["_tag"]> = [];
  const results: Array<SyncResult> = [];
  const scope = yield* Scope.fork(yield* Effect.scope, options.strategy ?? "sequential");
  const stop = options.stop ?? (yield* Deferred.make<void>());
  const platform = Layer.merge(options.fileSystem ?? SYNC_FILE_SYSTEM, NodePath.layer);
  const services = yield* Layer.buildWithScope(
    Layer.merge(
      Layer.provideMerge(options.layer ?? CatalogSync.layer(), projectServices(options.files, platform)),
      options.events ?? FileEvents.layer()
    ),
    scope
  );
  const output: WatchOutput<never> = {
    report:
      options.report ??
      ((result) =>
        Effect.sync(() => {
          reports.push(result._tag);
          results.push(result);
        })),
    ready: options.ready ?? Effect.void,
  };
  const starting = begin(
    project.path(options.config ?? "elmera-intl.json"),
    options.mode ?? POLLING,
    stop,
    output
  ).pipe(
    Scope.provide(scope),
    Effect.provideContext(services),
    // The poll's turn between two trees' walks, on Effect's scheduler, which the test clock waits for before it moves
    // on, where a real `setImmediate` would be left to race the clock.
    Effect.provideService(BetweenWalks, Effect.yieldNow),
    Effect.provideService(SampleCatalog, (path) =>
      Effect.andThen(
        options.beforeSample ?? Effect.void,
        Effect.sync(() => {
          try {
            const sampled = catalogSample(
              statSync(path, { bigint: true }),
              realpathSync.native(path) !== path
            );
            const stamp = options.stamp?.();
            const stamped = stamp === undefined ? sampled : { ...sampled, stamp };

            return options.retried?.() === true ? { ...stamped, retried: true as const } : stamped;
          } catch {
            return undefined;
          }
        }).pipe(Effect.tap(options.afterSample ?? Effect.void))
      )
    )
  );
  const clocked =
    options.clock === undefined ? starting : starting.pipe(Effect.provideService(Clock.Clock, options.clock));
  const watching = yield* wake(clocked);

  return { reports, results, stop, scope, watching };
});

/**
 * Start `watchCatalogs` on the config as read now, in a scope of its own inside the test's, with its sync step built in
 * that scope so it lives as long as the watch. It starts from a test-clock wake, so its poll and its debounce time from
 * 1 ms. Its reads are Node's synchronous ones (`SYNC_FILE_SYSTEM`), so each sync completes within the clock's move.
 *
 * @param project - The watched project.
 * @param options - What the test changes about the watch.
 * @returns Once the start has run up to its first suspension (a held first sync), the run, with the fiber that
 *   finishes the start.
 */
export const launchWatch = (project: Project, options: ClockedWatchOptions = {}) =>
  launch(project, options, (_path, mode, stop, output) =>
    watchCatalogs(projectConfig(project), mode, stop, output)
  );

/**
 * Start `followConfig` on the config's path, as `launchWatch` starts `watchCatalogs`: handed the test's read of the
 * config, as the CLI hands it, unless the follow reads it itself.
 *
 * @param project - The watched project.
 * @param options - What the test changes about the follow.
 * @returns Once the start has run up to its first suspension, the run, with the fiber that finishes the start.
 */
export const launchFollow = (project: Project, options: FollowOptions = {}) =>
  launch(project, options, (path, mode, stop, output) =>
    options.first === "own"
      ? followConfig(path, undefined, mode, stop, output)
      : readConfigSnapshot(path).pipe(
          Effect.flatMap((first) => followConfig(path, first, mode, stop, output))
        )
  );

/**
 * Start the watch (see `launchWatch`) and wait for its start.
 *
 * @param project - The watched project.
 * @param options - What the test changes about the watch.
 * @returns The started watch.
 */
export const startWatch = /* @__PURE__ */ Effect.fnUntraced(function* (
  project: Project,
  options: ClockedWatchOptions = {}
) {
  const { watching, ...run } = yield* launchWatch(project, options);

  return { ...run, watching: yield* Fiber.join(watching) } satisfies ClockedWatch;
});

/**
 * Start the follow (see `launchFollow`) and wait for its start.
 *
 * @param project - The watched project.
 * @param options - What the test changes about the follow.
 * @returns The started follow.
 */
export const startFollow = /* @__PURE__ */ Effect.fnUntraced(function* (
  project: Project,
  options: FollowOptions = {}
) {
  const { watching, ...run } = yield* launchFollow(project, options);

  return { ...run, watching: yield* Fiber.join(watching) } satisfies ClockedWatch<Following>;
});

/** File events a test delivers itself: the listener of each tree the watch has open. */
export type DeliveredEvents = {
  /** The `FileEvents` the watch listens through. */
  readonly layer: Layer.Layer<FileEvents>;
  /** The trees the watch is listening to now, in the order it opened them. */
  readonly open: () => ReadonlyArray<string>;
  /** How many trees the watch has begun to open (and not yet opened, when `opening` or `acquiring` holds them). */
  readonly opening: () => number;
  /** How many times the watch has called `FileEvents.watch`. */
  readonly calls: () => number;
  /** How many trees the watch has closed. */
  readonly closes: () => number;
  /**
   * The listener of an open tree, to deliver an event or an error to.
   *
   * @param dir - The tree.
   * @returns Its listener.
   * @throws When the watch is not listening to `dir`.
   */
  readonly listener: (dir: string) => TreeListener;
};

/** How a `deliveredEvents` fake opens and closes. */
export type DeliveredEventsOptions = {
  /**
   * What a tree waits for before it opens, as a host's watcher that opens asynchronously; the wait can be interrupted.
   * Undefined for a tree that opens at once.
   */
  readonly opening?: (dir: string) => Promise<void> | undefined;
  /** What each tree's watcher waits for while it is acquired, so the wait cannot be interrupted. */
  readonly acquiring?: Promise<void>;
  /** Called as each tree opens, synchronously, once its listener is recorded. */
  readonly opened?: (dir: string) => void;
  /** A tree whose watch fails as it starts, dying with this error, as a recursive watch of an unreadable one does. */
  readonly refuses?: { readonly dir: string; readonly error: Error };
  /** Each tree's close dies with this, as a watcher that fails to close. */
  readonly closeFails?: Error;
  /**
   * When a close that fails dies: on a later turn, as a host watcher that closes asynchronously, unless `"at once"`,
   * inside the step that closes it, as `fs.watch`'s synchronous `close()`.
   */
  readonly closeFailsWhen?: "later" | "at once";
  /** What each tree's close waits for before it closes, as a host watcher that closes asynchronously; called as it begins. */
  readonly releasing?: (dir: string) => Promise<void>;
};

/**
 * A `FileEvents` fake: it records each listener while its scope is open, and a test delivers events through it.
 *
 * @param options - How its trees open and close.
 * @returns The fake.
 */
export function deliveredEvents(options: DeliveredEventsOptions = {}): DeliveredEvents {
  const listeners = new Map<string, TreeListener>();
  let calls = 0;
  let closes = 0;

  return {
    layer: Layer.succeed(FileEvents, {
      watch: Effect.fn("DeliveredEvents.watch")(function* (dir: string, listener: TreeListener) {
        calls += 1;
        const opening = options.opening?.(dir);
        // Handled at once: a refusal the watch awaits a turn later (or never, a stop landing first) is not unhandled.
        opening?.catch(() => undefined);

        if (opening !== undefined) {
          yield* Effect.promise(() => opening);
        }

        if (options.refuses?.dir === dir) {
          return yield* Effect.die(options.refuses.error);
        }

        const { acquiring } = options;
        yield* Effect.acquireRelease(
          (acquiring === undefined ? Effect.void : Effect.promise(() => acquiring)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                listeners.set(dir, listener);
                options.opened?.(dir);
              })
            )
          ),
          () => {
            const close = Effect.suspend(() => {
              listeners.delete(dir);
              closes += 1;

              return options.closeFails === undefined ? Effect.void : Effect.die(options.closeFails);
            });

            return options.closeFailsWhen === "at once"
              ? close
              : Effect.promise(() => options.releasing?.(dir) ?? Promise.resolve()).pipe(
                  Effect.andThen(close)
                );
          }
        );
      }),
    }),
    open: () => [...listeners.keys()],
    opening: () => calls - listeners.size,
    calls: () => calls,
    closes: () => closes,
    listener: (dir) => {
      const listener = listeners.get(dir);

      if (listener === undefined) {
        throw new Error(`the watch is not listening to ${dir}`);
      }

      return listener;
    },
  };
}

/**
 * The file watchers open in this process: one per native watch on macOS, one per watched directory on Linux.
 *
 * @returns Their count.
 */
export function watches(): number {
  return process.getActiveResourcesInfo().filter((name) => name === "FSEventWrap").length;
}

/**
 * A project with a third include root that cannot be read: `messages` and `src` are watched first, in order, then the
 * watch of `zz-locked` fails (on Linux, where a recursive watch of an unreadable directory fails as it starts).
 *
 * @param project - The project.
 */
export function lockedRoot(project: Project): void {
  project.write(
    "elmera-intl.json",
    JSON.stringify({ ...CONFIG, include: [...CONFIG.include, "zz-locked/**/*.tsx"] })
  );
  mkdirSync(project.path("messages"));
  project.lock("zz-locked");
}
