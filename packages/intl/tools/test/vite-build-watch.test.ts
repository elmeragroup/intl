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
import type { BuildEnvironmentOptions, InlineConfig, Plugin, Rolldown } from "vite";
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

// `relative` under the project's canonical root: Vite resolves its root through links, so the check's sources are
// joined to it.
function canonicalPath(project: Project, relative: string): string {
  return join(realpathSync(project.root), relative);
}

// The configured catalog, as the watcher reports it.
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

// Saves `text` as an editor's atomic save does: written to a temporary file, renamed over the PO (over a link, which
// it replaces, the link's target left as it was).
function saveByRename(project: Project, text: string): void {
  writeNewer(project, `${PO}.next`, text, PO);
  renameSync(project.path(`${PO}.next`), project.path(PO));
}

// intl()'s plugins, with each path its check plugin's buildStart passes to `addWatchFile` recorded as the call goes on
// to the real context.
function recordWatchFiles(onWatch?: (path: string) => void) {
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
        const forward = this.addWatchFile.bind(this);
        // SAFETY: Object.create types its result `any`. The object inherits every member of the hook's context and
        // overrides only addWatchFile, which records the path and forwards the call.
        const context = Object.create(this, {
          addWatchFile: {
            value: (id: string) => {
              if (!watched.has(id)) {
                onWatch?.(id);
              }
              watched.add(id);
              forward(id);
            },
          },
        }) as ThisParameterType<typeof buildStart>;

        return buildStart.call(context, options);
      },
    };
  });

  return { plugins, watched };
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

  // The same repair saved as an editor saves it, by rename over a configured catalog path that is a link (#188): a
  // catalog no module imports, so only the check's own watch of its inputs can rebuild on it. Oracle, also: the check's
  // problem codes. Staged before the watch starts: an untranslated message, extracted through the link (the link
  // stays), so the first run fails on it alone. The watch is proven live by an unchanged source the check read, saved
  // until reported (`untilReported`): the source shares its registration with the catalog's, so the catalog is watched
  // too. The repair replaces the link with a file of its own, leaving the link's target as it was, and is saved once:
  // its report at the link's path is awaited first, so no run started by anything else can pass for it, then the run
  // it starts passes. With a watch of the link's target alone (main's plugin before #188), the test goes red at the
  // report's wait.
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

    const from = log.changes.length;
    saveByRename(
      project,
      project.read(PO).replace(`msgid "Untranslated"\nmsgstr ""`, `msgid "Untranslated"\nmsgstr "Uoversatt"`)
    );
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
      environments: "one environment through an output symlink",
      names: ["client"],
      extra: {},
      build: (project: Project): BuildEnvironmentOptions => {
        const target = mkdtempSync(join(tmpdir(), "intl-output-"));
        project.defer(() => rmSync(target, { recursive: true, force: true }));
        symlinkSync(target, project.path("dist"));
        return { outDir: "dist" };
      },
    },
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

  // Only creation can trigger either rebuild. The entry never imports these files and the watch admits files only.
  // Repeated discovery notices inside the one-second debounce would keep the build pending forever.
  it("discovers new unimported sources after an unmatched include and after a passing build", async ({
    project,
  }) => {
    // Widen the glob during startup. Either snapshot can win, but discovery must cover the glob the check
    // reports as unmatched. The watch filter keeps the config edit itself from starting a rebuild.
    project.write(
      "elmera-intl.json",
      JSON.stringify({ ...CONFIG, include: [...CONFIG.include, "extra/old/**/*.tsx"] })
    );
    const { plugins, watched } = recordWatchFiles((file) => {
      if (file === canonicalPath(project, "elmera-intl.json")) {
        project.write(
          "elmera-intl.json",
          JSON.stringify({ ...CONFIG, include: [...CONFIG.include, "extra/**/*.tsx"] })
        );
      }
    });
    const [log] = await watchBuild(
      project,
      { plugins },
      { ...BUILD_WATCH, buildDelay: 1000, include: /\.tsx$/u }
    );
    const last = () => log?.outcomes.at(-1);
    await expect.poll(last, project.guard()).toContain("IncludeUnmatched");
    const first = last()?.includes("extra/old/") === true ? "extra/old/first.tsx" : "extra/first.tsx";
    project.write(first, component("Hello"));
    await expect.poll(last, project.guard()).toBe("BUNDLE_END");
    // An output reached through a matching link must stay out of the watch even as a genuine input joins.
    project.write("dist/output.tsx", "export const value = 1;");
    symlinkSync("../dist/output.tsx", project.path("extra/alias.tsx"));
    project.write("extra/deep/second.tsx", component("Untranslated"));
    await expect.poll(last, project.guard()).toContain("CatalogOutOfSync");
    expect(watched.has(canonicalPath(project, "extra/deep/second.tsx"))).toBe(true);
    expect(watched.has(canonicalPath(project, "extra/alias.tsx"))).toBe(false);
    expect(watched.has(canonicalPath(project, "dist/output.tsx"))).toBe(false);
  });

  // Discovery must admit the same files as Rolldown. In particular, a relative include is
  // resolved against its cwd, and a filter or delay supplied underneath build.watch still applies.
  it.for(["relative glob", "inherited filter and delay"])(
    "discovers an unimported source with %s",
    async (variant, { project }) => {
      const relative = variant === "relative glob";
      const watch = relative ? { ...BUILD_WATCH, include: "src/**" } : { ...BUILD_WATCH };
      const before = { ...watch };
      const [log] = await watchBuild(project, {}, watch, {
        rolldownOptions: {
          cwd: realpathSync(project.root),
          external: [/^@elmeragroup\/intl/u, /^react/u],
          watch: relative ? { exclude: "src/generated/**" } : { include: /\.tsx$/u, buildDelay: 1000 },
        },
      });
      // A caller can reuse its polling options in a second build with a different filter.
      expect(watch).toEqual(before);
      const last = () => log?.outcomes.at(-1);
      await expect.poll(last, project.guard()).toBe("BUNDLE_END");
      project.write("src/new.tsx", BROKEN);
      await expect.poll(last, project.guard()).toContain("ExtractFailed");
      if (relative && log !== undefined) {
        await untilReported(project, [log], "src/new.tsx", REPAIRED);
        expect(last()).toBe("BUNDLE_END");
      }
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
    expect({
      outcome,
      excluded: resolved.environments.client.build.watch.exclude.some((pattern) => pattern.test(bundle)),
    }).toEqual({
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
  // (`dist -> out`, `out` being the output at its real path), a path that is itself a link to the PO outside the output
  // (`out/messages/nb.po -> ../../messages/nb.po`): the check's watch of a configured path that is a link, and the
  // catalog plugin's resolution of an import through one (#188). Oracle: Rolldown's poll watcher reports each change to
  // a file the build watches at the path it was registered at, and a change it reports starts a run; each run empties
  // `dist` and copies `public` into it (vite 8.3.4, `prepareOutDirPlugin`), so a watched `dist/messages/nb.po` is
  // reported after every run, in a loop. Idle, as for a bundle (above): the entry is saved as it is until reported,
  // twice, every reported change is the entry, and every run passes. One bundle (`sharedConfigBuild`, as
  // `catalogWatch` explains). With the link's own path matched against the outputs as written rather than at its
  // directory's real path, it is watched, and the test goes red on that path among the changes.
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
      const [log] = await watchBuild(project);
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

  // The same, with the link outside the output and its target inside: the catalog configured where it lies and linked
  // to the copy each run writes into `dist` (`messages/nb.po -> ../dist/messages/nb.po`). The link's own path is kept
  // out of the watch too, as a watch of a link observes its target (the poll watcher stats through it), and so is the
  // module's id, Vite's `dist` path. Oracle and idle as above. With the link's path matched against the outputs only at
  // its directory's real path, as the link itself lies in no output, it is watched (configured) or kept as the id
  // (imported), the copy is reported at the link's path after every run, and the test goes red on it among the changes.
  it.for([
    { path: "a configured catalog path", page: undefined },
    {
      path: "an imported catalog path",
      page: `${component("Hello")}export { default as N } from "../${PO}";\n`,
    },
  ])(
    "does not rebuild itself on $path linked to a copy each run writes into its output directory",
    async ({ page }, { project }) => {
      const po = project.read(PO);
      project.write("public/messages/nb.po", po);
      project.write("dist/messages/nb.po", po);
      rmSync(project.path(PO));
      symlinkSync("../dist/messages/nb.po", project.path(PO));
      if (page !== undefined) {
        project.write("src/page.tsx", page);
      }
      const [log] = await watchBuild(project);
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

// A `vite build --watch` with `intlCatalogs()` alone, of an entry that re-exports the PO import `specifier`, once its
// first run has ended. One bundle, so one poll watcher: without `sharedConfigBuild`, Vite 8.3.4's builder resolves the
// inline config again for each environment (`createBuilder`), and that resolution doubles `build.lib.formats` to
// `["es", "es"]`, so Rolldown runs two identical tasks, each on a poll watcher of its own that reports each save once,
// at its own time: a report of one save could then land after the next save's mark. `before` and `after` are plugins
// listed ahead of `intlCatalogs()` and after it. `@messages` is an alias of the catalog directory under the canonical
// root, as Vite resolves the root, so its imports name the paths the watcher reports; `alias` adds others. `page` is
// the entry's re-export, by default of `specifier`.
async function catalogWatch(
  project: Project,
  specifier: string,
  {
    before = [],
    after = [],
    watch = BUILD_WATCH,
    page = `export { default as C } from ${JSON.stringify(specifier)};\n`,
    alias = {},
    assetsInclude,
  }: {
    readonly before?: ReadonlyArray<Plugin>;
    readonly after?: ReadonlyArray<Plugin>;
    readonly watch?: BuildEnvironmentOptions["watch"];
    readonly page?: string;
    readonly alias?: Readonly<Record<string, string>>;
    readonly assetsInclude?: InlineConfig["assetsInclude"];
  } = {}
): Promise<WatchLog> {
  project.write("src/page.tsx", page);
  const builds = await watchBuild(
    project,
    {
      plugins: [...before, intlCatalogs(), ...after],
      resolve: { alias: { "@messages": canonicalPath(project, "messages"), ...alias } },
      assetsInclude,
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
const LINKED = { path: "a linked catalog path", prepare: linkCatalog, target: "shared/nb.po" };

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

// Saves the PO by rename (`saveByRename`) once the build is at rest, awaits the watcher's report of the PO, then the
// bundle's text: the watch of the link's own path (#188), and the run it starts compiling the file now at that path.
async function renameOverLink(project: Project, log: WatchLog, text: string): Promise<void> {
  await untilReported(project, [log], "src/main.ts", project.read("src/main.ts"));
  const from = log.changes.length;
  saveByRename(project, translated(project.read(PO), text));
  await expect.poll(() => log.changes.slice(from).includes(PO), project.guard()).toBe(true);
  await untilEmitted(project, text);
}

// Unit under test: the `*.po` hooks of `intlCatalogs()` alone (as a Vitest config or a development build uses it) in
// `vite build --watch` (#166, #188): its watch of the imported PO, and the module id it keeps for a PO imported through
// a link (the link's own path, not its target). Oracle, by hand: the text each save writes to the PO, whose message (a
// translation for the `nb` import, a msgid for `?source`) the compiled catalog holds verbatim, so the bundle holds it
// once a run compiled that save (`untilEmitted`). Only the PO changes, so only a watch on it rebuilds: without one
// (main's plugin before #166), the watcher never reports the PO and no run writes the text, so each save test goes red
// at its hang guard, at its first wait for the PO's report. Through a link, the save by rename replaces the link and
// leaves its target as it was: with the import's module at the target (main's plugin before #188), the watcher never
// reports the catalog path, and that test goes red at the rename's wait. The last test is the watch's other side: a PO
// the build itself rewrites is never watched.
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
      await rebuildsOn("Edited by rename", PO, (contents) => {
        saveByRename(project, contents);
      });
      // The PO is now another file at the same path.
      await rebuildsOn("Edited after the rename", PO, inPlace);
    }
  );

  // The save by rename over a link on the platform's own file events, where the build watch is native: Linux's
  // inotify, which reports the rename at the link's path once the link's own path is watched. macOS's FSEvents watches
  // a link at its target, so it reports no rename over the link (a host behaviour for every module, documented in the
  // README); there and on Windows the test is skipped. Oracle as above. Red on main's plugin, whose module is the link's
  // target, at the rename's wait.
  it.skipIf(process.platform !== "linux")(
    "rebuilds a linked catalog path on a save by rename over the link, on the native watcher",
    async ({ project }) => {
      linkCatalog(project);
      const log = await catalogWatch(project, "../messages/nb.po", { watch: {} });
      expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");

      await renameOverLink(project, log, "Edited by rename");
    }
  );

  // Unit under test: the module id `intlCatalogs()` keeps for a linked catalog path once a rename over the link has
  // replaced it with a regular file, after Vite's resolver answered for the path itself. The first run imports it
  // root-relative (`/messages/nb.po`), which the plugin leaves to Vite, so Vite's resolver caches the path at the
  // link's target; the entry then imports it relatively, which the plugin keeps at the link's path; the rename then
  // replaces the link. Vite's resolver, asked for the path in the run after the rename, still gives the old target (its
  // cache of a path is cleared on a created or deleted file, never a changed one), by then a PO no configured catalog
  // is, which fails the import. Oracle, by hand: the path holds "Ny etter lagring" and is the configured `nb` catalog,
  // so the run the rename starts passes and its bundle holds that text. Red on main's plugin at the rename's report;
  // red with no memory of the paths the plugin kept at the rename's wait for the bundle's text, the run failing with
  // `shared/nb.po is not a configured catalog`.
  it("rebuilds a linked catalog path after a rename over the link that Vite's resolver resolved before", async ({
    project,
  }) => {
    linkCatalog(project);
    const log = await catalogWatch(project, "/messages/nb.po");
    expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");
    await untilReported(
      project,
      [log],
      "src/page.tsx",
      'export { default as C } from "../messages/nb.po";\n'
    );
    expect(log.outcomes.at(-1)).toBe("BUNDLE_END");

    await renameOverLink(project, log, "Ny etter lagring");
  });

  // Unit under test: the module ids `intlCatalogs()` keeps for a linked catalog imported both compiled and `?raw`, kept
  // in the build across a rename over the link: the plugin keeps every query of a configured catalog's path at the
  // link's path, as the load compiles a configured catalog's PO whatever the query. Oracle, by hand: after the rename,
  // the path holds "Ny etter lagring", so both imports hold it. With the `?raw` import left to Vite, its id is the
  // link's target, by then a PO no configured catalog is, and the run the rename starts fails with
  // `shared/nb.po is not a configured catalog`: red at the wait for the bundle's text (as on PR #199's first head).
  it("rebuilds a linked catalog path imported compiled and ?raw on a save by rename over the link", async ({
    project,
  }) => {
    linkCatalog(project);
    const log = await catalogWatch(project, "", {
      page: 'import c from "../messages/nb.po";\nimport r from "../messages/nb.po?raw";\nexport const C = { c, r };\n',
    });
    expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");

    await renameOverLink(project, log, "Ny etter lagring");
    // Once in each import's catalog.
    expect((await emittedCatalog(project)).split("Ny etter lagring")).toHaveLength(3);
  });

  // Unit under test: which importers `intlCatalogs()` resolves a relative catalog import against in a build watch: a
  // file's, never a virtual module's id (`\0`-prefixed, its plugin's to resolve against). Here a plugin's virtual
  // module imports `./nb.po`, which that plugin resolves to the `nb` catalog, in a watch with no link. Oracle, by hand:
  // the catalog's translation of "Hello" is "Hei", so the first run passes and its bundle holds it. With the importer's
  // id taken as a path and the file system's errors no longer leaving the import to Vite (both guards gone, as on PR
  // #199's first head), the plugin asks the file system for a path holding `\0`, which Node refuses with a TypeError,
  // and the run fails: red at the first run's outcome. Either guard alone keeps it green.
  it("leaves a relative catalog import from a virtual module to the plugin that resolves it", async ({
    project,
  }) => {
    const id = "\0virtual:messages/entry";
    const virtual: Plugin = {
      name: "virtual-entry",
      resolveId(source, importer) {
        if (source === "virtual:entry") {
          return id;
        }

        return source === "./nb.po" && importer === id ? canonicalPath(project, PO) : null;
      },
      load(loaded) {
        return loaded === id ? 'export { default as C } from "./nb.po";\n' : null;
      },
    };
    const log = await catalogWatch(project, "", {
      before: [virtual],
      page: 'export { C } from "virtual:entry";\n',
    });

    expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");
    expect(await emittedCatalog(project)).toContain("Hei");
  });

  // Unit under test: which linked `.po` paths `intlCatalogs()` resolves itself in a build watch: a configured catalog
  // only, never another link that ends `.po`, here `shared/nb.po -> nb.pot`, a template the app declares an asset
  // (`assetsInclude`). Oracle: Vite inlines a library build's asset as a base64 `data:` URL of the file's bytes, so the
  // import is the template's text. With the link kept at its own path (both the configured-catalog check and the check
  // that the real path is a PO gone, as on PR #199's first head), the catalog loader compiles it as a PO no configured
  // catalog is, and the first run fails: red at its outcome. Either check alone keeps it green.
  it("leaves an unconfigured .po link to an asset to Vite", async ({ project }) => {
    const template = project.read(PO);
    project.write("shared/nb.pot", template);
    symlinkSync("nb.pot", project.path("shared/nb.po"));
    const log = await catalogWatch(project, "../shared/nb.po", { assetsInclude: ["**/*.pot"] });

    expect(log.runs.at(-1)?.outcomes.at(-1)).toBe("BUNDLE_END");
    const url = String((await importBundle(project.path(`dist/${BUNDLE}`))).get("C"));
    expect(Buffer.from(url.slice(url.indexOf(",") + 1), "base64").toString("utf8")).toBe(template);
  });

  // Unit under test: the module id `intlCatalogs()` keeps for a linked catalog in a build watch, one per file: the link
  // at its directory's real path, so an import spelled through a linked directory above it (`@linked`, an alias of
  // `linked -> messages`, not resolved through that link) and a relative import of the same catalog are one module, as
  // Vite makes them of any other file. Oracle: one module is one object, so the two imports are the same object. With
  // the link's path kept as each import spells it, the build has two modules of the catalog, each its own object, and
  // the test goes red at the comparison (as on PR #199's first head).
  it("keeps one module of a linked catalog imported through an alias of a linked directory and relatively", async ({
    project,
  }) => {
    linkCatalog(project);
    symlinkSync("messages", project.path("linked"));
    await catalogWatch(project, "", {
      alias: { "@linked": canonicalPath(project, "linked") },
      page: 'import a from "@linked/nb.po";\nimport b from "../messages/nb.po";\nexport const C = a === b;\n',
    });

    expect((await importBundle(project.path(`dist/${BUNDLE}`))).get("C")).toBe(true);
  });

  // Unit under test: which linked paths `intlCatalogs()` resolves itself: only one whose real path is a PO.
  // `messages/nb.po -> ../shared/nb.pot`, a configured catalog's path (the config names it, and its real path is the
  // configured catalog's), imported `?raw`, is the template's text, as in a one-shot build. Oracle, by hand: the text
  // holds the template's `msgid "Hello"`, which no compiled catalog does (it keys messages by hash). With the link's
  // path kept as the id whatever its real path, the catalog loader compiles it as `nb.po`, and the test goes red at its
  // wait.
  it("keeps ?raw of a linked catalog path whose target is no PO as Vite's text", async ({ project }) => {
    project.write("shared/nb.pot", project.read(PO));
    rmSync(project.path(PO));
    symlinkSync("../shared/nb.pot", project.path(PO));
    await catalogWatch(project, "../messages/nb.po?raw");
    await untilEmitted(project, String.raw`msgid \"Hello\"`);
  });

  // Unit under test: the contract the README states for `intlCatalogs()` in a build watch: a plugin that remaps a
  // linked catalog's import keeps its pick when it is listed before `intlCatalogs()` (both `enforce: "pre"`, so Vite
  // asks it first), and one listed after it keeps its pick for a catalog that is no link itself, here one in a linked
  // directory (`messages -> catalogs`), which the catalog plugin leaves to the other resolvers. Oracle, by hand: the
  // resolver picks `messages/sv.po`, a configured catalog whose translation is "Hejsan", so the bundle holds it, on the
  // first run and on a rebuild. With the catalog plugin's resolution first (in the first row, the resolver listed after
  // it, or the hook ordered ahead of every plugin; in the second, a catalog claimed for a link in a directory above it,
  // as on PR #199's first head), the bundle holds "Hei", and the test goes red at its first wait.
  it.for([
    { order: "before", path: "a linked catalog", prepare: linkCatalog },
    {
      order: "after",
      path: "a catalog in a linked directory",
      prepare: (project: Project) => {
        renameSync(project.path("messages"), project.path("catalogs"));
        symlinkSync("catalogs", project.path("messages"));
      },
    },
  ] as const)(
    "keeps the catalog a resolver listed $order it picks for an import of $path",
    async ({ order, prepare }, { project }) => {
      const po = project.read(PO);
      prepare(project);
      project.write("messages/sv.po", translated(po, "Hejsan"));
      project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales: ["nb", "sv"] }));
      const pick: Plugin = {
        name: "pick-swedish",
        enforce: "pre",
        resolveId(source) {
          return source === "../messages/nb.po" ? canonicalPath(project, "messages/sv.po") : null;
        },
      };
      const log = await catalogWatch(project, "../messages/nb.po", { [order]: [pick] });
      await untilEmitted(project, "Hejsan");

      await untilReported(project, [log], "src/main.ts", project.read("src/main.ts"));
      expect(log.outcomes.at(-1)).toBe("BUNDLE_END");
      expect(await emittedCatalog(project)).toContain("Hejsan");
    }
  );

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

  // Oracle, also: the catalog leaves "Hello" to the PO it inherits from, so its bundle holds "Hei" once a run read it.
  it("rebuilds an import whose locale inherits from a missing PO once that PO is created", async ({
    project,
  }) => {
    const po = project.read(PO);
    project.write(
      "elmera-intl.json",
      JSON.stringify({ ...CONFIG, locales: ["nb", "nb-x-guen"], inherits: { "nb-x-guen": "nb" } })
    );
    project.write("messages/nb-x-guen.po", translated(po, ""));
    rmSync(project.path(PO));
    const log = await catalogWatch(project, "../messages/nb-x-guen.po");
    expect(log.runs.at(-1)?.outcomes.at(-1)).toMatch(
      /nb-x-guen inherits from nb \(messages\/nb\.po\): ENOENT/u
    );

    await untilReported(project, [log], PO, po);
    await untilEmitted(project, "Hei");
  });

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
});
