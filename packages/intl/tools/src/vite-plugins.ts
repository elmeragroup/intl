// The Vite plugins' assembly, over the services their sessions run on: `intl()` (vite.ts) supplies the real ones.
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type { Stats } from "node:fs";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Environment, Plugin, ResolvedConfig, ViteDevServer } from "vite";

import { CATALOG_UPDATE_EVENT } from "@elmeragroup/intl/internal/catalog";

import { compileCatalogImport } from "./catalog-import";
import { inProcessRun } from "./command-run";
import type { HostSessions } from "./host-sessions";
import { hostSessions } from "./host-sessions";
import { describeProblem } from "./problem";
import { catalogLocales, catalogPath } from "./project-catalogs";
import { CONFIG_FILE, loadConfig } from "./project-config";
import type { ProjectServices } from "./project-services";
import type { ProjectWatchEnd, ProjectWatcher } from "./project-watcher";
import { watchProject } from "./project-watcher";
import { identityPathSync, realPathSync } from "./real-path";
import { Reporter } from "./reporter";
import type { SyncResult, WatchMode, WatchServices } from "./watch";
import { MAX_POLL_MS, MIN_POLL_MS, pollEvery } from "./watch";
import { nearestExisting } from "./watch-trees";

// chokidar's default interval, which Vite's `server.watch` passes on when polling sets none.
const DEFAULT_POLL_MS = 100;

/** Options for `intl()`. */
export type IntlPluginOptions = {
  /** Path of `elmera-intl.json`, relative to the Vite root; defaults to the root's. */
  readonly config?: string;
};

const NAME = "elmera-intl";

// What each session runs on: the watch's services, and the project's services the build's check runs on.
type PluginServices = WatchServices | ProjectServices;

/**
 * The `intl()` plugins, each session built from `services`: the catalog plugin, the dev server's watch and the
 * build's check.
 *
 * @param options - Where the project config lives.
 * @param services - The services each session runs on, built for it alone.
 * @returns The catalog, dev and build plugins.
 */
export function intlPlugins(
  options: IntlPluginOptions,
  services: Layer.Layer<PluginServices>
): Array<Plugin> {
  const configPath = (root: string) => resolve(root, options.config ?? CONFIG_FILE);
  // Each session builds its own services, so one session's end or failure never touches another's. Each dev server's
  // watch, which owns its services (see `watchProject`), keyed by its resolved config (a restart's replacement has its
  // own) and stored as soon as its start begins, so a server that closes while it is still starting stops it there.
  const servers = new WeakMap<ResolvedConfig, ProjectWatcher>();
  // Each build's runtime, keyed by the environment that builds: a builder with `sharedConfigBuild` shares one
  // top-level config between its environments.
  const buildSessions = hostSessions<Environment, PluginServices>(services);

  return [
    intlCatalogs(options),
    {
      name: `${NAME}:watch`,
      apply: "serve",
      async configureServer(server) {
        const { logger, root } = server.config;
        const config = configPath(root);

        // The watch polls when Vite's watcher was told to: by CHOKIDAR_USEPOLLING when it is set (chokidar's parse of
        // it is in the watcher's options), else by `server.watch.usePolling`. Not by the watcher's own choice alone:
        // chokidar also polls where fsevents is missing or past 128 watchers, which the watch's `fs.watch` needs
        // neither of. It polls at the watcher's interval, CHOKIDAR_INTERVAL's over `server.watch.interval`. The
        // watcher of `server.watch: null` carries no `usePolling`.
        const { watch: serverWatch } = server.config.server;
        const { options: watcher } = server.watcher;
        const polls =
          process.env.CHOKIDAR_USEPOLLING === undefined
            ? serverWatch?.usePolling === true
            : watcher.usePolling === true;
        const polled = polls ? pollEvery(watcher.interval ?? DEFAULT_POLL_MS) : undefined;

        if (polled?._tag === "PollIntervalOutOfRange") {
          // chokidar applies CHOKIDAR_INTERVAL when it is nonempty, over `server.watch.interval`.
          const envInterval = process.env.CHOKIDAR_INTERVAL;
          const source =
            envInterval !== undefined && envInterval !== "" ? "CHOKIDAR_INTERVAL" : "server.watch.interval";
          logger.error(
            `${NAME}: ${source} ${polled.intervalMs} is outside ${MIN_POLL_MS} to ${MAX_POLL_MS} ms; polling every ${DEFAULT_POLL_MS} ms`
          );
        }

        const mode: WatchMode =
          polled === undefined
            ? { _tag: "native" }
            : polled._tag === "PollIntervalOutOfRange"
              ? { _tag: "poll", intervalMs: DEFAULT_POLL_MS }
              : polled;
        // Every compiled catalog compiles again (its compile reads the config), and open tabs are told: at a change of
        // the config, once the restarted watch has a first sync's result (`Restarted`), and once per `Written` result
        // (every sync of the watch that reports what it wrote), besides what Vite's watcher sends for the files it
        // watches. So a new locale's PO that a superseded first sync's retry writes is announced where Vite's watcher
        // does not cover it (outside the root, ignored). A sync that writes some POs and then fails reports `Failed`:
        // no `Written` notice, only `Restarted`'s own when it was a restart's first sync. A notice too many costs a tab a refetch; one too few leaves it stale.
        const reload = () => {
          invalidateCatalogs(server);
          server.environments.client.hot.send({
            type: "custom",
            event: CATALOG_UPDATE_EVENT,
            data: { file: config },
          });
        };
        const report = (result: SyncResult) => {
          if (result._tag === "ConfigChanged") {
            // The reload whatever the log line does: after an edit to an invalid config, no `Restarted` follows.
            try {
              logger.info(`${NAME}: ${relative(root, config)} changed, restarting the catalog watch`, {
                timestamp: true,
              });
            } finally {
              reload();
            }
          } else if (result._tag === "Restarted") {
            reload();
          } else if (result._tag === "Written") {
            // The reload whatever the log line does, as above.
            try {
              logger.info(`${NAME}: wrote ${result.files.map((file) => relative(root, file)).join(", ")}`);
            } finally {
              reload();
            }
          } else if (result._tag === "Failed") {
            result.problems.forEach((problem) => {
              logger.error(describeProblem(problem));
            });
          }
        };
        // A failure that ends the watch once it has started. While the server closes, its logger reports it. Otherwise
        // nothing is left to: it ends the host, as a report that threw always did, from the event loop (`watchProject`
        // ignores what `onEnd` throws).
        const onEnd = ({ cause, closing }: ProjectWatchEnd) => {
          if (closing) {
            logger.error(
              `${NAME}: the catalog watch ended: ${cause instanceof Error ? cause.message : String(cause)}`
            );
          } else {
            queueMicrotask(() => {
              throw new Error(`${NAME}: the catalog watch ended`, { cause });
            });
          }
        };
        const watch = watchProject(services, config, report, onEnd, mode);
        // Stored before anything can fail: a server that closes while it is still starting stops the start there.
        servers.set(server.config, watch);
        // A failed start fails createServer; the watch has released its services and closed its watchers by then.
        await watch.started;
      },
      // Once per environment as the dev server closes, in parallel: every call waits for the watch's one close, which
      // stops it, a start still pending included, and releases its services.
      async closeBundle() {
        await servers.get(this.environment.getTopLevelConfig())?.close();
      },
    },
    {
      name: `${NAME}:check`,
      apply: "build",
      // An input's ancestor watch can cover the output directories, and a rebuild on any environment's output loops
      // (its own, or another's in ping-pong). Set here: the watcher reads its options before any build hook runs.
      // Rolldown matches every watched file against them, a source the check read included (a bundle the config's
      // `include` matches). Each directory a build writes whole, and in each copy destination only the files Vite
      // copies there from `publicDir` as it is now (`copiedFiles`), at each spelling the watcher may report: a catalog
      // beside them still rebuilds. Rolldown reads the exclusion once, as it creates the watcher (rolldown 1.2.19,
      // crates/rolldown_watcher/src/watch_task.rs:63, and the filter of each path it registers, :240-252), so it never
      // follows a change to `publicDir`; the check's and the load hook's registration does, run by run (`isCopied`).
      // So the exclusion holds no input the check reads now, the config, the formats module and each catalog, even
      // where Vite copies a file of `publicDir` over one: excluded, it would never rebuild for the rest of the watch once
      // that file is gone. While Vite still copies over such a catalog, a watch of it sees each copy and rebuilds in a
      // loop, as when nothing was excluded, until the file in `publicDir` is gone. A file added to `publicDir` after
      // this is not excluded either: an ancestor watch over its destination sees its copy on every run.
      configResolved(config) {
        const { directories, copies, publicDir } = outputDirectories(config);
        const { catalogs, others } = catalogInputs(configPath(config.root));
        const inputs = new Set([...catalogs, ...others].flatMap((path) => watchedPaths(path)));
        // `publicDir` read only where Vite copies it into a destination it does not empty.
        const copied = new Set(
          copies.flatMap((destination) =>
            copiedFiles(publicDir, destination)
              .map((file) => watchedPaths(file))
              .filter((paths) => !paths.some((path) => inputs.has(path)))
              .flat()
          )
        );
        const outputs = [
          ...directories.map(
            (output) => new RegExp(`^${RegExp.escape(output)}(?:${RegExp.escape(sep)}|$)`, "u")
          ),
          ...(copied.size === 0
            ? []
            : [new RegExp(`^(?:${[...copied].map((file) => RegExp.escape(file)).join("|")})$`, "u")]),
        ];
        Object.values(config.environments).forEach(({ build }) => {
          if (build.watch) {
            build.watch.exclude = [build.watch.exclude ?? [], outputs].flat();
          }
        });
      },
      // Every build start checks: each environment, each build of a reused config, each watch rebuild. Uncached, so
      // no build can pass on a stale result; the check costs a fraction of the build.
      async buildStart() {
        const config = configPath(this.environment.config.root);
        // `vite build --watch` rebuilds when only the config or catalogs change, so a catalog repair unstalls it. A
        // missing input cannot be watched, so its nearest existing ancestor is (recursively), which sees it created.
        // Each catalog as the catalog plugin's load hook watches a PO (`catalogWatch`); the config and the formats
        // module at each of their paths alone (`unbuiltPaths`), never the directory holding one that is a link, which
        // the native watcher on macOS would watch recursively (`linkDirectory`) for no catalog. All registered before
        // the check can fail.
        const outputs = outputDirectories(this.environment.getTopLevelConfig());
        const { catalogs, others } = catalogInputs(config);
        [
          ...catalogs.flatMap((path) => catalogWatch(nearestExisting(path), this.environment, outputs)),
          ...others.flatMap((path) => unbuiltPaths(nearestExisting(path), outputs)),
        ].forEach((path) => {
          this.addWatchFile(path);
        });
        const result = await check(buildSessions, this.environment, config);
        // And each source the check read, so a repair of one rebuilds: a failed check stops the build before it loads
        // a module, and a source the build never imports is never in its graph. Each file itself, never a directory: a
        // directory watch is recursive, past the extractor's own pruning (`node_modules`, `.git`), and a file-only
        // `build.watch.include` drops it. Never one under an output directory (a bundle the config's `include`
        // matches), which every build rewrites: watched, it rebuilds itself (`unbuiltPaths`). A source created after
        // this check is not watched (#64).
        result.sources
          .flatMap((source) => unbuiltPaths(source, outputs))
          .forEach((path) => {
            this.addWatchFile(path);
          });

        if (!result.ok) {
          this.error(result.output);
        }
      },
      // Each build's end, per environment: the environment's runtime goes once its running checks have ended. A watch
      // build keeps it for every rebuild, as Rolldown's closeBundle contract asks of watch-mode resources, and its
      // watcher's close releases it.
      async closeBundle() {
        if (!this.meta.watchMode) {
          await buildSessions.release(this.environment);
        }
      },
      async closeWatcher() {
        await buildSessions.release(this.environment);
      },
    },
  ];
}

// Invalidates every compiled catalog in every environment.
function invalidateCatalogs(server: ViteDevServer): void {
  for (const environment of Object.values(server.environments)) {
    for (const [file, modules] of environment.moduleGraph.fileToModulesMap) {
      if (isCatalog(file)) {
        modules.forEach((module) => {
          environment.moduleGraph.invalidateModule(module);
        });
      }
    }
  }
}

// The CLI's own check, so the build fails with exactly what `elmera-intl check` prints, and the source files it read.
// Its output collected per call, so environments checking in parallel each fail with their own.
async function check(
  sessions: HostSessions<Environment, PluginServices>,
  session: Environment,
  config: string
): Promise<
  { readonly sources: ReadonlyArray<string> } & (
    | { readonly ok: true }
    | { readonly ok: false; readonly output: string }
  )
> {
  let output = "";
  const collect = (text: string) => {
    output += text;
  };
  const { outcome, sources } = await sessions.run(
    session,
    inProcessRun("check", { configPath: config, crash: "reject" }).pipe(
      Effect.provide(Reporter.layer({ stdout: collect, stderr: collect }))
    )
  );

  return outcome === "ok"
    ? { ok: true, sources }
    : { ok: false, output: `${NAME} check failed:\n${output}`, sources };
}

// An environment's resolved build options, as far as its output directories go: Vite 8 resolves `rolldownOptions` (its
// `rollupOptions` a deprecated accessor of the same object), Vite 6 and 7 only `rollupOptions`. Vite 6 and 7 are outside
// the peer range (`^8.2.0`); their shape is kept for widening it back (#96). Only Rolldown takes a `cwd`.
type OutputBuild = {
  readonly outDir: string;
  readonly write?: boolean;
  readonly emptyOutDir?: boolean | null;
  readonly copyPublicDir?: boolean;
  readonly rolldownOptions?: OutputBundler & { readonly cwd?: string | undefined };
  readonly rollupOptions?: OutputBundler;
};
type OutputBundler = { readonly output?: OutputEntry | ReadonlyArray<OutputEntry> | undefined };
type OutputEntry = { readonly dir?: string | undefined };
// The resolved config, as far as its outputs go, its `publicDir` optional as the Vite 6 exclusion test resolves it.
type OutputConfig = Pick<ResolvedConfig, "environments" | "root"> & { readonly publicDir?: string };

// Where every environment's build writes, each directory as configured and canonical (`watchedPaths`): the directories
// it writes whole, every file in them output, and the destinations Vite only copies `publicDir` into, where only the
// copies are (`isCopied`), and every other file, a catalog, say, is the project's own.
type Outputs = {
  readonly directories: ReadonlyArray<string>;
  readonly copies: ReadonlyArray<string>;
  // The resolved `publicDir`, empty when there is none.
  readonly publicDir: string;
};

// Every environment's outputs (`Outputs`). Written whole: `build.outDir` against the root (Vite resolves it, and passes
// it as the `dir` of an entry without one), and each bundler output entry's own `dir` where the bundler writes it,
// against its working directory (Rolldown's `cwd`, else the process's), not the root, which Vite's own watch assumes.
// And against the root, the directories Vite prepares, each entry's `dir` or, for an entry whose `dir` is unset or
// empty, `build.outDir` (vite 8.3.4, `getResolvedOutDirs`, dist/node/chunks/node.js:16821-16825): in each run that
// writes, Vite empties every one unless `emptyOutDir` is false (unset, unless one lies outside the root or is the root,
// `resolveEmptyOutDir`, :16826-16833), and then it is written whole; else it only copies `publicDir` into each, when
// `copyPublicDir` is not false, and then each is a copy destination (`prepareOutDir`, :34268-34283). Vite's own watch
// excludes them only when it empties them (`resolveChokidarOptions`, :16834-16850). So a catalog in a directory an
// entry names against the root (`rolldownOptions.cwd: "bundler"`, `output.dir: "messages"`) is no output, unless Vite
// empties it or copies a file of `publicDir` over it. Vite refuses `output.file`, so no output is a file. As configured
// too: an output that is a link (`outDir: "messages/output"`, `messages/output -> ../dist`) is written through it, so a
// directory that holds the link holds the output (`linkDirectory`), which the canonical path alone does not show. A
// config resolved without a `publicDir` (`OutputConfig`) has none.
function outputDirectories({ environments, publicDir = "", root }: OutputConfig): Outputs {
  const each = Object.values(environments).map(({ build }) => {
    const options: OutputBuild = build;
    // `rollupOptions` read only when there is no `rolldownOptions` (Vite 8 deprecates its accessor).
    const { output = [] } = options.rolldownOptions ?? options.rollupOptions ?? {};
    const cwd = options.rolldownOptions?.cwd ?? process.cwd();
    const outDir = resolve(root, options.outDir);
    const entries = [output].flat();
    // Vite's own fallback: an unset or empty `dir` is `build.outDir`.
    const prepared =
      entries.length === 0
        ? [outDir]
        : entries.map(({ dir }) => (dir === undefined || dir === "" ? outDir : resolve(root, dir)));
    const writes = options.write !== false;
    const empties =
      writes && (options.emptyOutDir ?? prepared.every((dir) => dir !== root && isWithin(root, dir)));
    const copies = writes && !empties && options.copyPublicDir !== false && publicDir !== "";

    return {
      directories: [
        outDir,
        ...entries.flatMap(({ dir }) => (dir === undefined ? [] : [resolve(cwd, dir)])),
        ...(empties ? prepared : []),
      ],
      copies: copies ? prepared : [],
    };
  });

  return {
    directories: each.flatMap(({ directories }) => directories).flatMap((dir) => watchedPaths(dir)),
    copies: each.flatMap(({ copies }) => copies).flatMap((dir) => watchedPaths(dir)),
    publicDir,
  };
}

// Whether `path` is a file Vite copies into a copy destination (`outputDirectories`) on each run that writes: below
// one, at a path where `publicDir` holds a file now (vite 8.3.4, `copyDir`, dist/node/chunks/node.js:2424-2433, which
// copies all but directories, run only while `publicDir` exists, `prepareOutDir`, :34268-34283).
function isCopied(path: string, { copies, publicDir }: Outputs): boolean {
  return (
    publicDir !== "" &&
    copies.some((destination) => {
      const below = relative(destination, path);

      return below !== "" && isWithin(destination, path) && isPublicFile(join(publicDir, below));
    })
  );
}

// Whether `path`, in `publicDir`, is a file Vite copies: anything but a directory, through links; not when it cannot
// be read.
function isPublicFile(path: string): boolean {
  return statOf(path)?.isDirectory() === false;
}

// Each file Vite copies from `publicDir` into `destination` now, at its path there, as Vite walks it (vite 8.3.4,
// `copyDir`, dist/node/chunks/node.js:2424-2433): every entry by `stat`, through links, so a linked directory
// (`public/assets -> ../shared-assets`) is a directory walked, never a file copied, and the destination itself, where it
// lies in `publicDir`, skipped. None where `publicDir` does not exist or cannot be read, a directory that cannot be read
// or an entry that cannot be stated skipped, and a directory that links back to one being walked walked no further (a
// loop Vite never leaves).
function copiedFiles(publicDir: string, destination: string): ReadonlyArray<string> {
  const walk = (source: string, target: string, within: ReadonlySet<string>): ReadonlyArray<string> => {
    let names: ReadonlyArray<string>;
    let real: string;
    try {
      real = identityPathSync(source);
      names = readdirSync(source);
    } catch {
      return [];
    }

    if (within.has(real)) {
      return [];
    }

    return names.flatMap((name) => {
      const from = join(source, name);
      const stats = from === destination ? undefined : statOf(from);

      return stats === undefined
        ? []
        : stats.isDirectory()
          ? walk(from, join(target, name), new Set([...within, real]))
          : [join(target, name)];
    });
  };

  return publicDir === "" ? [] : walk(publicDir, destination, new Set());
}

// The file at `path`, through links; none when it does not exist or cannot be read.
function statOf(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

// Whether `path` is `directory` or lies under it.
function isWithin(directory: string, path: string): boolean {
  const below = relative(directory, path);

  return below === "" || (below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below));
}

// Each locale's PO, and the others: the config and the formats module; just the config when it is missing or invalid,
// so fixing it rebuilds.
function catalogInputs(config: string) {
  const loaded = loadConfig(config);

  if (loaded._tag === "ConfigInvalid") {
    return { catalogs: [], others: [config] };
  }

  const { formats, locales } = loaded.config;

  return {
    catalogs: locales.map((locale) => catalogPath(loaded.config, locale)),
    others: formats === undefined ? [config] : [config, formats],
  };
}

/**
 * Compile `*.po` imports to their catalogs, alone: what `intl()` adds, for a Vitest config, where neither the dev
 * watcher nor the build check belongs. `import catalog from "./intl/nb.po"` is the `nb` catalog, `"./intl/nb.po?source"`
 * the English one (any locale's PO holds the same msgids) while `en` is not configured; with `en` configured, `?source`
 * fails naming `en`'s PO, which the app imports instead. Only the configured locales' catalogs compile, with the
 * config's `formats`; a PO that does not compile fails the import with every problem. In dev, a PO save invalidates
 * its modules in every environment and sends open tabs `CATALOG_UPDATE_EVENT` (see `createCatalogReload` in
 * `@elmeragroup/intl/start`). Under Vitest, catalogs stay out of its file-system module cache.
 *
 * @param options - Where the project config lives.
 * @returns The plugin.
 */
export function intlCatalogs(options: IntlPluginOptions = {}): Plugin {
  // Each build environment's catalog imports through a link: each request (its specifier, query included, its importer,
  // whether it is an entry and its kind) with Vite's id for it that `resolveId` proved is the path the import names,
  // and each path so named with every file it was proven to be that still exists.
  const proven = new WeakMap<
    Environment,
    { readonly requests: Map<string, string>; readonly targets: Map<string, Set<string>> }
  >();

  // A PO save's notice to open tabs is never held, whatever the dev watch is doing.
  return {
    name: `${NAME}:catalogs`,
    enforce: "pre",
    // In `vite build --watch` only, whether the environment's watch polls, as Rolldown builds its watcher
    // (`watchesLinksAtTarget`): from the options its `options` hooks return, a plugin's that turns polling on after
    // Vite resolved the build's config included. Post-ordered, so after every hook that is not; a post-ordered hook of
    // a plugin listed after this one still runs after it, unseen. `intl()` holds this plugin, so its check reads it too.
    options: {
      order: "post",
      handler(input) {
        if (this.environment.mode === "build" && this.meta.watchMode) {
          buildWatchPolls.set(
            this.environment,
            input.watch !== false && input.watch?.watcher?.usePolling === true
          );
        }
      },
    },
    // In `vite build --watch` only, a catalog imported through a link keeps the path the import names as its module's
    // id, where Vite's resolver gives the link's target unless `resolve.preserveSymlinks` is set (vite 8.3.4,
    // `getRealPath`, dist/node/chunks/node.js:29591, and the `preserveSymlinks` it passes its native resolver, :29194).
    // An editor's save by rename over the link replaces the link and leaves its target as it was, so a module at the
    // target never sees it, and a run after it still loads the target, no longer the configured catalog (#188). At the
    // link, the rename changes the module's own file, and the load hook watches it there. The path as named only once
    // it is proven Vite's file: a relative specifier against its importer's directory, or an absolute one as it arrives
    // (an alias, which Vite substitutes before this hook sees it), that is the same file as Vite's result now, or
    // Vite's result is the very id it was proven to be before for the same request: asked again in the run after a
    // rename over the link, Vite's resolution still returns the link's old target, no longer the same file, for every
    // spelling of the path (observed at vite 8.3.4, rolldown 1.2.19: its resolver's cache is cleared on a created or
    // deleted file, not a changed one, crates/rolldown_plugin_vite_resolve/src/vite_resolve_plugin.rs:640-651). Another
    // request (a new query, a new importer, the same specifier imported by `import()` where it was imported statically)
    // was never proven to be the link, and a resolver may send it to that old target, by then another catalog (`sv`'s):
    // kept. Only where the old target is no configured catalog, so that Vite's result could only fail the import, and
    // the path as named is one (`isStaleTarget`), is it the path as named, as Vite's own resolver answers every request
    // for it after the rename. So a request never proven that reaches an old target since made another locale's
    // catalog, by a resolver or by Vite's stale answer alike, compiles as that locale. Any other result is Vite's own
    // choice, kept: another plugin's virtual module (`\0`), a file that is no PO (a link to a `.pot` imported `?raw`),
    // another catalog a resolver picks for the same specifier. And no path a build rewrites (`isBuilt`): once a run
    // copies `publicDir` over a link in an output directory, the path is no longer the configured catalog. Any other
    // specifier (a bare one, a `tsconfig` path, a root-relative one Vite resolves against the root) keeps Vite's
    // result, as does every import in dev, under Vitest (whose PO saves `hotUpdate` handles by the resolved path) and
    // in a one-shot build.
    async resolveId(source, importer, resolveOptions) {
      const [specified = ""] = source.split("?", 1);

      if (!isCatalog(specified) || this.environment.mode !== "build" || !this.meta.watchMode) {
        return null;
      }

      const resolved = await this.resolve(source, importer, { ...resolveOptions, skipSelf: true });

      // An import Vite leaves out (none found, or external) is no catalog file to keep a path of.
      if (resolved?.external !== false) {
        return resolved;
      }

      const [file = ""] = resolved.id.split("?", 1);
      const named = isAbsolute(specified)
        ? specified
        : /^\.\.?[/\\]/u.test(specified) && importer !== undefined
          ? resolve(dirname(importer.split("?", 1)[0] ?? ""), specified)
          : undefined;

      if (
        named === undefined ||
        named === file ||
        resolved.id.startsWith("\0") ||
        !isCatalog(file) ||
        isBuilt(named, outputDirectories(this.environment.getTopLevelConfig()))
      ) {
        return resolved;
      }

      const known = proven.get(this.environment) ?? {
        requests: new Map<string, string>(),
        targets: new Map<string, Set<string>>(),
      };
      proven.set(this.environment, known);

      const request = JSON.stringify([source, importer, resolveOptions.isEntry, resolveOptions.kind]);

      if (known.requests.get(request) !== resolved.id) {
        if (isSameFile(named, file)) {
          known.requests.set(request, resolved.id);
          // A former target since deleted is no stale answer any more: the load hook watched it at its real path when
          // it was proven (`catalogWatch`), Rolldown never unwatches a path (rolldown 1.2.19,
          // crates/rolldown_fs_watcher/src/watcher.rs, which only adds), and on a deleted file it clears its resolver's
          // cache before the next run (vite_resolve_plugin.rs:640-651). In the run under way when it goes, Vite may
          // still answer it, and that import fails; the deletion's run resolves the path afresh. So the history holds
          // only files that exist, and keeps one it cannot tell is gone (`isGone`): a former target behind a directory
          // that cannot be read for now is still Vite's stale answer once it can.
          const targets = known.targets.get(named) ?? new Set<string>();
          known.targets.set(named, targets);
          targets.forEach((target) => {
            if (isGone(target)) {
              targets.delete(target);
            }
          });
          targets.add(file);
        } else if (
          // Accepted limit: a resolver that sends a never-proven request to a former target on purpose, with a loader
          // that serves it as something else (text, say), gets the compiled catalog at the path as named. Its answer is
          // Vite's stale answer to the letter, the same id and metadata, and only the next fresh resolution tells them
          // apart: that needs Rolldown's resolver cache cleared on a changed file, where it is cleared only on a
          // created or deleted one (rolldown 1.2.19,
          // crates/rolldown_plugin_vite_resolve/src/vite_resolve_plugin.rs:640-651), which no plugin can do.
          known.targets.get(named)?.has(file) !== true ||
          !isStaleTarget(resolve(this.environment.config.root, options.config ?? CONFIG_FILE), named, file)
        ) {
          return resolved;
        }
      }

      return existsSync(named) ? { ...resolved, id: `${named}${resolved.id.slice(file.length)}` } : resolved;
    },
    load(id) {
      const [file = "", query = ""] = id.split("?", 2);

      if (!isCatalog(file)) {
        return null;
      }

      // A Promise for each catalog (every other id stays a synchronous null); the compile (catalog-import.ts) is
      // synchronous, as the loader's: `intlCatalogs` also runs alone (a Vitest config), with no session runtime, so it
      // reads the config and the formats module with Node's sync fs and the process's formats memo. Promise.try turns
      // this.error's throw, and an unreadable PO's, into the hook's rejection.
      return Promise.try(() => {
        // In `vite build --watch` only, the PO itself, first, so a compile that throws (an unreadable PO) still
        // rebuilds on its repair: at vite 8.3.4 the build watch never rebuilt on a PO-only save without it (#166), and
        // a `?source` id names no file. As the check plugin's buildStart watches each catalog input (`catalogWatch`): a
        // PO imported through a link has the link as its id here (`resolveId`), so its target sees a save through the
        // link (#166) and the link's own path a save by rename over it (#188). Not in dev or under Vitest
        // (`meta.watchMode` is set in dev too), whose PO saves `hotUpdate` handles: a PO linked from outside the root
        // under `resolve.preserveSymlinks` would announce each save twice, once per watched path. The check plugin's
        // buildStart keeps a source a build rewrites out of its watch by the same rule (`unbuiltPaths`).
        if (this.environment.mode === "build" && this.meta.watchMode) {
          for (const path of catalogWatch(
            file,
            this.environment,
            outputDirectories(this.environment.getTopLevelConfig())
          )) {
            this.addWatchFile(path);
          }
        }

        const { dependencies, outcome } = compileCatalogImport({
          config: resolve(this.environment.config.root, options.config ?? CONFIG_FILE),
          file,
          readPo: () => readFileSync(file),
          source: new URLSearchParams(query).has("source"),
        });

        // Failed or not. Vite matches the paths of changed files against a module's recorded dependencies, and records
        // a load's dependencies when the load succeeds.
        for (const dependency of dependencies) {
          for (const path of watchedPaths(dependency)) {
            this.addWatchFile(path);
          }
        }

        if (outcome._tag === "Failed") {
          this.error(outcome.error.message);
        }

        return { code: outcome.code, map: null };
      });
    },
    hotUpdate({ file, server }) {
      // Once per save: hotUpdate runs per environment, and the client one exists in every dev server.
      if (!isCatalog(file) || this.environment.name !== "client") {
        return;
      }

      for (const environment of Object.values(server.environments)) {
        environment.moduleGraph.getModulesByFile(file)?.forEach((module) => {
          environment.moduleGraph.invalidateModule(module);
        });
      }
      this.environment.hot.send({ type: "custom", event: CATALOG_UPDATE_EVENT, data: { file } });

      // No client module imports a PO (the server loads the catalog), so nothing to hot-swap in the browser.
      return [];
    },
    // Vitest's file-system module cache keys a transform by the module's own bytes, and a compiled catalog also depends
    // on the config and the formats module, so a run after an edit of either would reuse the old catalog. Generators
    // cannot key on them either: a session keeps the first key it computed for a module until that module's own file
    // changes. So each catalog opts out (`false`), and compiles again whenever Vite's transform misses, as without a
    // cache; every other module keeps the cache (`undefined`). Typed here, so the declarations need no vitest.
    configureVitest(context: VitestCacheKeys) {
      context.defineCacheKeyGenerator?.(catalogCacheKey);
    },
  } satisfies Plugin & { readonly configureVitest: (context: VitestCacheKeys) => void };
}

// Every catalog, `?source` included, kept out of Vitest's cache; every other module left as Vitest keys it.
const catalogCacheKey: CacheKeyGenerator = ({ id }) =>
  isCatalog(id.split("?", 1)[0] ?? "") ? false : undefined;

// What Vitest's cache asks a generator of a module: a string mixed into its key, `false` to cache it not at all, or
// `undefined` to leave the key as it is (Vitest's `CacheKeyIdGenerator`, narrowed to what this plugin returns).
type CacheKeyGenerator = (context: { readonly id: string }) => false | undefined;

// The part of Vitest's `configureVitest` context that registers one (`VitestPluginContext`), as Vitest 5, the optional
// peer's range, names it. Vitest 3 and 4 call the hook without it; there the plugin registers nothing rather than
// failing the run.
type VitestCacheKeys = {
  readonly defineCacheKeyGenerator?: (generator: CacheKeyGenerator) => void;
};

// The paths a build watch registers for `path` (`watchedPaths`), each apart, less those a build rewrites (`isBuilt`):
// watched, a path a build rewrites rebuilds itself, a bundle the config's `include` matches or a catalog each run
// copies over from `publicDir`. Each on its own: a configured `dist/messages/nb.po` that links to `messages/nb.po`
// outside the outputs is watched at its target, which a save to it changes, and a link outside them into an output at
// neither (a watch of a link observes its target).
function unbuiltPaths(path: string, outputs: Outputs): ReadonlyArray<string> {
  return watchedPaths(path).filter((each) => !isBuilt(each, outputs));
}

// Whether a build rewrites `path`: it lies in a directory a build writes whole, or is a file Vite copies into a copy
// destination (`isCopied`), as written (each output as configured and canonical, `outputDirectories`), or through the
// links of its directory (a link into an output from a path no output is
// configured at, `shared -> out/shared`, and no watcher reports a path as `out/…` that was registered as `shared/…`:
// the poll watcher reports a path as registered), or the file it names (its real path, through its own last link)
// does. A path that does not resolve (a drive that is not there) as written.
function isBuilt(path: string, outputs: Outputs): boolean {
  let located: ReadonlyArray<string>;
  try {
    located = [path, join(canonical(dirname(path)), basename(path)), canonical(path)];
  } catch {
    located = [path];
  }

  return located.some(
    (each) => outputs.directories.some((output) => isWithin(output, each)) || isCopied(each, outputs)
  );
}

// What a build watch registers for a catalog input or an imported PO, `path`, from either hook: the path at each of its
// paths, a link's target seeing a save through the link and the link's own path a save by rename over it, which
// replaces the link and leaves its target as it was (#188), never one a build rewrites (`unbuiltPaths`); and, where the
// watcher never reports a link's own path, the directory holding a link (`linkDirectory`).
function catalogWatch(path: string, environment: Environment, outputs: Outputs): ReadonlyArray<string> {
  return [...unbuiltPaths(path, outputs), ...linkDirectory(path, environment, outputs)];
}

// Whether each build environment's watch polls, as the catalog plugin's `options` hook read it.
const buildWatchPolls = new WeakMap<Environment, boolean>();

// Whether the environment's build watch runs the native watcher on macOS, which watches a link at its target. Vite
// (8.2.0 and 8.3.4 alike) hands Rolldown, in place of any `build.watch.watcher`, the watcher of `build.watch.chokidar`
// merged over `build.rolldownOptions.watch.chokidar` (vite 8.3.4, `buildEnvironment`,
// dist/node/chunks/node.js:34683-34694, and `convertToWatcherOptions`, :16851-16857): `CHOKIDAR_USEPOLLING` reaches no
// build watch. Rolldown then passes those options through every plugin's `options` hook in order, `pre`, then
// unordered, then `post`, each hook's returned options the next one's (rolldown 1.2.19, `createWatcher`,
// dist/shared/watch-C1G4Q3kq.mjs:313-317, and `PluginDriver.callOptionsHook`,
// dist/shared/create-bundler-option-BJCYFVUH.mjs:153-166, sorted by `getSortedPlugins`, :190-215), with the environment
// in each hook's context (vite 8.3.4, `options` among `ROLLUP_HOOKS`, dist/node/chunks/node.js:655-656, wrapped by
// `wrapEnvironmentHook`, :34963-34975), and builds its watcher from the last hook's, polling only on their
// `watch.watcher.usePolling` (`createBundlerOptions`, dist/shared/create-bundler-option-BJCYFVUH.mjs:2274, and
// `bindingifyWatch`, dist/shared/bindingify-input-options-BjFSnI07.mjs:2412 and 2555-2561). Read there, as no later
// hook sees them: `buildStart`'s options carry no `watch`. Native only once read: a watch whose options were never read
// registers no directory, as on the poll watcher.
function watchesLinksAtTarget(environment: Environment): boolean {
  return process.platform === "darwin" && buildWatchPolls.get(environment) === false;
}

// The directory holding `path` when `path` is itself a link, at its path as named and its real path, for the native
// watcher on macOS to see the link replaced (#188). Rolldown 1.2.19 adds every registered path recursively and tracking
// its path (crates/rolldown_fs_watcher/src/notify/mod.rs:81-90) and rebuilds on a change at or below one, spelled as
// registered (crates/rolldown_fs_watcher/src/watcher.rs:74-76). That watcher registers a path at its real path
// (rolldown-notify 11.0.0, src/fsevent.rs:495-513) and handles an event only at or below one (:764-775), so a link's
// watch is its target's, and a rename over the link, an event at the link's own path, is dropped; FSEvents reports a
// path at its real path, so the directory at both of its paths. Only there (`watchesLinksAtTarget`): Linux's inotify
// watches the directory of every registered path already (src/inotify.rs:634-638), and polling stats the link's own
// path, and both follow the links below a directory they watch, into an output, say. Never a directory that is, holds
// or lies in an output directory at either of its paths, which every build rewrites, a copy destination whole among
// them (every copy Vite writes there is a change below the directory), nor one that is or holds the root,
// whose watch would cover the whole project, its generated files included (catalogs configured as `{locale}.po` at the
// root): there the native watcher on macOS misses a rename over the link. Where it is registered, it watches the whole
// directory, recursively: an editor's temporary file beside the catalog (`nb.po.tmp`) starts one run more, and a build
// hook that writes into the directory rebuilds in a loop. A file-only `build.watch.include` drops the directory
// (crates/rolldown_watcher/src/watch_task.rs:243-249).
function linkDirectory(path: string, environment: Environment, outputs: Outputs): ReadonlyArray<string> {
  if (!isLink(path) || !watchesLinksAtTarget(environment) || isBuilt(path, outputs)) {
    return [];
  }

  const directory = watchedPaths(dirname(path));
  const roots = watchedPaths(environment.config.root);
  const covers = (each: string) =>
    roots.some((top) => isWithin(each, top)) ||
    [...outputs.directories, ...outputs.copies].some(
      (output) => isWithin(each, output) || isWithin(output, each)
    );

  return directory.some((each) => covers(each)) ? [] : directory;
}

// Whether `path` is a symbolic link itself; not when it cannot be read.
function isLink(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch {
    return false;
  }
}

// Whether `path` is known not to exist: the kernel says so (ENOENT, or ENOTDIR for a component that is no directory).
// Not when it cannot tell (EACCES, ELOOP, …).
function isGone(path: string): boolean {
  try {
    statSync(path);
  } catch (error) {
    return Predicate.hasProperty(error, "code") && (error.code === "ENOENT" || error.code === "ENOTDIR");
  }

  return false;
}

// Whether `a` and `b` are one file, by the kernel's answer (`identityPathSync`); not when either does not resolve.
function isSameFile(a: string, b: string): boolean {
  try {
    return identityPathSync(a) === identityPathSync(b);
  } catch {
    return false;
  }
}

// Whether `target`, a file `named` was proven to be, is Vite's stale answer for `named` (`resolveId`): under the config
// at `config`, `named` is a configured catalog and `target` is none, so its import could only fail. Not when the config
// does not load.
function isStaleTarget(config: string, named: string, target: string): boolean {
  const loaded = loadConfig(config);

  return (
    loaded._tag !== "ConfigInvalid" &&
    catalogLocales(loaded.config, named).length > 0 &&
    catalogLocales(loaded.config, target).length === 0
  );
}

function isCatalog(file: string): boolean {
  return file.endsWith(".po");
}

// A path as the watcher may report its change: the path as configured or imported (a change to a symlink itself, such
// as a repointed link or a rename over it, or any change under `resolve.preserveSymlinks`), and its realpath when that
// differs (a change to the file a symlink points at). The path alone when the realpath cannot be resolved (a drive
// that is not there), so the import still fails with its own diagnostic.
function watchedPaths(path: string): ReadonlyArray<string> {
  let real: string;
  try {
    real = canonical(path);
  } catch {
    return [path];
  }

  return real === path ? [path] : [path, real];
}

// The real path of `path` through its nearest existing ancestor, with the part that does not exist yet kept as written.
function canonical(path: string): string {
  const existing = nearestExisting(path);

  return join(realPathSync(existing), relative(existing, path));
}
