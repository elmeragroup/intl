import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildEnvironmentOptions, Plugin, Rolldown } from "vite";
import { build as viteBuild } from "vite";
import { describe, expect } from "vitest";

import { intl, intlCatalogs } from "../src/vite";
import type { Project } from "./project-fixture";
import type { WatchLog } from "./vite-project";
import {
  BUILD_WATCH,
  component,
  CONFIG,
  extract,
  extractAndTranslate,
  importBundle,
  it,
  moneyFormats,
  outsideRoot,
  quiet,
  untilReported,
  useMoneyFormats,
  viteConfig,
  watchBuild,
  writeNewer,
} from "./vite-project";

// A source the extractor rejects: a call to `t` with a key it cannot read (ExtractFailed).
const BROKEN = `import { useT } from "@elmeragroup/intl/react";\nexport const C = () => {\n  const t = useT();\n  const key = "Hello";\n  return t(key);\n};\n`;
// BROKEN repaired: `t` called with the message itself, which the catalog translates. No shorter than BROKEN, so
// `writeNewer` can save it over BROKEN in place.
const REPAIRED = BROKEN.replace("return t(key);", 'return t("Hello");');

// The PO every catalog import below compiles, as the watcher reports it.
const PO = "messages/nb.po";

// The configured catalog path as a link to a PO elsewhere in the project (#188): `messages/nb.po -> ../shared/nb.po`.
// Returns the PO's text.
function linkCatalog(project: Project): string {
  const po = project.read(PO);
  project.write("shared/nb.po", po);
  rmSync(project.path(PO));
  symlinkSync("../shared/nb.po", project.path(PO));

  return po;
}

// `relative` under the project's canonical root: Vite resolves its root through links, so the check's sources are
// joined to it.
function canonicalPath(project: Project, relative: string): string {
  return join(realpathSync(project.root), relative);
}

// A hook's `context`, with each path passed to its `addWatchFile` recorded in `watched` as the call goes on to the real
// context.
function recording<Context extends { addWatchFile: (id: string) => void }>(
  context: Context,
  watched: Set<string>
): Context {
  const forward = context.addWatchFile.bind(context);

  // SAFETY: Object.create types its result `any`. The object inherits every member of the hook's context and overrides
  // only addWatchFile, which records the path and forwards the call.
  return Object.create(context, {
    addWatchFile: {
      value: (id: string) => {
        watched.add(id);
        forward(id);
      },
    },
  }) as Context;
}

// intl()'s plugins, with each path its check plugin's buildStart passes to `addWatchFile` recorded (`recording`).
function recordWatchFiles() {
  const watched = new Set<string>();
  const plugins = intl().map((plugin): Plugin => {
    const { buildStart: hook } = plugin;

    if (plugin.name !== "elmera-intl:check" || hook === undefined) {
      return plugin;
    }
    const buildStart = "handler" in hook ? hook.handler : hook;

    return {
      ...plugin,
      buildStart(options) {
        return buildStart.call(recording(this, watched), options);
      },
    };
  });

  return { plugins, watched };
}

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

// An inert entry (no message) and, in each of `dirs`, its bundle as a build writes it, with the config's `include`
// extended to the bundles: what the plugin must watch (the entry), and must not (each bundle, as the root spells it and
// canonical).
function withBundles(project: Project, dirs: ReadonlyArray<string>) {
  const inert = "export const answer = 42;\n";
  project.write("src/inert.ts", inert);
  dirs.forEach((dir) => {
    project.write(`${dir}/main.js`, inert);
  });
  project.write(
    "elmera-intl.json",
    JSON.stringify({ ...CONFIG, include: [...CONFIG.include, ...dirs.map((dir) => `${dir}/**/*.js`)] })
  );

  return {
    watched: [canonicalPath(project, "src/inert.ts")],
    unwatched: dirs.flatMap((dir) => [
      project.path(`${dir}/main.js`),
      canonicalPath(project, `${dir}/main.js`),
    ]),
  };
}

// A library build of the inert entry into `output`'s directories, each bundle `main.js`.
function bundleBuild(
  output: (project: Project) => Rolldown.OutputOptions | Array<Rolldown.OutputOptions>
): (project: Project) => BuildEnvironmentOptions {
  return (project) => ({
    lib: { entry: "src/inert.ts", formats: ["es"], fileName: () => "main.js" },
    // Each output written over the bundle already there, unemptied, so every check reads the bundles the config's
    // `include` names.
    emptyOutDir: false,
    rolldownOptions: { external: [/^@elmeragroup\/intl/u, /^react/u], output: output(project) },
  });
}

// Unit under test: the intl() build plugin in `vite build --watch`. Oracle: the check's problem codes, Intl's currency
// rules and Rolldown's poll watcher, which reports a change only to a file the build watches.
describe("intl() vite build watch", { timeout: 15_000 }, () => {
  it("checks the catalogs again after a watch rebuild, and rebuilds on a catalog-only repair", async ({
    project,
  }) => {
    const [{ outcomes } = { outcomes: [] }] = await watchBuild(project);
    await expect.poll(() => outcomes, project.guard()).toContain("BUNDLE_END");
    project.write("src/page.tsx", component("Untranslated"));
    await expect.poll(() => outcomes.at(-1), project.guard()).toContain("CatalogOutOfSync");

    // The repair touches only the catalog: extract, then translate.
    await extract(project);
    project.write(
      "messages/nb.po",
      project
        .read("messages/nb.po")
        .replace(`msgid "Untranslated"\nmsgstr ""`, `msgid "Untranslated"\nmsgstr "Uoversatt"`)
    );
    await expect.poll(() => outcomes.at(-1), project.guard()).toBe("BUNDLE_END");
  });

  // The same repair saved as an editor saves it, by rename over a configured catalog path that is a link (#188):
  // `messages/nb.po -> ../shared/nb.po`, a catalog no module imports, so only the check's own watch of its inputs can
  // rebuild on it. Oracle, also: the check's problem codes. Staged before the watch starts: an untranslated message,
  // extracted through the link (the link stays), so the first run fails on it alone. The watch is proven live by an
  // unchanged source the check read, saved until reported (`untilReported`): the poll watcher reports no save made
  // before it takes its baseline, on a scan after the first run's END (rolldown 1.2.19,
  // crates/rolldown_fs_watcher/src/watcher.rs:58-70), and the source shares its registration with the catalog's, so
  // the catalog is watched too. The repair then replaces the link with a file of its own, leaving the link's target as
  // it was, and is saved once: its report at the link's path is awaited first, so no later run started by anything
  // else can pass for it, then the run it starts passes. With a watch of the link's target alone (main's plugin before
  // #188), the test goes red at the report's wait. The native watcher on macOS sees the rename only through the link's
  // directory, whose registration the last block of this file asserts.
  it("rebuilds on a catalog-only repair saved by rename over a linked catalog path", async ({ project }) => {
    linkCatalog(project);
    project.write("src/page.tsx", component("Untranslated"));
    await extract(project);
    const [log] = await watchBuild(project);
    expect(log).toBeDefined();
    if (log === undefined) {
      return;
    }
    await expect.poll(() => quiet(log), project.guard()).toBe(true);
    expect(log.outcomes.at(-1)).toMatch(/TranslationMissing/u);
    await untilReported(project, [log], "src/page.tsx", project.read("src/page.tsx"));
    expect(log.outcomes.at(-1)).toMatch(/TranslationMissing/u);

    const repaired = project
      .read(PO)
      .replace(`msgid "Untranslated"\nmsgstr ""`, `msgid "Untranslated"\nmsgstr "Uoversatt"`);
    const from = log.changes.length;
    writeNewer(project, `${PO}.next`, repaired, PO);
    renameSync(project.path(`${PO}.next`), project.path(PO));
    await expect.poll(() => log.changes.slice(from).includes(PO), project.guard()).toBe(true);
    await expect.poll(() => log.outcomes.at(-1), project.guard()).toBe("BUNDLE_END");
  });

  // Unit under test: the check's watch of a configured catalog path in an output directory, each of its paths apart.
  // Oracle, also: the check's problem codes; by hand, the PO the link names lies outside every output, so a save to it
  // is a repair no build rewrites. The configured `dist/messages/nb.po` links to `messages/nb.po` (`emptyOutDir: false`
  // keeps the link); the save writes the PO itself. With the link's two paths dropped together, as its own path lies in
  // `dist`, nothing watches the PO, and the test goes red at the save's report.
  it("rebuilds on a repair of the catalog a configured path in an output directory links to", async ({
    project,
  }) => {
    const po = project.read(PO);
    project.write(PO, po.replace('msgstr "Hei"', 'msgstr ""'));
    project.write("dist/messages/.keep", "");
    symlinkSync("../../messages/nb.po", project.path("dist/messages/nb.po"));
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, catalogs: "dist/messages/{locale}.po" }));
    const [log] = await watchBuild(project, {}, BUILD_WATCH, { emptyOutDir: false });
    expect(log).toBeDefined();
    if (log === undefined) {
      return;
    }
    await expect.poll(() => quiet(log), project.guard()).toBe(true);
    expect(log.outcomes.at(-1)).toMatch(/TranslationMissing/u);
    await untilReported(project, [log], "src/page.tsx", project.read("src/page.tsx"));

    const from = log.changes.length;
    writeNewer(project, PO, po);
    await expect.poll(() => log.changes.slice(from).includes(PO), project.guard()).toBe(true);
    await expect.poll(() => log.outcomes.at(-1), project.guard()).toBe("BUNDLE_END");
  });

  // Oracle: Intl rejects the currency "NOKK". The edit touches only the formats module.
  it("checks the catalogs with the edited formats module after a watch rebuild", async ({ project }) => {
    await useMoneyFormats(project, "NOK");
    const [{ outcomes } = { outcomes: [] }] = await watchBuild(project);
    await expect.poll(() => outcomes, project.guard()).toContain("BUNDLE_END");

    project.write("intl-formats.ts", moneyFormats("NOKK"));
    await expect.poll(() => outcomes.at(-1), project.guard()).toMatch(/Invalid currency code : NOKK/u);
  });

  // Unit under test: the build plugin's exclude of every environment's output from its watch. Oracle: Rolldown's poll
  // watcher reports each change it sees, and a change it reports starts a rebuild: a watch that covers an output
  // reports that output's write, and rebuilds on it, in a loop. The watch covers the project root, where every
  // environment writes its output (the config is missing, so its nearest existing ancestor is watched), a custom
  // `build.rolldownOptions.output.dir` included.
  it.for([
    { environments: "one environment", names: ["client"], extra: {}, build: () => ({}) },
    {
      // Its bundle outside `build.outDir`: only the exclusion of every output directory keeps the root's watch off it.
      environments: "one environment into a custom output directory",
      names: ["client"],
      extra: {},
      build: (project: Project): BuildEnvironmentOptions => ({
        rolldownOptions: {
          external: [/^@elmeragroup\/intl/u, /^react/u],
          output: { dir: project.path("out") },
        },
      }),
    },
    {
      environments: "client and SSR",
      names: ["client", "ssr"],
      // Each environment its own watch options (as when set per environment), so neither inherits the other's
      // exclude through a shared object.
      extra: {
        builder: {},
        environments: {
          client: { build: { outDir: "dist/client", watch: BUILD_WATCH } },
          ssr: { build: { outDir: "dist/server", watch: BUILD_WATCH } },
        },
      },
      build: () => ({}),
    },
  ])(
    "rebuilds $environments when a missing config is created, then stays idle",
    async ({ names, extra, build }, { project }) => {
      const config = project.read("elmera-intl.json");
      rmSync(project.path("elmera-intl.json"));
      const builds = await watchBuild(project, extra, BUILD_WATCH, build(project));
      // Every environment builds, each on its own watcher, so every assertion below holds for each of them.
      expect(builds.map(({ name }) => name)).toEqual(names);
      const last = () => builds.map(({ outcomes }) => outcomes.at(-1));
      await expect
        .poll(() => last().map((outcome) => outcome?.includes("elmera-intl.json")), project.guard())
        .toEqual(builds.map(() => true));

      // Created, then rewritten until each watcher reports it: the root's watch (its nearest existing ancestor) is
      // the only one that can see it, so a report means the plugin watched the ancestor.
      // At rest, each build's last run started after the config's report, and every save wrote the same config, so
      // that run read it.
      await untilReported(project, builds, "elmera-intl.json", config);
      expect(last()).toEqual(builds.map(() => "BUNDLE_END"));

      // Idle: the repaired build's outputs are written before the entry below is touched, and a poll watcher reports
      // every change it has seen by the time it reports a later one, so once each watcher has reported the touch, any
      // output it reports would be among the changes. Every one is the config or the touch.
      await untilReported(project, builds, "src/main.ts", project.read("src/main.ts"));
      expect(
        builds.map(({ changes }) =>
          changes.filter((change) => !/^(?:elmera-intl\.json|src\/main\.ts)$/u.test(change))
        )
      ).toEqual(builds.map(() => []));
    }
  );

  // Each removal returns a repair that writes only what is missing, so only a watch on it (or an ancestor) rebuilds.
  it.for([
    {
      missing: "the catalog directory",
      remove: (project: Project) => {
        rmSync(project.path("messages"), { recursive: true });

        return () => extractAndTranslate(project);
      },
    },
    {
      // Restored as is (a checkout, say).
      missing: "a locale's PO",
      remove: (project: Project) => {
        const po = project.read("messages/nb.po");
        rmSync(project.path("messages/nb.po"));

        return () => {
          project.write("messages/nb.po", po);

          return Promise.resolve();
        };
      },
    },
  ])("rebuilds when $missing is created", async ({ remove }, { project }) => {
    const repair = remove(project);
    const [{ outcomes } = { outcomes: [] }] = await watchBuild(project);
    await expect.poll(() => outcomes.at(-1), project.guard()).toContain("elmera-intl check failed");

    await repair();
    await expect.poll(() => outcomes.at(-1), project.guard()).toBe("BUNDLE_END");
  });

  // Unit under test: the build plugin's watch of the sources its check read (#39), at its own boundary: what its
  // buildStart passes to `addWatchFile`, recorded as it forwards to the real context. Oracle, by hand: the files each
  // row's project holds. A build whose check fails loads no module and a source the build never imports is in no
  // module graph, so only the plugin's registration can watch them; and a bundle under any output directory, which the
  // config's `include` matches, is never watched (each build rewrites it, so watching it rebuilds forever).
  it.for([
    {
      sources: "a source the build never imports, after a passing build",
      prepare: (project: Project) => {
        project.write("src/other.tsx", "export const other = 1;\n");

        return { watched: [canonicalPath(project, "src/other.tsx")], unwatched: [] };
      },
      build: () => ({}),
      ok: true,
    },
    {
      sources: "a symlinked source and its target, after a failed check",
      prepare: (project: Project) => {
        const target = join(outsideRoot(project), "page.tsx");
        writeFileSync(target, BROKEN);
        rmSync(project.path("src/page.tsx"));
        symlinkSync(target, project.path("src/page.tsx"));

        return { watched: [canonicalPath(project, "src/page.tsx"), realpathSync(target)], unwatched: [] };
      },
      build: () => ({}),
      ok: false,
    },
    {
      sources: "the sources, but no bundle in a custom output directory",
      prepare: (project: Project) => withBundles(project, ["out"]),
      build: bundleBuild((project: Project) => ({ dir: project.path("out") })),
      ok: true,
    },
    {
      sources: "the sources, but no bundle in any of several output directories",
      prepare: (project: Project) => withBundles(project, ["out", "out-cjs"]),
      build: bundleBuild((project: Project) => [
        { dir: project.path("out"), format: "es" },
        { dir: project.path("out-cjs"), format: "cjs" },
      ]),
      ok: true,
    },
    {
      // Rolldown resolves a relative `dir` against the process's working directory, here `build/`, not the Vite root.
      sources: "the sources, but no bundle in an output directory relative to the working directory",
      prepare: (project: Project) => withBundles(project, ["build/out"]),
      build: bundleBuild(() => ({ dir: "out" })),
      cwd: "build",
      ok: true,
    },
    {
      // And against Rolldown's own `cwd`, when one is set.
      sources: "the sources, but no bundle in an output directory relative to Rolldown's cwd",
      prepare: (project: Project) => withBundles(project, ["build/out"]),
      build: (project: Project): BuildEnvironmentOptions => {
        const options = bundleBuild(() => ({ dir: "out" }))(project);

        return { ...options, rolldownOptions: { ...options.rolldownOptions, cwd: project.path("build") } };
      },
      ok: true,
    },
  ])("watches $sources", async ({ prepare, build, ok, ...row }, { project }) => {
    const { watched: expected, unwatched } = prepare(project);
    // Each bundle dated to the epoch, so a build that writes it there moves its modification time.
    unwatched.forEach((path) => {
      utimesSync(path, 0, 0);
    });
    const { plugins, watched } = recordWatchFiles();
    const start = process.cwd();
    let built = false;
    try {
      if ("cwd" in row && row.cwd !== undefined) {
        process.chdir(project.path(row.cwd));
      }
      // Written, so each bundle lands where the bundler resolves its directory.
      built = await viteBuild({
        ...viteConfig(project, {}, { ...build(project), write: true }),
        plugins,
      }).then(
        () => true,
        () => false
      );
    } finally {
      process.chdir(start);
    }

    expect({
      ok: built,
      missing: expected.filter((path) => !watched.has(path)),
      watchedOutputs: unwatched.filter((path) => watched.has(path)),
      // Each bundle is where the row expects it: the build wrote it there (a passing build writes every output).
      rewritten: unwatched.map((path) => statSync(path).mtimeMs > 0),
    }).toEqual({ ok, missing: [], watchedOutputs: [], rewritten: unwatched.map(() => true) });
  });

  // Unit under test: the build plugin's exclusion of every output directory from its watch, on the resolved config as
  // Vite 6 and 7 shape it: `build.rollupOptions`, and no `build.rolldownOptions` (outside the peer range, `^8.2.0`;
  // kept for widening it back, #96). Oracle, by hand: the custom `dir`'s bundle matches an exclusion. The hook is called as Vite calls it, with the resolved
  // config, and a failure is captured so the assertion names it.
  it("excludes a custom output directory from a Vite 6 build's watch", ({ project }) => {
    const hook = intl().find(({ name }) => name === "elmera-intl:check")?.configResolved;
    const configResolved = hook === undefined || !("handler" in hook) ? hook : hook.handler;
    // The watch options the hook extends with its exclusions.
    const watch = { exclude: new Array<RegExp>() };
    const resolved = {
      root: project.root,
      environments: {
        client: { build: { outDir: "dist", watch, rollupOptions: { output: { dir: project.path("out") } } } },
      },
    };
    let outcome = "resolved";
    try {
      // SAFETY: the hook reads no `this`, and of the config only the root and each environment's build `outDir`,
      // `watch` and bundler options, which this has as Vite 6 resolves them; a whole ResolvedConfig is not
      // constructible here.
      void configResolved?.call({} as never, resolved as never);
    } catch (error) {
      outcome = error instanceof Error ? error.message : String(error);
    }

    const bundle = canonicalPath(project, "out/main.js");
    expect({ outcome, excluded: watch.exclude.some((pattern) => pattern.test(bundle)) }).toEqual({
      outcome: "resolved",
      excluded: true,
    });
  });

  // Unit under test: the same watch, in a real `vite build --watch` with a file-only `build.watch.include` (Rolldown
  // matches every registration against it, so a directory registration would be dropped; the catalog is admitted for
  // the plugin's own inputs). Oracle: Rolldown's poll watcher reports a change only to a file the build watches, and
  // a run it starts checks again; by hand, the repaired source holds a translated message. The registration is
  // asserted first. Then the only file written is the source: its repair, saved until the watcher reports it (Rolldown
  // never reports a write made before its poll watcher takes the new watch's baseline), and the run at rest ends with
  // the bundle. Nothing else changes, so that run was started by the source's report.
  it("rebuilds on a source-only repair after a failed check, under a file-only build.watch.include", async ({
    project,
  }) => {
    project.write("src/page.tsx", BROKEN);
    const { plugins, watched } = recordWatchFiles();
    const [log] = await watchBuild(project, { plugins }, { ...BUILD_WATCH, include: [/\.tsx$/u, /\.po$/u] });
    expect(log).toBeDefined();
    if (log === undefined) {
      return;
    }
    await expect.poll(() => quiet(log), project.guard()).toBe(true);
    expect([log.runs.at(-1)?.outcomes.at(-1), watched.has(canonicalPath(project, "src/page.tsx"))]).toEqual([
      expect.stringMatching(/ExtractFailed/u),
      true,
    ]);

    const from = log.changes.length;
    await untilReported(project, [log], "src/page.tsx", REPAIRED);
    expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");
    expect(new Set(log.changes.slice(from))).toEqual(new Set(["src/page.tsx"]));
  });

  // Unit under test: the build plugin's exclusion of every output directory from its watch, a custom
  // `build.rolldownOptions.output.dir` included (an object or an array of outputs), in a real `vite build --watch`
  // whose config's `include` matches the bundles. Oracle: Rolldown's poll watcher reports each change to a file the
  // build watches, and each build rewrites its bundles, so a watched bundle is reported. The entry is inert (no
  // message), so every run's check passes and every run writes its bundles. Idle: the entry is written as it is until
  // reported, twice: the second run wrote the bundles after the first report (by when every watch registered at the
  // first run has its baseline) and before the second write, and a poll watcher reports every change it has seen by
  // the time it reports a later one. Every reported change is the entry.
  it.for([
    {
      outputs: "a custom output directory",
      dirs: ["out"],
      build: bundleBuild((project: Project) => ({ dir: project.path("out") })),
    },
    {
      outputs: "an array of outputs",
      dirs: ["out", "out-cjs"],
      build: bundleBuild((project: Project) => [
        { dir: project.path("out"), format: "es" },
        { dir: project.path("out-cjs"), format: "cjs" },
      ]),
    },
  ])("does not rebuild itself on its bundle in $outputs", async ({ dirs, build }, { project }) => {
    withBundles(project, dirs);
    const [log] = await watchBuild(project, {}, BUILD_WATCH, build(project));
    expect(log).toBeDefined();
    if (log === undefined) {
      return;
    }
    await expect.poll(() => quiet(log), project.guard()).toBe(true);
    const inert = project.read("src/inert.ts");
    await untilReported(project, [log], "src/inert.ts", inert);
    await untilReported(project, [log], "src/inert.ts", inert);

    expect({
      outcomes: log.runs.map((run) => run.outcomes.at(-1)),
      changes: log.changes.filter((change) => change !== "src/inert.ts"),
    }).toEqual({ outcomes: log.runs.map(() => "BUNDLE_END"), changes: [] });
  });

  // Unit under test: the build plugins' watch of a catalog path that lies in the output directory through a link to it
  // (`dist -> out`, `out` being the output as the bundler resolves it), a path that is itself a link to a PO outside
  // the output. Oracle: Rolldown's poll watcher reports each change to a file the build watches at the path it was
  // registered at, and a change it reports starts a run; each run empties `dist` and copies `public` into it (vite
  // 8.3.4, `prepareOutDirPlugin`), so a watched `dist/messages/nb.po` is reported after every run, in a loop. Idle, as
  // for a bundle (above): every reported change is the entry, and every run passes. The catalog configured at that path
  // (the check's watch), and imported through it with the catalogs where they lie (the catalog plugin's, whose module
  // at that path is, once the copy replaces the link, no configured catalog). One bundle (`sharedConfigBuild`, as
  // `catalogWatch` explains): of two identical tasks, the second resolves the import after the first one's copy, to the
  // copy itself, which is no configured catalog either. Two rules each keep the link's own path out: the outputs
  // matched at `dist` as configured (by the exclusion and `isBuilt` alike), and `isBuilt`'s match through the links of
  // the path's directory. With neither, the link's own path is watched, and the test goes red on that path among the
  // changes, and the import also on its failed runs.
  it.for([
    {
      path: "a configured catalog path",
      prepare: (project: Project) => {
        project.write(
          "elmera-intl.json",
          JSON.stringify({ ...CONFIG, catalogs: "dist/messages/{locale}.po" })
        );
      },
    },
    {
      path: "an imported catalog path",
      prepare: (project: Project) => {
        project.write(
          "src/page.tsx",
          `${component("Hello")}export { default as N } from "../dist/messages/nb.po";\n`
        );
      },
    },
  ])(
    "does not rebuild itself on $path in the output directory through a link to it",
    async ({ prepare }, { project }) => {
      project.write("public/messages/nb.po", project.read(PO));
      project.write("out/messages/.keep", "");
      symlinkSync("../../messages/nb.po", project.path("out/messages/nb.po"));
      symlinkSync("out", project.path("dist"));
      prepare(project);
      const [log] = await watchBuild(project, { builder: { sharedConfigBuild: true } });
      expect(log).toBeDefined();
      if (log === undefined) {
        return;
      }
      await expect.poll(() => quiet(log), project.guard()).toBe(true);
      const entry = project.read("src/main.ts");
      await untilReported(project, [log], "src/main.ts", entry);
      await untilReported(project, [log], "src/main.ts", entry);

      expect({
        outcomes: log.runs.map((run) => run.outcomes.at(-1)),
        changes: log.changes.filter((change) => change !== "src/main.ts"),
      }).toEqual({ outcomes: log.runs.map(() => "BUNDLE_END"), changes: [] });
    }
  );

  // Unit under test: the build plugins' watch of a configured catalog path that is a link, on the poll watcher, which
  // stats the link's own path and so watches no directory for it. Oracle: Rolldown's poll watcher reports each change
  // to a file the build watches, walking the links below a directory it watches, and a change it reports starts a run.
  // Each row puts beside the link in `messages/` a file the build does not read: an output reached through a link
  // there (`build.outDir` set at the link, or left at `dist`, the link's target), which every run rewrites, so a watch
  // of `messages/` rebuilds in a loop; or an unrelated file, saved once after the first report of the entry. Idle, as
  // for a bundle (above): the entry is saved as it is until reported, twice, and every reported change is the entry.
  // With the directory holding the link watched on the poll watcher, the test goes red on the output's or the file's
  // path among the changes.
  it.for([
    {
      beside: "the output directory, configured through a link",
      prepare: (project: Project): BuildEnvironmentOptions => {
        symlinkSync("../dist", project.path("messages/output"));

        return { outDir: "messages/output" };
      },
      save: (_project: Project) => undefined,
    },
    {
      beside: "a link to the output directory",
      prepare: (project: Project): BuildEnvironmentOptions => {
        symlinkSync("../dist", project.path("messages/build"));

        return {};
      },
      save: (_project: Project) => undefined,
    },
    {
      beside: "an unrelated file",
      prepare: (project: Project): BuildEnvironmentOptions => {
        project.write("messages/notes.txt", "Before");

        return {};
      },
      save: (project: Project) => {
        writeNewer(project, "messages/notes.txt", "After an unrelated edit");
      },
    },
  ])(
    "does not rebuild on $beside beside a linked catalog path, on the poll watcher",
    async ({ prepare, save }, { project }) => {
      linkCatalog(project);
      project.write("dist/.keep", "");
      const build = prepare(project);
      const [log] = await watchBuild(project, { builder: { sharedConfigBuild: true } }, BUILD_WATCH, build);
      expect(log).toBeDefined();
      if (log === undefined) {
        return;
      }
      await expect.poll(() => quiet(log), project.guard()).toBe(true);
      const entry = project.read("src/main.ts");
      await untilReported(project, [log], "src/main.ts", entry);
      save(project);
      await untilReported(project, [log], "src/main.ts", entry);
      await untilReported(project, [log], "src/main.ts", entry);

      expect({
        outcomes: log.runs.map((run) => run.outcomes.at(-1)),
        changes: log.changes.filter((change) => change !== "src/main.ts"),
      }).toEqual({ outcomes: log.runs.map(() => "BUNDLE_END"), changes: [] });
    }
  );
});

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

// A `vite build --watch` with `catalogs` (`intlCatalogs()`) alone (and `more` plugins after it), on `watch`, of an entry that
// re-exports the PO import `specifier`, once its first run has ended. One bundle, so one poll watcher: without `sharedConfigBuild`, Vite 8.3.4's builder resolves the
// inline config again for each environment (`createBuilder`), and that resolution doubles `build.lib.formats` to
// `["es", "es"]`, so Rolldown runs two identical tasks, each on a poll watcher of its own that reports each save once,
// at its own time: a report of one save could then land after the next save's mark. `@messages` is an alias of the
// catalog directory under the canonical root, as Vite resolves the root, so its imports name the paths the watcher
// reports.
async function catalogWatch(
  project: Project,
  specifier: string,
  {
    watch = BUILD_WATCH,
    catalogs = intlCatalogs(),
    more = [],
  }: { watch?: BuildEnvironmentOptions["watch"]; catalogs?: Plugin; more?: Array<Plugin> } = {}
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

  // The same, for a request never proven: a new import, `../messages/nb.po?previous`, that a resolver sends to the
  // link's old target once a rename over the link has replaced it, by then the `sv` catalog (`messages/sv.po` links
  // to it). Oracle, by hand: that target still holds "Hei", the link's own path "Ny etter lagring", so the bundle holds
  // "Hei" once a run compiled the new import from the resolver's file. With the proof kept per link path, whatever the
  // request, the target the first run proved the link to be is taken for the link again, the bundle holds the
  // Norwegian text, and the test goes red at its last wait.
  it("keeps the catalog a resolver picks for a new request to a linked catalog's old target", async ({
    project,
  }) => {
    const po = linkCatalog(project);
    const pick: Plugin = {
      name: "pick-previous",
      enforce: "pre",
      resolveId(source) {
        return source === "../messages/nb.po?previous" ? canonicalPath(project, "shared/nb.po") : null;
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
    await untilReported(
      project,
      [log],
      "src/page.tsx",
      'export { default as C } from "../messages/nb.po?previous";\n'
    );
    await untilEmitted(project, "Hei");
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

// The directories among `paths`, each as registered (one reached through a link included).
function directories(paths: ReadonlySet<string>): Array<string> {
  return [...paths].filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true);
}

// Whether the build watch here runs the native watcher on macOS, the one that watches a link at its target.
const FSEVENTS = process.platform === "darwin";

// What the check's buildStart registers in the first run of a `vite build --watch` on `watch` and `build`, whose check
// passes.
async function checkRegistrations(
  project: Project,
  watch: BuildEnvironmentOptions["watch"],
  build: BuildEnvironmentOptions
): Promise<ReadonlySet<string>> {
  const { plugins, watched } = recordWatchFiles();
  const [log] = await watchBuild(project, { plugins, builder: { sharedConfigBuild: true } }, watch, build);
  if (log === undefined) {
    throw new Error("expected one environment's watch build");
  }
  await expect.poll(() => quiet(log), project.guard()).toBe(true);
  expect(log.outcomes.at(-1)).toBe("BUNDLE_END");

  return watched;
}

// What the catalog plugin's load registers in the first run of a `vite build --watch` on `watch` (`catalogWatch`) of
// an entry that imports the configured catalog by a relative path.
async function loadRegistrations(
  project: Project,
  watch: BuildEnvironmentOptions["watch"]
): Promise<ReadonlySet<string>> {
  const { plugin, watched } = recordLoadWatchFiles();
  const log = await catalogWatch(project, "../messages/nb.po", { watch, catalogs: plugin });
  expect(log.outcomes.at(-1)).toBe("BUNDLE_END");

  return watched;
}

// The configured catalog path as a link (`linkCatalog`), built with the default options.
function linkedOnly(project: Project): BuildEnvironmentOptions {
  linkCatalog(project);

  return {};
}

// Unit under test: what both hooks register for a catalog path that is a link (#188): the directory holding it, at its
// path as named and its real path, only for the native watcher on macOS, which watches a link at its target and so
// reports a rename over it only through its directory; not on the poll watcher, which stats the link's own path, nor on
// Linux's inotify, which watches each registered path's directory already, nor for a catalog path that is no link, nor
// where the directory holds an output directory at its configured path (`outDir: "messages/output"`, a link to
// `../dist`), whose writes it would report. Asserted on what each hook passes to `addWatchFile` in the first run
// (`recording`), with no wait on an event: FSEvents may replace a rename's event with a rescan notice, which Rolldown
// 1.2.19 drops, as `watch-native.test.ts` keeps macOS out of its native test for. Oracle, by hand: the directories each
// row's project holds, and the platform it runs on. The check's buildStart registers for the configured catalog, the
// catalog plugin's load for the PO an entry imports through the link (`resolveId` keeps it at the link's path). With no
// directory registered (the plugin before this registration), the macOS rows on the default watcher that expect it go
// red; with it registered whatever the watcher, the poll rows go red everywhere and the default ones on Linux; with it
// registered for every catalog, the row of a plain catalog; with the outputs matched at their real paths alone, the row
// of the output beside the link, on macOS.
describe("build watch registration of a linked catalog's directory", { timeout: 15_000 }, () => {
  const holding = (project: Project) => (FSEVENTS ? [canonicalPath(project, "messages")] : []);
  const none = (_project: Project): Array<string> => [];

  it.for([
    {
      catalog: "a linked catalog path",
      hook: "the check",
      register: checkRegistrations,
      registers: "its directory on macOS alone",
      watcher: "the default watcher",
      watch: {},
      prepare: linkedOnly,
      expected: holding,
    },
    {
      // Named through a directory link, so the directory's named and real paths differ.
      catalog: "a linked catalog path in a linked directory",
      hook: "the check",
      register: checkRegistrations,
      registers: "its directory at both paths on macOS alone",
      watcher: "the default watcher",
      watch: {},
      prepare: (project: Project): BuildEnvironmentOptions => {
        linkCatalog(project);
        symlinkSync("messages", project.path("catalogs"));
        project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, catalogs: "catalogs/{locale}.po" }));

        return {};
      },
      expected: (project: Project) =>
        FSEVENTS ? [canonicalPath(project, "catalogs"), canonicalPath(project, "messages")] : [],
    },
    {
      catalog: "a linked catalog path",
      hook: "the check",
      register: checkRegistrations,
      registers: "no directory",
      watcher: "the poll watcher",
      watch: BUILD_WATCH,
      prepare: linkedOnly,
      expected: none,
    },
    {
      catalog: "a catalog path that is no link",
      hook: "the check",
      register: checkRegistrations,
      registers: "no directory",
      watcher: "the default watcher",
      watch: {},
      prepare: (_project: Project): BuildEnvironmentOptions => ({}),
      expected: none,
    },
    {
      catalog: "a linked catalog path beside the output directory configured through a link",
      hook: "the check",
      register: checkRegistrations,
      registers: "no directory",
      watcher: "the default watcher",
      watch: {},
      prepare: (project: Project): BuildEnvironmentOptions => {
        linkCatalog(project);
        project.write("dist/.keep", "");
        symlinkSync("../dist", project.path("messages/output"));

        return { outDir: "messages/output" };
      },
      expected: none,
    },
    {
      catalog: "a linked catalog path",
      hook: "the catalog load",
      register: loadRegistrations,
      registers: "its directory on macOS alone",
      watcher: "the default watcher",
      watch: {},
      prepare: linkedOnly,
      expected: holding,
    },
    {
      catalog: "a linked catalog path",
      hook: "the catalog load",
      register: loadRegistrations,
      registers: "no directory",
      watcher: "the poll watcher",
      watch: BUILD_WATCH,
      prepare: linkedOnly,
      expected: none,
    },
  ])(
    "registers $registers for $catalog from $hook, on $watcher",
    async ({ register, watch, prepare, expected }, { project }) => {
      const build = prepare(project);
      const registered = await register(project, watch, build);

      expect(directories(registered).toSorted()).toEqual(expected(project).toSorted());
    }
  );
});
