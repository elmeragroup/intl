import {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { BuildEnvironmentOptions, Plugin, Rolldown } from "vite";
import { build as viteBuild } from "vite";
import { describe, expect } from "vitest";

import { intl } from "../src/vite";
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
import {
  BUILD_WATCH,
  component,
  CONFIG,
  extract,
  extractAndTranslate,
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

// A build whose bundles Rolldown writes to `bundler/messages`, and Vite, which never empties `messages/` against the
// root (`emptyOutDir: false`), only copies `publicDir`, `logo.svg`, into it (vite 8.3.4, `prepareOutDir`).
function copiesIntoCatalogs(project: Project): BuildEnvironmentOptions {
  project.write("public/logo.svg", "<svg/>");
  project.write("bundler/.keep", "");

  return {
    emptyOutDir: false,
    rolldownOptions: {
      cwd: canonicalPath(project, "bundler"),
      external: [/^@elmeragroup\/intl/u, /^react/u],
      output: { dir: "messages" },
    },
  };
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

  // Unit under test: the check's watch of a catalog beside the outputs, each path by what a build writes there. Oracle,
  // also: the check's problem codes; by hand, the PO the repair saves is a file no build rewrites. Staged with an
  // untranslated message, so the first run fails on it alone; the source the check read, saved until reported, proves
  // the watch live, and the PO's save is awaited at its report, then the run it starts passes. Each row goes red at the
  // save's report.
  it.for([
    {
      // The configured `dist/messages/nb.po` links to `messages/nb.po` (`emptyOutDir: false` keeps the link). With the
      // link's two paths dropped together, as its own path lies in `dist`, nothing watches the PO.
      catalog: "the catalog a configured path in an output directory links to",
      prepare: (project: Project): BuildEnvironmentOptions => {
        project.write("dist/messages/.keep", "");
        symlinkSync("../../messages/nb.po", project.path("dist/messages/nb.po"));
        project.write(
          "elmera-intl.json",
          JSON.stringify({ ...CONFIG, catalogs: "dist/messages/{locale}.po" })
        );

        return { emptyOutDir: false };
      },
      copied: undefined,
      started: undefined,
    },
    {
      // `copiesIntoCatalogs`: `messages/logo.svg` is output, and the catalog beside it is not. With the whole directory
      // taken for output, by the exclusion the watch is configured with or by the check's own registration, nothing
      // watches the PO.
      catalog: "a catalog in a directory Vite copies publicDir into without emptying it",
      prepare: copiesIntoCatalogs,
      copied: "messages/logo.svg",
      started: undefined,
    },
    {
      // The same, with `public/nb.po` there as the watch starts, so a passing run would copy it over the catalog, and
      // removed once the watch is idle, before the source's save: the run that save starts registers the catalog
      // afresh. Rolldown reads its exclusion once, as the watch starts; with the catalog in it, as a file Vite copied
      // then, the PO's save is never reported.
      catalog: "a catalog Vite copied a file of publicDir over as the watch started",
      prepare: (project: Project): BuildEnvironmentOptions => {
        project.write("public/nb.po", "");

        return copiesIntoCatalogs(project);
      },
      copied: "messages/logo.svg",
      started: (project: Project) => {
        rmSync(project.path("public/nb.po"));
      },
    },
  ])("rebuilds on a repair of $catalog", async ({ prepare, copied, started }, { project }) => {
    const po = project.read(PO);
    project.write(PO, po.replace('msgstr "Hei"', 'msgstr ""'));
    const [log] = await watchBuild(project, {}, BUILD_WATCH, prepare(project));
    expect(log).toBeDefined();
    if (log === undefined) {
      return;
    }
    await expect.poll(() => quiet(log), project.guard()).toBe(true);
    expect(log.outcomes.at(-1)).toMatch(/TranslationMissing/u);
    started?.(project);
    await untilReported(project, [log], "src/page.tsx", project.read("src/page.tsx"));

    const from = log.changes.length;
    writeNewer(project, PO, po);
    await expect.poll(() => log.changes.slice(from).includes(PO), project.guard()).toBe(true);
    await expect.poll(() => log.outcomes.at(-1), project.guard()).toBe("BUNDLE_END");
    // The passing run copied `publicDir` where the row says Vite writes.
    if (copied !== undefined) {
      expect(project.read(copied)).toBe("<svg/>");
    }
  });

  // The same directory, with the catalog missing at the start: the check watches the nearest existing ancestor of its
  // path, `messages/`, recursively, which also holds the copy of `logo.svg` every passing run writes. Oracle:
  // Rolldown's poll watcher reports each change to a file the build watches, and a change it reports starts a run, so a
  // watched copy rebuilds itself in a loop. The catalog's creation is saved until reported, and its run passes and
  // copies; idle, then, as for a bundle (`vite-build-watch-catalogs.test.ts`): the source is saved as it is until
  // reported, twice, and every other reported change is the catalog's. With only the per-run registration told apart
  // from the copies, and the watch's exclusion holding no copy, the copy is reported after every run, and the test goes
  // red. Each row goes red where its comment says.
  it.for([
    {
      // `copiesIntoCatalogs` as it is.
      layout: "beside the copies",
      catalog: PO,
      prepare: () => undefined,
      copy: "messages/logo.svg",
      platform: undefined,
    },
    {
      // The copy's path a link, `messages/logo.svg -> linked/logo.svg`: Vite's copy writes the file it links to, a
      // change the poll watcher reports at that file's own path. With only the path Vite copies to excluded, the copy
      // is reported at `messages/linked/logo.svg` after every run.
      layout: "with the copy's path a link",
      catalog: PO,
      prepare: (project: Project) => {
        project.write("messages/linked/logo.svg", "before");
        symlinkSync("linked/logo.svg", project.path("messages/logo.svg"));
      },
      copy: "messages/linked/logo.svg",
      platform: undefined,
    },
    {
      // The copy's path held by `messages/Logo.svg`, on a volume that folds case: macOS's default, so run there alone,
      // where `messages/logo.svg` must name it. Vite's copy writes that file, reported in its own case. With only the
      // path as Vite spells it excluded, the copy is reported at `messages/Logo.svg` after every run.
      layout: "with the copy's path spelled in another case on disk",
      catalog: PO,
      prepare: (project: Project) => {
        project.write("messages/Logo.svg", "before");
        expect(existsSync(project.path("messages/logo.svg"))).toBe(true);
      },
      copy: "messages/Logo.svg",
      platform: "darwin",
    },
    {
      // The catalogs configured in `messages/assets/`, which Vite copies `public/assets`, a link to an empty
      // directory, into: a directory, as Vite stats it through the link. With `public/assets` taken for a file, the
      // exclusion holds `messages/assets` itself, so the check's watch of it is dropped, and the catalog's creation
      // is never reported.
      layout: "in a directory Vite copies a linked directory of publicDir into",
      catalog: "messages/assets/nb.po",
      prepare: (project: Project) => {
        mkdirSync(project.path("shared-assets"));
        mkdirSync(project.path("messages/assets"));
        symlinkSync("../shared-assets", project.path("public/assets"));
        project.write(
          "elmera-intl.json",
          JSON.stringify({ ...CONFIG, catalogs: "messages/assets/{locale}.po" })
        );
      },
      copy: "messages/logo.svg",
      platform: undefined,
    },
  ])(
    "rebuilds on a catalog created in a directory Vite copies publicDir into, $layout, and not on the copies",
    async ({ catalog, prepare, copy, platform }, { project, skip }) => {
      if (platform !== undefined && process.platform !== platform) {
        skip();
      }
      const po = project.read(PO);
      rmSync(project.path(PO));
      const build = copiesIntoCatalogs(project);
      prepare(project);
      const [log] = await watchBuild(project, {}, BUILD_WATCH, build);
      expect(log).toBeDefined();
      if (log === undefined) {
        return;
      }
      await expect.poll(() => quiet(log), project.guard()).toBe(true);
      expect(log.outcomes.at(-1)).toContain("elmera-intl check failed");

      await untilReported(project, [log], catalog, po);
      expect(project.read(copy)).toBe("<svg/>");
      const source = project.read("src/page.tsx");
      await untilReported(project, [log], "src/page.tsx", source);
      await untilReported(project, [log], "src/page.tsx", source);

      expect({
        last: log.outcomes.at(-1),
        changes: log.changes.filter((change) => change !== "src/page.tsx" && change !== catalog),
      }).toEqual({ last: "BUNDLE_END", changes: [] });
    }
  );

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
    {
      // And where Vite copies `publicDir` into that `dir`, against the root, wherever Rolldown writes (vite 8.3.4,
      // `getResolvedOutDirs`): `out/main.js` is the public file's copy, which each build rewrites.
      sources: "the sources, but no file Vite copies into an output directory relative to the root",
      prepare: (project: Project) => {
        project.write("public/main.js", "export const answer = 42;\n");

        return withBundles(project, ["build/out", "out"]);
      },
      build: (project: Project): BuildEnvironmentOptions => {
        const options = bundleBuild(() => ({ dir: "out" }))(project);

        return { ...options, rolldownOptions: { ...options.rolldownOptions, cwd: project.path("build") } };
      },
      ok: true,
    },
    {
      // But not where Vite neither empties that `dir` nor copies `publicDir` into it: there only Rolldown writes, at
      // `bundler/messages`, and `messages/` against the root is the catalogs' own directory, whose PO is watched.
      sources:
        "the catalog in a directory an output directory names only against the root, where Vite writes nothing",
      prepare: (project: Project) => {
        const { watched, unwatched } = withBundles(project, ["bundler/messages"]);

        return { watched: [...watched, canonicalPath(project, PO)], unwatched };
      },
      build: (project: Project): BuildEnvironmentOptions => {
        const options = bundleBuild(() => ({ dir: "messages" }))(project);

        return {
          ...options,
          copyPublicDir: false,
          rolldownOptions: { ...options.rolldownOptions, cwd: project.path("bundler") },
        };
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
  // `catalogWatch` in `vite-build-watch-catalogs.test.ts` explains): of two identical tasks, the second resolves the
  // import after the first one's copy, to the copy itself, which is no configured catalog either. Two rules each keep
  // the link's own path out: the outputs matched at `dist` as configured (by the exclusion and `isBuilt` alike), and
  // `isBuilt`'s match through the links of the path's directory. With neither, the link's own path is watched, and the
  // test goes red on that path among the changes, and the import also on its failed runs.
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

// What the check's buildStart registers in the first run of a `vite build --watch` on `watch` and `build`, with `more`
// plugins after intl()'s, whose check passes.
async function checkRegistrations(
  project: Project,
  watch: BuildEnvironmentOptions["watch"],
  build: BuildEnvironmentOptions,
  more: ReadonlyArray<Plugin>
): Promise<ReadonlySet<string>> {
  const { plugins, watched } = recordWatchFiles();
  const [log] = await watchBuild(
    project,
    { plugins: [...plugins, ...more], builder: { sharedConfigBuild: true } },
    watch,
    build
  );
  if (log === undefined) {
    throw new Error("expected one environment's watch build");
  }
  await expect.poll(() => quiet(log), project.guard()).toBe(true);
  expect(log.outcomes.at(-1)).toBe("BUNDLE_END");

  return watched;
}

// Unit under test: what the check's buildStart registers for a configured catalog path that is a link (#188): the
// directory holding it, at its path as named and its real path, only for the native watcher on macOS, which watches a
// link at its target and so reports a rename over it only through its directory; not on the poll watcher, which stats
// the link's own path, nor on Linux's inotify, which watches each registered path's directory already, nor for a
// catalog path that is no link, nor where the directory holds an output directory at its configured path (`outDir:
// "messages/output"`, a link to `../dist`), whose writes it would report, nor for a formats module that is a link,
// which is no catalog, nor where a plugin's Rolldown `options` hook turns polling on after Vite resolved the build's
// watch (Rolldown polls on the options its hooks return). Asserted on what the hook passes to `addWatchFile` in the
// first run (`recording`), with no wait on an event: FSEvents may replace a rename's event with a rescan notice, which
// Rolldown 1.2.19 drops, as `watch-native.test.ts` keeps macOS out of its native test for. Oracle, by hand: the
// directories each row's project holds, and the platform it runs on. The catalog plugin's load registers the same for
// the PO an entry imports through the link (`vite-build-watch-catalogs.test.ts`). With no directory registered (the
// plugin before this registration), the macOS rows on the default watcher that expect it go red; with it registered
// whatever the watcher, the poll rows go red everywhere and the default ones on Linux; with it registered for every
// catalog, the row of a plain catalog; with the outputs matched at their real paths alone, the row of the output beside
// the link, on macOS; with it registered for every catalog input, the formats module's row, and with the watcher read
// from Vite's resolved config, the row of the plugin's polling, both on macOS.
describe("build watch registration of a linked catalog's directory", { timeout: 15_000 }, () => {
  const holding = (project: Project) => (FSEVENTS ? [canonicalPath(project, "messages")] : []);
  const none = (_project: Project): Array<string> => [];

  it.for([
    {
      catalog: "a linked catalog path",
      hook: "the check",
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
      registers: "no directory",
      watcher: "the poll watcher",
      watch: BUILD_WATCH,
      prepare: linkedOnly,
      expected: none,
    },
    {
      catalog: "a catalog path that is no link",
      hook: "the check",
      registers: "no directory",
      watcher: "the default watcher",
      watch: {},
      prepare: (_project: Project): BuildEnvironmentOptions => ({}),
      expected: none,
    },
    {
      catalog: "a linked catalog path beside the output directory configured through a link",
      hook: "the check",
      registers: "no directory",
      watcher: "the default watcher",
      watch: {},
      prepare: linkedBesideOutput,
      expected: none,
    },
    {
      // The configured catalog path no link, the formats module one: a catalog input that is no catalog.
      catalog: "a linked formats module",
      hook: "the check",
      registers: "no directory",
      watcher: "the default watcher",
      watch: {},
      prepare: (project: Project): BuildEnvironmentOptions => {
        project.write("shared/formats.ts", moneyFormats("NOK"));
        project.write("settings/.keep", "");
        symlinkSync("../shared/formats.ts", project.path("settings/formats.ts"));
        project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, formats: "settings/formats.ts" }));

        return {};
      },
      expected: none,
    },
    {
      catalog: "a linked catalog path",
      hook: "the check",
      registers: "no directory",
      watcher: "the poll watcher of an options hook",
      watch: {},
      more: [pollingOptions()],
      prepare: linkedOnly,
      expected: none,
    },
  ])(
    "registers $registers for $catalog from $hook, on $watcher",
    async ({ watch, more = [], prepare, expected }, { project }) => {
      const build = prepare(project);
      const registered = await checkRegistrations(project, watch, build, more);

      expect(directories(registered).toSorted()).toEqual(expected(project).toSorted());
    }
  );
});
