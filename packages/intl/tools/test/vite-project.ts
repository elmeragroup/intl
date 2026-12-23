import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { BuildEnvironmentOptions, InlineConfig, Rolldown, ViteDevServer } from "vite";
import { createBuilder, createServer } from "vite";
import { expect, test } from "vitest";

import type { OneShotOutcome } from "../src/command-run";
import { runOnceInProcess } from "../src/command-run";
import type { ProjectServices } from "../src/project-services";
import { projectServices } from "../src/project-services";
import { intl } from "../src/vite";
import type { SyncServices, WatchServices } from "../src/watch";
import { CatalogSync } from "../src/watch";
import { FileEvents } from "../src/watch-trees";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";

// The Vite plugin tests' shared project and helpers: the plugins' builds, dev servers and Vitest runs
// (`vite-plugin.test.ts`) and the build watch (`vite-build-watch.test.ts`).

/** The project's config: every source under `src`, one Norwegian catalog. */
export const CONFIG = { include: ["src/**/*.{ts,tsx}"], catalogs: "messages/{locale}.po", locales: ["nb"] };
// Every watcher here polls (Rolldown's build watcher and the dev server's, which the plugin's extract watch follows),
// so a wait ends on the edit, not on the host's file-event daemon (fseventsd on macOS delays or drops events under
// load). Polling is the same setting an app on such a host uses; the e2e fixtures' dev servers poll too, and the tools'
// own native path runs in `watch-native.test.ts` on Linux.
const POLL_MS = 50;
/**
 * The build watch's polling. Vite 8.3 builds Rolldown's watcher from `build.watch.chokidar`, which its types no longer
 * declare, and replaces the typed `build.watch.watcher` with it; both are set so the build polls whichever Vite reads.
 */
export const BUILD_WATCH = {
  watcher: { usePolling: true, pollInterval: POLL_MS },
  chokidar: { usePolling: true, interval: POLL_MS },
};
/** The dev server's polling. */
export const SERVER_WATCH = { watch: { usePolling: true, interval: POLL_MS } };
/** Probe writes spaced past the watch's 100 ms debounce, so a rewrite does not postpone the sync it waits for. */
export const PROBE_INTERVAL_MS = 500;

/** The chokidar variables Vite's watcher reads as a dev server is made, and the dev watch with it. */
export const CHOKIDAR_VARIABLES = ["CHOKIDAR_USEPOLLING", "CHOKIDAR_INTERVAL"] as const;

/**
 * The Vite tests' `it`: each test owns its project (see `Project`), synced and translated: `<T>Hello</T>` -> "Hei";
 * the entry has no messages, the extractor scans the rest. Every helper takes the project, so a test that overruns
 * cannot touch the next test's files, and every wait ends by the project's deadline. What a test starts (a dev server,
 * a watch build) it closes through `project.defer`, before the root is removed. Each test runs with no chokidar variable
 * set, so a developer's exported `CHOKIDAR_USEPOLLING` makes no dev server poll; the variables are restored as they
 * were once what the test started has closed, or failed to.
 */
export const it = test.extend("project", async ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-vite-", task.timeout);
  // The variables change only once their restore is registered, and it runs whether or not the teardown rejects.
  const saved = CHOKIDAR_VARIABLES.map((name) => [name, process.env[name]] as const);
  onCleanup(async () => {
    try {
      await close();
    } finally {
      saved.forEach(([name, value]) => {
        if (value === undefined) {
          Reflect.deleteProperty(process.env, name);
        } else {
          process.env[name] = value;
        }
      });
    }
  });
  CHOKIDAR_VARIABLES.forEach((name) => {
    Reflect.deleteProperty(process.env, name);
  });
  project.write("elmera-intl.json", JSON.stringify(CONFIG));
  project.write("src/main.ts", "export const answer = 42;\n");
  project.write("src/page.tsx", component("Hello"));
  await extractAndTranslate(project);

  return project;
});

/**
 * A source file with one message.
 *
 * @param text - The message.
 * @returns The file's text.
 */
export function component(text: string): string {
  return `import { T } from "@elmeragroup/intl/react";\nexport const C = () => <T>${text}</T>;\n`;
}

/**
 * The project's library build, writing nothing unless `overrides` say so.
 *
 * @param project - The project.
 * @param options - `intl()`'s options.
 * @param overrides - The build options that replace the defaults.
 * @returns The inline config.
 */
export function viteConfig(
  project: Project,
  options: Parameters<typeof intl>[0] = {},
  overrides: BuildEnvironmentOptions = {}
): InlineConfig {
  return {
    root: project.root,
    configFile: false,
    logLevel: "silent",
    plugins: [intl(options)],
    build: {
      write: false,
      lib: { entry: "src/main.ts", formats: ["es"] },
      // The temp project has no node_modules to resolve the runtime from.
      rolldownOptions: { external: [/^@elmeragroup\/intl/u, /^react/u] },
      ...overrides,
    },
  };
}

/** One run of a watch build, from its START. */
export type WatchRun = {
  /** How many changes the watcher had reported when the run started: the changes before that index came first. */
  readonly after: number;
  /** Each of its builds' BUNDLE_END or error message, in order. */
  readonly outcomes: Array<string>;
};

/** One environment's watch build, as its watcher reports it. */
export type WatchLog = {
  /** The environment's name. */
  readonly name: string;
  /** Each build's BUNDLE_START, BUNDLE_END or error message, in order. */
  readonly outcomes: Array<string>;
  /** Each change the watcher reported, as its path under the root, in order. */
  readonly changes: Array<string>;
  /** Each run, in order. */
  readonly runs: Array<WatchRun>;
  /** Whether the watcher's last event is END: its run, every bundle of it, has finished. */
  readonly settled: () => boolean;
};

/**
 * A watch build of `viteConfig` and `extra`, its output under root, each environment on its own watcher, closed when
 * the test ends.
 *
 * @param project - The project.
 * @param extra - The inline config laid over the project's.
 * @param watch - The build's watch options.
 * @param build - More build options, laid over the project's.
 * @returns Each environment's log.
 */
export async function watchBuild(
  project: Project,
  extra: InlineConfig = {},
  watch: BuildEnvironmentOptions["watch"] = BUILD_WATCH,
  build: BuildEnvironmentOptions = {}
): Promise<Array<WatchLog>> {
  project.write("src/main.ts", `export { C } from "./page";\n`);
  const builder = await createBuilder({
    ...viteConfig(project, {}, { watch, write: true, ...build }),
    ...extra,
    // Resolving the inline config again per environment doubles lib.formats and starts two pollers.
    builder: { ...extra.builder, sharedConfigBuild: true },
  });

  return Promise.all(
    Object.values(builder.environments).map(async (environment) => {
      // SAFETY: with build.watch set, an environment's build returns its watcher (the type is the union of every mode).
      const watcher = (await builder.build(environment)) as Rolldown.RolldownWatcher;

      return followWatcher(project, environment.name, watcher);
    })
  );
}

/**
 * Records what a build watcher reports, and closes it when the test ends.
 *
 * @param project - The project it builds.
 * @param name - The build's name in the log.
 * @param watcher - The watcher, from the turn it was made.
 * @returns Its log.
 */
export function followWatcher(
  project: Project,
  name: string,
  watcher: Pick<Rolldown.RolldownWatcher, "on" | "close">
): WatchLog {
  project.defer(() => watcher.close());
  const outcomes: Array<string> = [];
  const changes: Array<string> = [];
  const runs: Array<WatchRun> = [];
  let last = "";
  // The watcher reports realpaths.
  const root = realpathSync(project.root);
  watcher.on("change", (id) => {
    changes.push(relative(root, id));
  });
  watcher.on("event", (event) => {
    last = event.code;

    if (event.code === "START") {
      runs.push({ after: changes.length, outcomes: [] });
    }

    if (event.code === "BUNDLE_START" || event.code === "BUNDLE_END" || event.code === "ERROR") {
      outcomes.push(event.code === "ERROR" ? event.error.message : event.code);
    }

    if (event.code === "BUNDLE_END" || event.code === "ERROR") {
      runs.at(-1)?.outcomes.push(event.code === "ERROR" ? event.error.message : event.code);
    }

    if ("result" in event) {
      void event.result.close();
    }
  });

  return { name, outcomes, changes, runs, settled: () => last === "END" };
}

// How many bundles `importBundle` has imported: each import's URL query, so every call loads the file as it is then.
let bundleImports = 0;

/**
 * Imports the bundle a build wrote at `path` afresh (never Node's cached module of an earlier build), a failed import
 * rejecting as it is.
 *
 * @param path - The bundle's absolute path.
 * @returns Its exports by name.
 */
export async function importBundle(path: string): Promise<ReadonlyMap<string, unknown>> {
  bundleImports += 1;
  const loaded: unknown = await import(/* @vite-ignore */ `${pathToFileURL(path).href}?${bundleImports}`);

  // A module namespace has a null prototype, so Object() boxes nothing.
  return new Map(Object.entries(new Object(loaded)));
}

/**
 * `elmera-intl extract` or `check` on the project, silent.
 *
 * @param project - The project.
 * @param command - The command.
 * @returns How it ended.
 */
export async function run(project: Project, command: "extract" | "check"): Promise<OneShotOutcome> {
  return runOnceInProcess(
    command,
    { configPath: project.path("elmera-intl.json"), crash: "reject" },
    { stdout: () => undefined, stderr: () => undefined }
  );
}

/**
 * `elmera-intl extract` on the project, which must end clean.
 *
 * @param project - The project.
 */
export async function extract(project: Project): Promise<void> {
  expect(await run(project, "extract")).toBe("ok");
}

/**
 * Syncs the catalogs and translates them: "Hello" is "Hei", and any other message gets `msgstr`.
 *
 * @param project - The project.
 * @param more - More messages and their translations.
 */
export async function extractAndTranslate(
  project: Project,
  more: ReadonlyArray<readonly [string, string]> = []
): Promise<void> {
  await extract(project);
  let po = project.read("messages/nb.po");
  for (const [source, translation] of [["Hello", "Hei"], ...more]) {
    po = po.replace(
      `msgid ${JSON.stringify(source)}\nmsgstr ""`,
      `msgid ${JSON.stringify(source)}\nmsgstr ${JSON.stringify(translation)}`
    );
  }
  project.write("messages/nb.po", po);
}

/**
 * A formats module whose `money` style is the currency `currency`.
 *
 * @param currency - The currency code.
 * @returns The module's text.
 */
export function moneyFormats(currency: string): string {
  return `export const formats = { number: { money: { style: "currency", currency: "${currency}" } } };\n`;
}

/**
 * A translated message in the `money` style, which the config's formats module defines with `currency`.
 *
 * @param project - The project.
 * @param currency - The currency code.
 */
export async function useMoneyFormats(project: Project, currency: string): Promise<void> {
  project.write(
    "src/price.tsx",
    `import { msg } from "@elmeragroup/intl/react";\nexport const P = msg("{n, number, money}");\n`
  );
  project.write("intl-formats.ts", moneyFormats(currency));
  project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "intl-formats.ts" }));
  await extractAndTranslate(project, [["{n, number, money}", "{n, number, money} totalt"]]);
}

/** One edit a dev case makes: a file's text written, or a symlink repointed (atomically, as a deploy swaps it). */
export type DevEdit =
  | { readonly _tag: "Write"; readonly file: string; readonly text: string }
  | { readonly _tag: "Link"; readonly file: string; readonly target: string };

/**
 * Makes the edit; again, each time: a repeated write is one more change the watcher reports, and each rename of a link
 * prompts another scan of its directory.
 *
 * @param edit - The edit.
 */
export function applyEdit(edit: DevEdit): void {
  if (edit._tag === "Write") {
    writeFileSync(edit.file, edit.text);

    return;
  }

  const next = `${edit.file}.next`;
  rmSync(next, { force: true });
  symlinkSync(edit.target, next);
  renameSync(next, edit.file);
}

/**
 * A directory outside the project root, removed when the test ends.
 *
 * @param project - The project whose teardown removes it.
 * @returns The directory.
 */
export function outsideRoot(project: Project): string {
  const outside = mkdtempSync(join(tmpdir(), "elmera-intl-vite-outside-"));
  project.defer(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  return outside;
}

/**
 * Stages another formats module whose `money` currency is "NOKK", and returns the edit of `config` (the file the
 * project's config is, or links to) that switches the project to it.
 *
 * @param project - The project.
 * @param config - The file the edit writes.
 * @returns The edit.
 */
export function switchFormats(project: Project, config: string): DevEdit {
  project.write("intl-formats-next.ts", moneyFormats("NOKK"));

  return {
    _tag: "Write",
    file: config,
    text: JSON.stringify({ ...CONFIG, formats: "intl-formats-next.ts" }),
  };
}

/**
 * A dev server on the project, closed when the test ends.
 *
 * @param project - The project.
 * @param config - The inline config laid over the project's root.
 * @returns The server.
 */
export async function devServer(project: Project, config: InlineConfig): Promise<ViteDevServer> {
  const opening = createServer({ root: project.root, configFile: false, logLevel: "silent", ...config });
  // Registered as the server starts, its close chained onto the start, so a server that opens past the deadline is
  // still closed; bounded by the deadline, so a close that never settles fails the test rather than hanging its worker.
  project.defer(() =>
    project.within(
      opening.then(
        (server) => server.close(),
        () => undefined
      ),
      "the start and its close at teardown"
    )
  );

  return opening;
}

/** The plugins' real services, their builds counted. */
export type CountedServices = {
  /** The services, for `intlPlugins`. */
  readonly layer: Layer.Layer<WatchServices | ProjectServices>;
  /** `[built, released]`: each session (a build's runtime, a dev server's watch) builds its services once and releases them once. */
  readonly counts: () => ReadonlyArray<number>;
};

/**
 * The plugins' real services, their builds counted: each session (a build's runtime, a dev server's watch) builds its
 * services once and releases them once, so `[built, released]` counts the sessions begun and ended.
 *
 * @param sync - The watch's sync step; `CatalogSync.layer()` unless a test holds it.
 * @param events - The platform's file events; `FileEvents.layer()` unless a test delivers its own.
 * @returns The services and their counts.
 */
export function countedServices(
  sync: Layer.Layer<CatalogSync, never, SyncServices> = CatalogSync.layer(),
  events: Layer.Layer<FileEvents> = FileEvents.layer()
): CountedServices {
  const counts = { built: 0, disposed: 0 };
  const layer = Layer.mergeAll(
    Layer.provideMerge(sync, projectServices()),
    events,
    Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.sync(() => {
          counts.built += 1;
        }),
        () =>
          Effect.sync(() => {
            counts.disposed += 1;
          })
      )
    )
  );

  return { layer, counts: () => [counts.built, counts.disposed] };
}

// How far each save moves a file's modification time past the one it replaces, in whole seconds. Rolldown's poll
// watcher (content hashing off) reports a file only once its mtime is strictly newer than its baseline, and a
// filesystem stamps mtimes at its own granularity: 1 s on HFS+ and ext3, 2 s on FAT. Two saves inside one interval
// share a stamp, and the second goes unreported; a whole step of 2 s survives the coarsest of them.
const MTIME_STEP_S = 2;

/**
 * Writes `text` to `file`, its modification time set a whole `MTIME_STEP_S` past `than`'s (the file itself by
 * default; the file a temporary one is renamed over, for an atomic save), so the watcher sees the save as newer
 * whatever the filesystem's timestamp granularity. When `than` does not exist, there is no time to pass, and the write
 * keeps its own. A missing `file` is created. An existing one is overwritten in place, never truncated: one write of
 * the whole text at its start, which stamps the clock's time once (a truncate is a stamp of its own), so `text` must
 * be at least as long as the file it overwrites, in bytes, or the save throws. Created or overwritten, the save moves
 * the file's time twice, to the clock's time as it writes, then to `than`'s plus the step, so a poll scan between the
 * two can see two advances, two reports of one save. It is certain to be one advance when `than`'s time is ahead of
 * the clock (a file dated ahead before the watch takes it): the written time is then older than the watcher's
 * baseline, and only the final date is newer.
 *
 * @param project - The project.
 * @param file - The file to write, relative to the root.
 * @param text - Its text, at least as long as `file`'s when it exists.
 * @param than - The file whose modification time the write must pass, relative to the root.
 * @throws When `text` is shorter than the file it overwrites, or the write is short: a test's setup defect.
 */
export function writeNewer(project: Project, file: string, text: string, than: string = file): void {
  const before = statSync(project.path(than), { throwIfNoEntry: false });

  if (statSync(project.path(file), { throwIfNoEntry: false }) === undefined) {
    project.write(file, text);
  } else {
    overwrite(project.path(file), text);
  }

  if (before !== undefined) {
    const time = Math.floor(before.mtimeMs / 1000) + MTIME_STEP_S;
    utimesSync(project.path(file), time, time);
  }
}

// Writes `text` over the existing file at `path` in one write from its start, with no truncate (`r+`), so the save
// stamps the file's time once.
function overwrite(path: string, text: string): void {
  const bytes = Buffer.from(text);
  const fd = openSync(path, "r+");
  try {
    const { size } = fstatSync(fd);

    if (bytes.byteLength < size) {
      throw new Error(
        `writeNewer: ${path} holds ${size} bytes and its new text ${bytes.byteLength}; a shorter text needs a truncate, a second stamp of the file's time`
      );
    }
    const written = writeSync(fd, bytes, 0, bytes.byteLength, 0);

    if (written !== bytes.byteLength) {
      throw new Error(`writeNewer: wrote ${written} of ${bytes.byteLength} bytes to ${path}`);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether a watch build is at rest: its last run has ended, and that run started after every change its watcher had
 * reported, so no reported change waits for a run.
 *
 * @param log - The build's log.
 * @returns Whether it is at rest.
 */
export function quiet(log: WatchLog): boolean {
  return log.settled() && log.runs.at(-1)?.after === log.changes.length;
}

/**
 * Saves `text` to `file` (relative to the root, under every watcher's watch) with `writeNewer`, again each probe
 * interval, until each watcher has reported a change to it since this call began, then waits until every build is at
 * rest (`quiet`). Each probe looks for the reports before it saves, so the probe that sees them saves no more; at rest,
 * each build's last run started after every change its watcher had reported by then. A save repeats because Rolldown
 * registers the files a run's scan found before it renders, and its poll watcher takes their baseline on a later scan,
 * with no event for it; a change made before that baseline is never reported: under load, 9 of 20 configs created
 * after a run's END were never reported (the probe in `.ref`), and one created just after another reported change was
 * missed by the rebuild that change started. A save after the baseline is reported, whatever the timing.
 *
 * @param project - The project.
 * @param builds - The watchers that must report it.
 * @param file - The file, relative to the root, as the watchers report it.
 * @param text - Its text.
 */
export async function untilReported(
  project: Project,
  builds: ReadonlyArray<WatchLog>,
  file: string,
  text: string
): Promise<void> {
  const marks = builds.map((log) => ({ log, from: log.changes.length }));
  await expect
    .poll(
      () => {
        if (marks.every(({ log, from }) => log.changes.slice(from).includes(file))) {
          return true;
        }
        writeNewer(project, file, text);

        return false;
      },
      { ...project.guard(), interval: PROBE_INTERVAL_MS }
    )
    .toBe(true);
  await expect.poll(() => builds.every((log) => quiet(log)), project.guard()).toBe(true);
}

/**
 * Writes a component declaring `message` to `file`, again each probe interval, until a sync adds the message to the
 * PO: the save lands on a live watch whatever its timing. fs.watch has no ready signal, and a recursive watch misses an
 * edit made before its stream starts (seen under load).
 *
 * @param project - The project.
 * @param file - The source, relative to the root.
 * @param message - The message it declares.
 * @param catalog - The PO, relative to the root.
 */
export async function untilSynced(
  project: Project,
  file: string,
  message: string,
  catalog = "messages/nb.po"
): Promise<void> {
  await expect
    .poll(
      () => {
        project.write(file, component(message));

        return project.read(catalog);
      },
      { ...project.guard(), interval: PROBE_INTERVAL_MS }
    )
    .toContain(`msgid ${JSON.stringify(message)}`);
}
