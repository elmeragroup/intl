// The build watch tests' shared fixtures (`vite-build-watch.test.ts`, `vite-build-watch-catalogs.test.ts`): the
// configured catalog as a link, the paths a hook passes to `addWatchFile`, the directories among them, and a build
// watch that polls by a plugin's say alone.
import { realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { BuildEnvironmentOptions, Plugin } from "vite";

import type { Project } from "./project-fixture";
import { BUILD_WATCH } from "./vite-project";

// The PO every catalog import compiles, as the watcher reports it.
export const PO = "messages/nb.po";

// The configured catalog path as a link to a PO elsewhere in the project (#188): `messages/nb.po -> ../shared/nb.po`.
// Returns the PO's text.
export function linkCatalog(project: Project): string {
  const po = project.read(PO);
  project.write("shared/nb.po", po);
  rmSync(project.path(PO));
  symlinkSync("../shared/nb.po", project.path(PO));

  return po;
}

// `relative` under the project's canonical root: Vite resolves its root through links, so the check's sources are
// joined to it.
export function canonicalPath(project: Project, relative: string): string {
  return join(realpathSync(project.root), relative);
}

// A hook's `context`, with each path passed to its `addWatchFile` recorded in `watched` as the call goes on to the real
// context.
export function recording<Context extends { addWatchFile: (id: string) => void }>(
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

// The directories among `paths`, each as registered (one reached through a link included).
export function directories(paths: ReadonlySet<string>): Array<string> {
  return [...paths].filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true);
}

// Whether the build watch here runs the native watcher on macOS, the one that watches a link at its target.
export const FSEVENTS = process.platform === "darwin";

// The configured catalog path as a link (`linkCatalog`), built with the default options.
export function linkedOnly(project: Project): BuildEnvironmentOptions {
  linkCatalog(project);

  return {};
}

// The configured catalog path as a link (`linkCatalog`) beside the output directory, configured through a link there
// (`outDir: "messages/output"`, `messages/output -> ../dist`).
export function linkedBesideOutput(project: Project): BuildEnvironmentOptions {
  linkCatalog(project);
  project.write("dist/.keep", "");
  symlinkSync("../dist", project.path("messages/output"));

  return { outDir: "messages/output" };
}

// A plugin whose Rolldown `options` hook turns the build watch's polling on (at the tests' own interval), after Vite
// resolved the build's config, whose `build.watch` it leaves as configured: Rolldown polls on the options its hooks
// return.
export function pollingOptions(): Plugin {
  return {
    name: "polling-options",
    options(input) {
      return input.watch === false
        ? null
        : {
            ...input,
            watch: { ...input.watch, watcher: { ...input.watch?.watcher, ...BUILD_WATCH.watcher } },
          };
    },
  };
}
