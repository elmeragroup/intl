// The Vite plugins' assembly, over the services their sessions run on: `intl()` (vite.ts) supplies the real ones.
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DevEnvironment, Environment, Plugin, ResolvedConfig, Rolldown, ViteDevServer } from "vite";

import { CATALOG_UPDATE_EVENT } from "@elmeragroup/intl/internal/catalog";

import { compileCatalogImport } from "./catalog-import";
import { checkInProcess } from "./command-run";
import type { HostSessions } from "./host-sessions";
import { hostSessions } from "./host-sessions";
import { describeProblem } from "./problem";
import { catalogLocales, catalogPath } from "./project-catalogs";
import type { ProjectConfig } from "./project-config";
import { CONFIG_FILE, loadConfig } from "./project-config";
import type { ProjectServices } from "./project-services";
import type { ProjectWatchEnd, ProjectWatcher } from "./project-watcher";
import { watchProject } from "./project-watcher";
import { realPathSync } from "./real-path";
import { Reporter } from "./reporter";
import { sourceWatch } from "./vite-source-watch";
import type { SyncResult, WatchMode, WatchServices } from "./watch";
import { MAX_POLL_MS, MIN_POLL_MS, pollEvery } from "./watch";
import { nearestExisting } from "./watch-trees";

// chokidar's default interval, which Vite's `server.watch` passes on when polling sets none.
const DEFAULT_POLL_MS = 100;

/** Options for `intl()`. */
export type IntlPluginOptions = {
  /**
   * Path of `elmera-intl.json`, relative to the Vite root, or to the build's `cwd` on tsdown and Rolldown; defaults to
   * the one there.
   */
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
  const signalName = `sources-${randomUUID()}`;
  const signalFilter = new RegExp(`[/\\\\]${signalName}$`, "u");
  const discoveries = new WeakMap<Environment, ReturnType<typeof sourceWatch>>();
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
      // `include` matches).
      configResolved(config) {
        const directories = outputDirectories(config);
        const outputs = directories.map(
          (output) => new RegExp(`^${RegExp.escape(output)}(?:${RegExp.escape(sep)}|$)`, "u")
        );
        // Rolldown's directory filter can only prove that a glob covers every descendant. A regex
        // excludes files but leaves the poller's repeated events for the symlink itself (#196).
        const trees = directories.map(
          (dir) =>
            `${dir
              .split(sep)
              .join("/")
              .replaceAll(/[?*{}[\]]/gu, "[$&]")}/**`
        );
        Object.values(config.environments).forEach(({ build }) => {
          if (build.watch) {
            // Vite overlays build.watch on the bundler's watch options. Extend the effective
            // filters, preserving an inherited delay for discovery's repeat notices too.
            // Vite can reuse the caller's watch object across environments and builds.
            const watch = { ...build.watch };
            const bundler: OutputBuild = build;
            const { include, exclude, buildDelay } = { ...bundler.rolldownOptions?.watch, ...watch };
            if (include !== undefined && (!Array.isArray(include) || include.length > 0)) {
              watch.include = [include, signalFilter].flat();
            }
            watch.exclude = [exclude ?? [], outputs, trees].flat();
            if (buildDelay !== undefined) {
              watch.buildDelay = buildDelay;
            }
            build.watch = watch;
          }
        });
      },
      // Every build start checks: each environment, each build of a reused config, each watch rebuild. Uncached, so
      // no build can pass on a stale result; the check costs a fraction of the build.
      async buildStart() {
        const config = configPath(this.environment.config.root);
        // `vite build --watch` rebuilds when only the config or catalogs change, so a catalog repair unstalls it. A
        // missing input cannot be watched, so its nearest existing ancestor is (recursively), which sees it created.
        // In a build watch, a catalog whose file is a link is watched at its own path too, unless either path is output
        // (#188): an editor's save by rename replaces the link, leaving its target as it was. A link only in a directory
        // above the catalog is not one, as for `intlCatalogs()`: a save by rename there lands in the target's directory.
        // Only a catalog: no module imports the config or the formats module through a path this plugin keeps.
        const outputs = outputDirectories(this.environment.getTopLevelConfig());
        const watching = this.environment.mode === "build" && this.meta.watchMode;
        discoveries.get(this.environment)?.stop();
        this.addWatchFile(realPathSync(nearestExisting(config)));
        const { scan, error } = await check(buildSessions, this.environment, config, (project) => {
          for (const locale of project.locales) {
            const input = catalogPath(project, locale);
            const real = realPathSync(nearestExisting(input));
            this.addWatchFile(real);

            if (
              watching &&
              real !== input &&
              real === canonical(input) &&
              lstatSync(input, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
              !linkedIntoOutput(atRealDirectory(input), real, outputs)
            ) {
              this.addWatchFile(input);
            }
          }
          if (project.formats !== undefined) {
            this.addWatchFile(realPathSync(nearestExisting(project.formats)));
          }
        });
        const sourcePaths = (source: string) => {
          const paths = watchedPaths(source);
          return paths.some((path) => outputs.some((output) => isWithin(output, path))) ? [] : paths;
        };
        const watch = watching ? this.environment.config.build.watch : null;
        if (watch && scan !== undefined) {
          const discovery = discoveries.get(this.environment) ?? sourceWatch(signalName);
          discoveries.set(this.environment, discovery);
          this.addWatchFile(discovery.signal);
          const { createFilter } = await import("vite");
          const bundler: OutputBuild = this.environment.config.build;
          const matches = createFilter(watch.include, watch.exclude, {
            resolve: bundler.rolldownOptions?.cwd ?? process.cwd(),
          });
          discovery.follow(
            scan.config,
            outputs,
            scan.sources,
            (path) => sourcePaths(path).some((candidate) => matches(candidate)),
            watch.buildDelay ?? 0,
            (message) => {
              this.warn(message);
            }
          );
        }
        // And each source the check read, so a repair of one rebuilds: a failed check stops the build before it loads
        // a module, and a source the build never imports is never in its graph. Each file itself, never a directory: a
        // directory watch is recursive, past the extractor's own pruning (`node_modules`, `.git`), and a file-only
        // `build.watch.include` drops it. Never one under an output directory (a bundle the config's `include`
        // matches), which every build rewrites: watched, it rebuilds itself. The outputs are canonical, and so is the
        // second of a source's paths when the first is not.
        scan?.sources.flatMap(sourcePaths).forEach((path) => {
          this.addWatchFile(path);
        });

        if (error !== undefined) {
          this.error(error);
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
        discoveries.get(this.environment)?.close();
        discoveries.delete(this.environment);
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
  config: string,
  watchInputs: (project: ProjectConfig) => void
) {
  let output = "";
  const collect = (text: string) => {
    output += text;
  };
  const { ok, scan } = await sessions.run(
    session,
    checkInProcess(config, watchInputs).pipe(
      Effect.provide(Reporter.layer({ stdout: collect, stderr: collect }))
    )
  );

  return { scan, error: ok ? undefined : `${NAME} check failed:\n${output}` };
}

// An environment's resolved build options, as far as its output directories go: Vite 8 resolves `rolldownOptions` (its
// `rollupOptions` a deprecated accessor of the same object), Vite 6 and 7 only `rollupOptions`. Vite 6 and 7 are outside
// the peer range (`^8.2.0`); their shape is kept for widening it back (#96). Only Rolldown takes a `cwd`.
type OutputBuild = {
  readonly outDir: string;
  readonly rolldownOptions?: OutputBundler & {
    readonly cwd?: string | undefined;
    readonly watch?: ResolvedConfig["build"]["rolldownOptions"]["watch"];
  };
  readonly rollupOptions?: OutputBundler;
};
type OutputBundler = { readonly output?: OutputEntry | ReadonlyArray<OutputEntry> | undefined };
type OutputEntry = { readonly dir?: string | undefined };

// Every environment's output directories, as configured (poll events name the link) and at their real paths: `build.outDir` against the root
// (Vite resolves it, and passes it as the `dir` of an entry without one), and each bundler output entry's own `dir`
// against the bundler's working directory (Rolldown's `cwd`, else the process's), as the bundler resolves it, not the
// root, which Vite's own watch assumes (`getResolvedOutDirs`). Vite refuses `output.file`, so no output is a file.
function outputDirectories({ environments, root }: ResolvedConfig): Array<string> {
  return [
    ...new Set(
      Object.values(environments).flatMap(({ build }) => {
        const options: OutputBuild = build;
        // `rollupOptions` read only when there is no `rolldownOptions` (Vite 8 deprecates its accessor).
        const { output = [] } = options.rolldownOptions ?? options.rollupOptions ?? {};
        const cwd = options.rolldownOptions?.cwd ?? process.cwd();

        return [
          resolve(root, options.outDir),
          ...[output].flat().flatMap(({ dir }) => (dir === undefined ? [] : [resolve(cwd, dir)])),
        ].flatMap((dir) => [dir, atRealDirectory(dir), canonical(dir)]);
      })
    ),
  ];
}

// A path at its directory's real path, the file itself as written: where a link lies, whatever link a directory above
// it is reached through.
function atRealDirectory(path: string): string {
  return join(canonical(dirname(path)), basename(path));
}

// Whether a path reached through a link lies in an output directory: at its directory's real path, `at` (an output
// reached through a link to it), or at its own real path, `real`.
function linkedIntoOutput(at: string, real: string, outputs: ReadonlyArray<string>): boolean {
  return [at, real].some((candidate) => outputs.some((output) => isWithin(output, candidate)));
}

// The path a relative specifier names against its importer's file, when that is a file-system path (a virtual
// module's id, `\0`-prefixed or not absolute, is its plugin's to resolve against), or an absolute one (an alias
// resolves to one), normalised; none for any other (root-relative to the Vite root, bare, a tsconfig path).
function namedPath(specifier: string, importer: string | undefined): string | undefined {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const file = importer?.split("?", 1)[0];

    return file === undefined || file.includes("\0") || !isAbsolute(file)
      ? undefined
      : resolve(dirname(file), specifier);
  }

  return isAbsolute(specifier) ? resolve(specifier) : undefined;
}

// The module id a linked catalog's import keeps in a build watch (#188): the named path at its directory's real path,
// `at`, so an alias and a relative import of one catalog are one module, as Vite makes them of any other file, when the
// file itself is a link (a link in a directory above it alone is Vite's to resolve) or `at` was kept before (`kept`), a
// regular PO whose real path is a configured catalog (`config`'s) outside the output directories (`outputs`, read only
// then). None for anything else, an error of the file system's included (a missing or unreadable path, a file where a
// directory is named), which leaves the import to Vite. Cheapest first: an import of a file that is no link, in an
// environment that kept none, costs one `lstat`.
function linkedCatalog(
  named: string,
  kept: ReadonlySet<string> | undefined,
  config: string,
  outputs: () => ReadonlyArray<string>
): string | undefined {
  try {
    const link = lstatSync(named).isSymbolicLink();

    if (!link && kept === undefined) {
      return undefined;
    }
    const at = join(realPathSync(dirname(named)), basename(named));

    if ((!link && kept?.has(at) !== true) || !statSync(named).isFile()) {
      return undefined;
    }
    const real = realPathSync(named);

    if (!isCatalog(real) || linkedIntoOutput(at, real, outputs())) {
      return undefined;
    }
    const loaded = loadConfig(config);

    return loaded._tag === "Config" && catalogLocales(loaded.config, named).length > 0 ? at : undefined;
  } catch {
    return undefined;
  }
}

// Whether `path` is `directory` or lies under it.
function isWithin(directory: string, path: string): boolean {
  const below = relative(directory, path);

  return below === "" || (below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below));
}

/**
 * Compile `*.po` imports to their catalogs, alone: what `intl()` adds, for a Vitest config, where neither the dev
 * watcher nor the build check belongs, and for a build on plain Rolldown (tsdown), which has no Vite to host them.
 * `import catalog from "./intl/nb.po"` is the `nb` catalog, `"./intl/nb.po?source"` the English one (any locale's PO
 * holds the same msgids) while `en` is not configured; with `en` configured, `?source` fails naming `en`'s PO, which
 * the app imports instead. Only the configured locales' catalogs compile, with the config's `formats`; a PO that does
 * not compile fails the import with every problem. In dev, a PO save invalidates its modules in every environment and
 * sends open tabs `CATALOG_UPDATE_EVENT` (see `createCatalogReload` in `@elmeragroup/intl/start`). Under Vitest,
 * catalogs stay out of its file-system module cache.
 *
 * @param options - Where the project config lives.
 * @returns The plugin.
 */
export function intlCatalogs(options: IntlPluginOptions = {}): Plugin {
  // Each build's paths `resolveId` kept as module ids.
  const kept = new WeakMap<object, Set<string>>();
  const plain = plainBuild();

  // A PO save's notice to open tabs is never held, whatever the dev watch is doing.
  return {
    name: `${NAME}:catalogs`,
    enforce: "pre",
    // Only a build on plain Rolldown reads what these two record (`catalogHost`). Neither changes an option.
    options(input) {
      plain.input(input);

      return null;
    },
    outputOptions(output) {
      plain.output(output);

      return null;
    },
    // In a build watch only (`vite build --watch`, `tsdown --watch`), a configured catalog imported through a link
    // keeps the link's path as its module id (#188), at its directory's real path (`linkedCatalog`), so the load below
    // watches both the link and its target, and an editor's save by rename over the link, which leaves the target as it
    // was, rebuilds. Vite gives the target, and after that rename keeps giving it, a PO no configured catalog is by
    // then: at rolldown 1.2.19 its resolver's cache is cleared on a created or deleted file, never a changed one
    // (crates/rolldown_plugin_vite_resolve/src/vite_resolve_plugin.rs). So a path kept once is kept on every later
    // resolution in that environment, a regular file by then, whatever Vite answered for it meanwhile (an import this
    // hook leaves to Vite, such as a root-relative one). Every query, as written: the load compiles a configured
    // catalog's PO whatever the query, so a `?raw` import beside the compiled one moves with it. Only a relative
    // specifier from a file-system importer or an absolute one (an alias resolves to one); a root-relative, bare or
    // tsconfig-path one stays Vite's, as does a path in an output directory, which each build rewrites, and every
    // import under `resolve.preserveSymlinks`, where Vite keeps the link's path itself. macOS's native watcher
    // (rolldown-notify's FSEvents backend) watches a link at its target, so it reports no rename over it whatever the
    // id; polling does. Drop this hook once both are fixed upstream.
    resolveId: {
      // The path before any query ends `.po`: `./notes.txt?ref=nb.po` is no catalog import.
      filter: { id: /^[^?]*\.po(?:\?|$)/u },
      handler(source, importer) {
        const host = catalogHost(this, plain);

        if (!host.buildWatch || host.preserveSymlinks()) {
          return null;
        }
        const cut = source.indexOf("?");
        const named = namedPath(cut === -1 ? source : source.slice(0, cut), importer);
        const paths = kept.get(host.build);
        const at =
          named === undefined
            ? undefined
            : linkedCatalog(named, paths, resolve(host.root, options.config ?? CONFIG_FILE), host.outputs);

        if (at === undefined) {
          return null;
        }
        kept.set(host.build, (paths ?? new Set<string>()).add(at));

        // Spelled as Vite spells a module id (its `normalizePath`: `/` on Windows too), without importing Vite at the
        // import of this module.
        return `${at.split(sep).join("/")}${cut === -1 ? "" : source.slice(cut)}`;
      },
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
        const host = catalogHost(this, plain);
        // Resolved once per load, and only in a build watch, the one host whose watch must avoid them.
        const outputs = host.buildWatch ? host.outputs() : [];
        // Never, in a build watch, a PO under an output directory (a catalog each run copies there from `publicDir`,
        // say), imported or inherited, which every build rewrites: watched, it rebuilds itself. The check plugin's
        // buildStart keeps such a source out of its watch by the same rule.
        const watchFile = (path: string) => {
          const paths = watchedPaths(path);

          if (
            isCatalog(path) &&
            paths.some((candidate) => outputs.some((output) => isWithin(output, candidate)))
          ) {
            return;
          }

          for (const candidate of paths) {
            this.addWatchFile(candidate);
          }

          // A file that is not there cannot be watched, so in a build watch its nearest existing directory is, at its
          // real path, which sees it created. That watch is recursive and lasts as long as the build's, past the file's
          // creation, so never a directory that holds an output one, or lies in one: each build would start the next.
          // There, creating the file rebuilds nothing until something else changes.
          const existing = host.buildWatch ? nearestExisting(path) : path;

          if (existing !== path) {
            const directory = watchedPaths(existing).at(-1) ?? existing;

            if (!outputs.some((output) => isWithin(directory, output) || isWithin(output, directory))) {
              this.addWatchFile(directory);
            }
          }
        };

        // In a build watch only, the PO itself, first, so a compile that throws (an unreadable PO) still
        // rebuilds on its repair: at vite 8.3.4 the build watch never rebuilt on a PO-only save without it (#166), and
        // a `?source` id names no file. Not in dev or under Vitest (`meta.watchMode` is set in dev too), whose PO
        // saves `hotUpdate` handles: a PO linked from outside the root under `resolve.preserveSymlinks` would announce
        // each save twice, once per watched path.
        if (host.buildWatch) {
          watchFile(file);
        }

        const { dependencies, outcome } = compileCatalogImport({
          config: resolve(host.root, options.config ?? CONFIG_FILE),
          file,
          readPo: () => readFileSync(file),
          source: new URLSearchParams(query).has("source"),
        });

        // Failed or not. Vite matches the paths of changed files against a module's recorded dependencies, and records
        // a load's dependencies when the load succeeds.
        for (const dependency of dependencies) {
          watchFile(dependency);
        }

        if (outcome._tag === "Failed") {
          // So a failed one's are recorded here, as Vite records a stylesheet's: a module that imports the catalog keeps
          // its failed evaluation until a file it depends on changes, and the repair may be to another file (the PO the
          // locale inherits from).
          const module = host.graph?.getModuleById(id);

          if (module !== undefined) {
            for (const dependency of dependencies) {
              host.graph?.createFileOnlyEntry(dependency).importers.add(module);
            }
          }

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

// What the catalog plugin's hooks read of the bundler running them, so no hook asks which one it is.
type CatalogHost = {
  /** What identifies the build: its environment on Vite, the plugin's one build on plain Rolldown. */
  readonly build: object;
  /** The directory `config` is relative to. */
  readonly root: string;
  /** Whether this is a build that watches; never a dev server. */
  readonly buildWatch: boolean;
  /** Whether the bundler keeps a link's own path as the module's id. */
  readonly preserveSymlinks: () => boolean;
  /** The output directories (on plain Rolldown an output `file` itself), as configured and at their real paths. */
  readonly outputs: () => ReadonlyArray<string>;
  /** A dev server's module graph, which decides what a changed file loads again. */
  readonly graph?: DevEnvironment["moduleGraph"] | undefined;
};

// The bundler running a hook. Vite gives every hook its `environment`. Plain Rolldown (tsdown, the `rolldown` CLI and
// API) gives none, and its hooks' contexts carry neither options nor an identity, so the host is what the build's
// option hooks recorded.
function catalogHost(
  {
    environment,
    meta,
  }: { readonly environment?: Environment; readonly meta: { readonly watchMode: boolean } },
  plain: PlainBuild
): CatalogHost {
  if (environment === undefined) {
    return plain.host(meta.watchMode);
  }

  return {
    build: environment,
    root: environment.config.root,
    buildWatch: environment.mode === "build" && meta.watchMode,
    preserveSymlinks: () => environment.config.resolve.preserveSymlinks,
    outputs: () => outputDirectories(environment.getTopLevelConfig()),
    graph: environment.mode === "dev" ? environment.moduleGraph : undefined,
  };
}

type PlainBuild = ReturnType<typeof plainBuild>;

// What plain Rolldown passes the option hooks, which run for every output before any module resolves: the working
// directory, which paths in its options resolve against, and each output's directory or file. One plugin object may
// serve several builds in one directory (tsdown builds each format on its own), and nothing tells them apart in a later
// hook. So one shared by builds in several directories (a tsdown workspace that inherits the root config's plugins)
// fails, rather than compile one directory's catalogs with another's config.
function plainBuild() {
  const build = {};
  const roots = new Set<string>();
  const outputs = new Set<string>();
  let preserveSymlinks = false;

  return {
    input({ cwd = process.cwd(), resolve: resolution }: Rolldown.InputOptions): void {
      roots.add(resolve(cwd));
      preserveSymlinks = resolution?.symlinks === false;
    },
    output({ dir, file }: Rolldown.OutputOptions): void {
      // Rolldown writes to `file` when both are set, and to `dist` when neither is.
      outputs.add(file ?? dir ?? "dist");
    },
    host(buildWatch: boolean): CatalogHost {
      const [root = process.cwd(), ...others] = roots;

      if (others.length > 0) {
        throw new Error(
          `${NAME}: one intlCatalogs() plugin builds in ${[root, ...others].join(" and ")}; call intlCatalogs() once for each directory's build`
        );
      }

      return {
        build,
        root,
        buildWatch,
        preserveSymlinks: () => preserveSymlinks,
        outputs: () =>
          [...outputs]
            .map((output) => resolve(root, output))
            .flatMap((output) => [output, atRealDirectory(output), canonical(output)]),
      };
    },
  };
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

function isCatalog(file: string): boolean {
  return file.endsWith(".po");
}

// A catalog import's dependency as the watcher may report its change: the configured path (a change to a symlink itself,
// such as a repointed link, or any change under `resolve.preserveSymlinks`), and its realpath when that differs (a
// change to the file a symlink points at). The configured path alone when the realpath cannot be resolved (a drive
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
