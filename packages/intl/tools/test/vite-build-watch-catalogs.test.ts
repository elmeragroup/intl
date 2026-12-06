import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildEnvironmentOptions, Plugin } from "vite";
import { describe, expect } from "vitest";

import { intlCatalogs } from "../src/vite";
import type { Project } from "./project-fixture";
import {
  canonicalPath,
  directories,
  FSEVENTS,
  linkCatalog,
  linkedBesideOutput,
  linkedOnly,
  PO,
  pollingOptions,
  recording,
} from "./vite-build-watch-project";
import type { WatchLog } from "./vite-project";
import {
  BUILD_WATCH,
  CONFIG,
  importBundle,
  it,
  quiet,
  untilReported,
  watchBuild,
  writeNewer,
} from "./vite-project";

// intlCatalogs(), with each path its load hook passes to `addWatchFile` recorded (`recording`).
function recordLoadWatchFiles() {
  const watched = new Set<string>();
  const plugin = intlCatalogs();
  const { load: hook } = plugin;
  const load = hook === undefined || !("handler" in hook) ? hook : hook.handler;

  return {
    plugin: {
      ...plugin,
      load(id, options) {
        return load?.call(recording(this, watched), id, options);
      },
    } satisfies Plugin,
    watched,
  };
}

// The bundle `catalogWatch`'s build writes under `dist`, named here rather than by Vite's library default, which
// follows the nearest package.json (its name, and its type for the extension).
const BUNDLE = "main.mjs";

// The catalog the watch build's bundle exports (`C`, the re-exported PO import), as JSON.
async function emittedCatalog(project: Project): Promise<string> {
  return JSON.stringify((await importBundle(project.path(`dist/${BUNDLE}`))).get("C"));
}

// Waits, under the project's hang guard, until the emitted bundle's catalog holds `text`. A build at rest (`quiet`) can
// still have a run queued (Rolldown ends a run before it drains the changes reported meanwhile), and a run empties
// `dist` before it writes the bundle, so the bundle is read until it holds the text. A failed import (no bundle yet)
// is retried as a miss: `expect.poll` retries a callback that rejects and, at the hang guard, fails with its last
// error (vitest 5.0.5, `createExpectPoll`), so a bundle that never imports names its own failure. A run compiles the
// PO as it is when the run loads it, so the text appears once any run that started after its save has written the
// bundle, whichever report started that run.
async function untilEmitted(project: Project, text: string): Promise<void> {
  await expect.poll(() => emittedCatalog(project), project.guard()).toContain(text);
}

// Whether this process is denied the read of a file with no read permission: not as root, which reads any file.
function readsDenied(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "elmera-intl-read-probe-"));
  try {
    const probe = join(dir, "probe");
    writeFileSync(probe, "");
    chmodSync(probe, 0o000);
    try {
      readFileSync(probe);

      return false;
    } catch {
      return true;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// How far ahead of its own modification time a PO is dated before a watch build takes it: an hour, past the test's
// timeout with every 2 s step a save adds, so no write's own time (the clock's) reaches it while the test runs.
const SEED_AHEAD_S = 3600;

// A `vite build --watch` with `catalogs` (`intlCatalogs()`) alone (and `more` plugins after it), on `watch` and
// `build`, of an entry that re-exports the PO import `specifier`, once its first run has ended. One bundle, so one poll
// watcher: without `sharedConfigBuild`, Vite 8.3.4's builder resolves the inline config again for each environment
// (`createBuilder`), and that resolution doubles `build.lib.formats` to `["es", "es"]`, so Rolldown runs two identical
// tasks, each on a poll watcher of its own that reports each save once, at its own time: a report of one save could
// then land after the next save's mark. `@messages` is an alias of the catalog directory under the canonical root, as
// Vite resolves the root, so its imports name the paths the watcher reports.
async function catalogWatch(
  project: Project,
  specifier: string,
  {
    watch = BUILD_WATCH,
    catalogs = intlCatalogs(),
    more = [],
    build = {},
  }: {
    watch?: BuildEnvironmentOptions["watch"];
    catalogs?: Plugin;
    more?: ReadonlyArray<Plugin>;
    build?: BuildEnvironmentOptions;
  } = {}
): Promise<WatchLog> {
  project.write("src/page.tsx", `export { default as C } from ${JSON.stringify(specifier)};\n`);
  const builds = await watchBuild(
    project,
    {
      plugins: [catalogs, ...more],
      builder: { sharedConfigBuild: true },
      resolve: { alias: { "@messages": canonicalPath(project, "messages") } },
    },
    watch,
    {
      lib: { entry: "src/main.ts", formats: ["es"], fileName: () => BUNDLE },
      ...build,
    }
  );
  const [log] = builds;

  if (log === undefined || builds.length > 1) {
    throw new Error(`expected one environment's watch build, got ${builds.length}`);
  }
  await expect.poll(() => quiet(log), project.guard()).toBe(true);

  return log;
}

// The PO with `text` as the msgid of "Hello", with an argument: the English catalog (`?source`) is the msgids, and a
// msgid that renders as its own source is left out of it.
function withMsgid(po: string, text: string): string {
  return po.replace('msgid "Hello"', `msgid ${JSON.stringify(`${text} {name}`)}`);
}

// The PO with `text` as the translation of "Hello": the `nb` catalog holds it.
function translated(po: string, text: string): string {
  return po.replace('msgstr "Hei"', `msgstr ${JSON.stringify(text)}`);
}

// Each PO import a build watch re-exports, and the PO with `text` as the message of "Hello" its catalog holds.
const IMPORTS = [
  { specifier: "../messages/nb.po", edit: translated },
  { specifier: "../messages/nb.po?source", edit: withMsgid },
];

// The configured catalog path as a link to a PO elsewhere in the project (#188), and the file an in-place save through
// it writes, as the watcher reports it: the link's target.
const LINKED = {
  path: "a linked catalog path",
  prepare: (project: Project) => {
    linkCatalog(project);
  },
  target: "shared/nb.po",
};

// Each import of each catalog path a save test builds: the PO itself, the link to it, and the link imported through
// the `@messages` alias `catalogWatch` declares, which Vite substitutes before any plugin resolves the import.
const SAVES = [
  ...IMPORTS.map((imported) => ({
    ...imported,
    path: "a catalog path",
    prepare: (_project: Project) => undefined,
    target: PO,
  })),
  ...IMPORTS.map((imported) => ({ ...imported, ...LINKED })),
  { specifier: "@messages/nb.po", edit: translated, ...LINKED },
];

// Unit under test: the `*.po` hooks of `intlCatalogs()` alone (as a Vitest config or a development build uses it) in
// `vite build --watch` (#166, #188): its watch of the imported PO, and of the catalog path a linked PO is imported
// through. Oracle, by hand: the text each save writes to the PO, whose message (a translation for the `nb` import, a
// msgid for `?source`) the compiled catalog holds verbatim, so the bundle holds it once a run compiled that save
// (`untilEmitted`). Only the PO changes, so only a watch on it rebuilds: without one (main's plugin before #166), the
// watcher never reports the PO and no run writes the text, so each save test goes red at its hang guard, at its first
// wait for the PO's report. Through a link, the save by rename replaces the link and leaves its target as it was: with
// the import's module at the target (main's plugin before #188), the watcher never reports the catalog path, and that
// test goes red at the rename's wait. The last test is the watch's other side: a PO the build itself rewrites is never
// watched.
describe("intlCatalogs() vite build watch", { timeout: 15_000 }, () => {
  it.for(SAVES)(
    "rebuilds $specifier through $path on an in-place save, a save by rename and a save after it",
    async ({ specifier, edit, prepare, target }, { project }) => {
      const po = project.read(PO);
      prepare(project);
      // Dated ahead of the clock before the watch takes its baseline (through a link, its target), so each save below
      // is one advance of the file it writes: the poll watcher reports a file only when a scan finds its modification
      // time newer than the last scan's (rolldown-notify 11.0.0, src/poll.rs:287-296 and 493-504; content comparison
      // is off), and every save is `writeNewer`'s, whose one write stamps the clock's time, older than the PO's, and
      // whose `utimesSync` then dates it 2 s past it. A scan between the two lowers the baseline without a report, and
      // the final date is newer either way: one advance. One write, because an in-place save never truncates (a
      // truncate stamps the time too, and a scan between it and the write would see the write's time as an advance):
      // each edit's text below is longer than the one it overwrites, as `writeNewer` requires. The save by rename
      // writes a new file.
      const seeded = Math.floor(statSync(project.path(PO)).mtimeMs / 1000) + SEED_AHEAD_S;
      utimesSync(project.path(PO), seeded, seeded);
      const log = await catalogWatch(project, specifier);
      expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");
      const entry = project.read("src/main.ts");

      // Each edit saved exactly once, after the previous edit's text reached the bundle and the build came to rest.
      // Before each mark, the entry, not the PO, is saved as it is until the watcher reports it: a poll watcher reports
      // every change it has seen by the time it reports a later one, so no report of the previous save lands after the
      // mark (through a link, one save can be reported at both of its watched paths), and a report of the entry proves
      // the PO's watch is live. At rolldown 1.2.19, the first run's scan collects the modules it read from disk
      // (crates/rolldown/src/module_loader/module_task.rs:266-269) and each load hook's `addWatchFile`
      // (crates/rolldown_plugin/src/plugin_context/native_plugin_context.rs:205-206) into one set, registered after the
      // scan in one call (crates/rolldown_watcher/src/watch_task.rs:113-119) and one commit
      // (crates/rolldown_fs_watcher/src/watcher.rs:58-70), which the poll watcher adds as one batch and takes the
      // baseline of on its next scan (rolldown-notify 11.0.0, src/poll.rs:243-257 and 729-731). The entry and the PO
      // share that scan, so the entry's report comes from a later one. The report of the file the save wrote is
      // awaited first, and with no other save of it, it is this save's, so a watch that misses the save fails there;
      // the bundle's text is then the oracle that a run compiled it.
      const rebuildsOn = async (text: string, reported: string, save: (contents: string) => void) => {
        await untilReported(project, [log], "src/main.ts", entry);
        const from = log.changes.length;
        save(edit(po, text));
        await expect.poll(() => log.changes.slice(from).includes(reported), project.guard()).toBe(true);
        await untilEmitted(project, text);
        await expect.poll(() => quiet(log), project.guard()).toBe(true);
      };
      const inPlace = (contents: string) => {
        writeNewer(project, PO, contents);
      };
      // Through a link, the save writes the link's target (#176's case).
      await rebuildsOn("Edited in place", target, inPlace);
      // An editor's atomic save: the text written to a temporary file, renamed over the PO (over the link, which it
      // replaces, the target left as it was).
      await rebuildsOn("Edited by rename", PO, (contents) => {
        writeNewer(project, `${PO}.next`, contents, PO);
        renameSync(project.path(`${PO}.next`), project.path(PO));
      });
      // The PO is now another file at the same path.
      await rebuildsOn("Edited after the rename", PO, inPlace);
    }
  );

  // Unit under test: which file the hook keeps as a linked catalog's module: the link's path only where Vite's result is
  // the file proven to be it. Oracle, by hand: a resolver that picks `sv.po` for the linked `nb.po`'s specifier from the
  // second run on, so that run's bundle holds the Swedish translation. With the link's path kept as the id once proven,
  // whatever Vite resolves after, the bundle keeps the Norwegian one, and the test goes red at its wait for "Hejsan".
  it("keeps the catalog a resolver picks on a later run for a linked catalog's specifier", async ({
    project,
  }) => {
    const po = linkCatalog(project);
    project.write("messages/sv.po", translated(po, "Hejsan"));
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales: ["nb", "sv"] }));
    let swedish = false;
    const pick: Plugin = {
      name: "pick-swedish",
      enforce: "pre",
      resolveId(source) {
        return swedish && source === "../messages/nb.po" ? canonicalPath(project, "messages/sv.po") : null;
      },
    };
    const log = await catalogWatch(project, "../messages/nb.po", { more: [pick] });
    await untilEmitted(project, "Hei");

    swedish = true;
    await untilReported(project, [log], "src/main.ts", project.read("src/main.ts"));
    await untilEmitted(project, "Hejsan");
  });

  // The same, for a request never proven: a new import, that a resolver sends to the link's old target once a rename
  // over the link has replaced it, by then the `sv` catalog (`messages/sv.po` links to it): the specifier with a new
  // query (`../messages/nb.po?previous`), or the very specifier the first run proved, imported by `import()` where it
  // was re-exported statically, a request apart only in its kind. Oracle, by hand: that target still holds "Hei", the
  // link's own path "Ny etter lagring", so the bundle holds "Hei" once a run compiled the new import from the
  // resolver's file. With the proof kept per link path, whatever the request, or per request without its kind, the
  // target the first run proved the link to be is taken for the link again, the bundle holds the Norwegian text, and
  // the test goes red at its last wait.
  it.for([
    {
      request: "a new query",
      picks: (source: string) => source === "../messages/nb.po?previous",
      page: 'export { default as C } from "../messages/nb.po?previous";\n',
    },
    {
      request: "a new import kind",
      picks: (source: string, kind: string | undefined) =>
        source === "../messages/nb.po" && kind === "dynamic-import",
      page: 'export const C = (await import("../messages/nb.po")).default;\n',
    },
  ])(
    "keeps the catalog a resolver picks for $request to a linked catalog's old target",
    async ({ picks, page }, { project }) => {
      const po = linkCatalog(project);
      const pick: Plugin = {
        name: "pick-previous",
        enforce: "pre",
        resolveId(source, _importer, { kind }) {
          return picks(source, kind) ? canonicalPath(project, "shared/nb.po") : null;
        },
      };
      const log = await catalogWatch(project, "../messages/nb.po", { more: [pick] });
      await untilEmitted(project, "Hei");

      await untilReported(project, [log], "src/main.ts", project.read("src/main.ts"));
      const from = log.changes.length;
      writeNewer(project, `${PO}.next`, translated(po, "Ny etter lagring"), PO);
      renameSync(project.path(`${PO}.next`), project.path(PO));
      await expect.poll(() => log.changes.slice(from).includes(PO), project.guard()).toBe(true);
      await untilEmitted(project, "Ny etter lagring");

      symlinkSync("../shared/nb.po", project.path("messages/sv.po"));
      project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales: ["nb", "sv"] }));
      await untilReported(project, [log], "src/page.tsx", page);
      await untilEmitted(project, "Hei");
    }
  );

  // The same new import kind with no resolver of its own: Vite's, asked for it in a run after the rename, still gives
  // the link's old target (its cache of the path is cleared on a created or deleted file, not a changed one), by then a
  // PO no configured catalog is, which would fail the import. Oracle, by hand: the link's own path holds "Ny etter
  // lagring" and is the configured `nb` catalog, so the run the `import()` starts passes and its bundle holds that
  // text. With the old target kept for a request never proven (the plugin with the request's kind in its proof alone),
  // that run fails with "shared/nb.po is not a configured catalog", and the test goes red at its outcome.
  it("rebuilds a linked catalog path imported by import() after a rename over the link", async ({
    project,
  }) => {
    const po = linkCatalog(project);
    const log = await catalogWatch(project, "../messages/nb.po");
    await untilEmitted(project, "Hei");

    await untilReported(project, [log], "src/main.ts", project.read("src/main.ts"));
    const from = log.changes.length;
    writeNewer(project, `${PO}.next`, translated(po, "Ny etter lagring"), PO);
    renameSync(project.path(`${PO}.next`), project.path(PO));
    await expect.poll(() => log.changes.slice(from).includes(PO), project.guard()).toBe(true);
    await untilEmitted(project, "Ny etter lagring");

    await untilReported(
      project,
      [log],
      "src/page.tsx",
      'export const C = (await import("../messages/nb.po")).default;\n'
    );
    expect(log.outcomes.at(-1)).toBe("BUNDLE_END");
    expect(await emittedCatalog(project)).toContain("Ny etter lagring");
  });

  // A link to a file that is no PO keeps Vite's result: `messages/nb.po -> ../shared/nb.pot` imported `?raw` is the
  // template's text, as in a one-shot build. Oracle, by hand: the text holds the template's `msgid "Hello"`, which no
  // compiled catalog does (it keys messages by hash). With the link's path kept as the id, the catalog loader compiles it
  // as `nb.po`, and the test goes red at its wait.
  it("keeps ?raw of a linked catalog path whose target is no PO as Vite's text", async ({ project }) => {
    project.write("shared/nb.pot", project.read(PO));
    rmSync(project.path(PO));
    symlinkSync("../shared/nb.pot", project.path(PO));
    await catalogWatch(project, "../messages/nb.po?raw");
    await untilEmitted(project, String.raw`msgid \"Hello\"`);
  });

  // Oracle, also: an unclosed argument is no ICU message, so the PO does not compile until the save repairs it. A
  // `?source` id names no file, so only the hook's registration on failure rebuilds it (Rolldown watches a failed load
  // of a plain PO path itself, so that import goes red on no regression of the hook).
  it("rebuilds a ?source import that failed to compile on a PO-only repair", async ({ project }) => {
    const po = project.read(PO);
    project.write(PO, withMsgid(po, "Broken {"));
    const log = await catalogWatch(project, "../messages/nb.po?source");
    expect(log.runs.at(-1)?.outcomes.at(-1)).toMatch(/catalog does not compile/u);

    await untilReported(project, [log], PO, withMsgid(po, "Repaired"));
    await untilEmitted(project, "Repaired");
  });

  // Oracle, also: a file its reader may not read fails the read (EACCES), so the compile throws at its read of the PO,
  // and only a watch registered before the compile sees the save that restores it (a `?source` id names no file).
  // Staged by permissions, the one way a PO the bundler resolved cannot be read (a directory or a missing file does not
  // resolve), so skipped where they deny no read (root reads any file).
  it.skipIf(!readsDenied())(
    "rebuilds a ?source import whose PO was unreadable once a PO-only save restores it",
    async ({ project }) => {
      const po = project.read(PO);
      chmodSync(project.path(PO), 0o000);
      const log = await catalogWatch(project, "../messages/nb.po?source");
      expect(log.runs.at(-1)?.outcomes.at(-1)).toMatch(/EACCES/u);

      chmodSync(project.path(PO), 0o644);
      await untilReported(project, [log], PO, withMsgid(po, "Readable again"));
      await untilEmitted(project, "Readable again");
    }
  );

  // Unit under test: the hook's exclusion from its watch of an imported PO under an output directory, which every run
  // rewrites: here the catalogs are configured in `dist`, and Vite copies `public` there (at vite 8.3.4, each run after
  // a reported change empties `build.outDir` and copies `publicDir` into it, `prepareOutDirPlugin`). Oracle: Rolldown's
  // poll watcher reports each change to a file the build watches, and a change it reports starts a run, so a watched
  // copy rebuilds itself in a loop. Idle, as for a bundle: the entry is saved as it is until reported, twice: the second
  // run copied the PO after the first report (by when every watch registered at the first run has its baseline) and
  // before the second save, and a poll watcher reports every change it has seen by the time it reports a later one.
  // Every reported change is the entry, and the copy, dated to the epoch at rest, was rewritten since.
  it("does not rebuild itself on an imported PO that each run copies into its output directory", async ({
    project,
  }) => {
    const po = project.read(PO);
    const copy = "dist/messages/nb.po";
    project.write("public/messages/nb.po", po);
    // The first run loads the PO before it empties `dist`.
    project.write(copy, po);
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, catalogs: "dist/messages/{locale}.po" }));
    const log = await catalogWatch(project, `../${copy}`);
    expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");
    utimesSync(project.path(copy), 0, 0);
    const entry = project.read("src/main.ts");
    await untilReported(project, [log], "src/main.ts", entry);
    await untilReported(project, [log], "src/main.ts", entry);

    expect({
      outcomes: log.runs.map((run) => run.outcomes.at(-1)),
      changes: log.changes.filter((change) => change !== "src/main.ts"),
      rewritten: statSync(project.path(copy)).mtimeMs > 0,
    }).toEqual({ outcomes: log.runs.map(() => "BUNDLE_END"), changes: [], rewritten: true });
  });

  // The same, with the catalog configured where it lies and linked to the copy in `dist` (`messages/nb.po ->
  // ../dist/messages/nb.po`): the link's own path is kept out of the watch too, as a watch of a link observes its
  // target (the poll watcher stats through it), and so is the module's id, Vite's `dist` path. Oracle and idle as
  // above. With the link's path watched or kept as the id, as the link itself lies in no output, the copy is reported
  // at the link's path after every run, and the test goes red on it among the changes.
  it("does not rebuild itself on a linked catalog path whose target each run copies into its output directory", async ({
    project,
  }) => {
    const po = project.read(PO);
    project.write("public/messages/nb.po", po);
    project.write("dist/messages/nb.po", po);
    rmSync(project.path(PO));
    symlinkSync("../dist/messages/nb.po", project.path(PO));
    const log = await catalogWatch(project, "../messages/nb.po");
    expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");
    const entry = project.read("src/main.ts");
    await untilReported(project, [log], "src/main.ts", entry);
    await untilReported(project, [log], "src/main.ts", entry);

    expect({
      outcomes: log.runs.map((run) => run.outcomes.at(-1)),
      changes: log.changes.filter((change) => change !== "src/main.ts"),
    }).toEqual({ outcomes: log.runs.map(() => "BUNDLE_END"), changes: [] });
  });
});

// What the catalog plugin's load registers in the first run of a `vite build --watch` on `watch` and `build`, with
// `more` plugins after it (`catalogWatch`), of an entry that imports the configured catalog by a relative path.
async function loadRegistrations(
  project: Project,
  watch: BuildEnvironmentOptions["watch"],
  build: BuildEnvironmentOptions,
  more: ReadonlyArray<Plugin>
): Promise<ReadonlySet<string>> {
  const { plugin, watched } = recordLoadWatchFiles();
  const log = await catalogWatch(project, "../messages/nb.po", { watch, catalogs: plugin, more, build });
  expect(log.outcomes.at(-1)).toBe("BUNDLE_END");

  return watched;
}

// Unit under test: what the catalog plugin's load registers for the PO an entry imports through a configured catalog
// path that is a link (#188; `resolveId` keeps it at the link's path): the directory holding the link only for the
// native watcher on macOS, which watches a link at its target and so reports a rename over it only through its
// directory; not on the poll watcher, which stats the link's own path, nor on Linux's inotify, which watches each
// registered path's directory already, nor where a plugin's Rolldown `options` hook turns polling on after Vite
// resolved the build's watch (Rolldown polls on the options its hooks return), nor where the directory holds an output
// directory at its configured path, which a row's build options reach the build with. Asserted on what the hook passes
// to `addWatchFile` in the first run (`recording`), with no wait on an event, as the check's registration
// (`vite-build-watch.test.ts`), whose table holds the rows that tell the directory's cases apart. Oracle, by hand: the
// directories each row's project holds, and the platform it runs on. With no directory registered (the plugin before
// this registration), the macOS row on the default watcher goes red; with it registered whatever the watcher, the poll
// rows go red everywhere and the default one on Linux; with the watcher read from Vite's resolved config, the row of
// the plugin's polling, and with the outputs matched at their real paths alone or a row's build options left out, the
// row of the output beside the link, both on macOS.
describe("build watch registration of a linked catalog's directory", { timeout: 15_000 }, () => {
  const holding = (project: Project) => (FSEVENTS ? [canonicalPath(project, "messages")] : []);
  const none = (_project: Project): Array<string> => [];

  it.for([
    {
      catalog: "a linked catalog path",
      hook: "the catalog load",
      registers: "its directory on macOS alone",
      watcher: "the default watcher",
      watch: {},
      prepare: linkedOnly,
      expected: holding,
    },
    {
      catalog: "a linked catalog path",
      hook: "the catalog load",
      registers: "no directory",
      watcher: "the poll watcher",
      watch: BUILD_WATCH,
      prepare: linkedOnly,
      expected: none,
    },
    {
      catalog: "a linked catalog path",
      hook: "the catalog load",
      registers: "no directory",
      watcher: "the poll watcher of an options hook",
      watch: {},
      more: [pollingOptions()],
      prepare: linkedOnly,
      expected: none,
    },
    {
      catalog: "a linked catalog path beside the output directory configured through a link",
      hook: "the catalog load",
      registers: "no directory",
      watcher: "the default watcher",
      watch: {},
      prepare: linkedBesideOutput,
      expected: none,
    },
  ])(
    "registers $registers for $catalog from $hook, on $watcher",
    async ({ watch, more = [], prepare, expected }, { project }) => {
      const build = prepare(project);
      const registered = await loadRegistrations(project, watch, build, more);

      expect(directories(registered).toSorted()).toEqual(expected(project).toSorted());
    }
  );
});
