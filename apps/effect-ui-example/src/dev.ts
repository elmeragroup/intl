// The dev entry (`pnpm dev`), run under `node --watch-path=src --watch-path=node_modules/@elmeragroup/intl/dist`: build
// the client in development mode to dist-dev, then serve it, so the server listens only once the bundle it names
// exists. dist-dev is its own directory, so dev never overwrites the production build in dist that `pnpm start` and the
// specs serve.
//
// Each round first copies the app's inputs (src and the configs the build reads) into a snapshot directory of its own,
// then builds the client from the snapshot and loads the server from it, so the page and the client bundle hold one
// revision of every input: the POs, formats.ts and any other module both sides import. A save during the round changes
// the app's own files, never the snapshot, and starts the next round.
//
// Two watches start a new round, each rebuilding the client before the port opens again, so a page is never served
// beside a client bundle that is missing or stale:
// - A change under src (a PO among them) or to the linked package: node restarts the whole process.
// - A change to a config the build reads (vite.config.ts, elmera-intl.json, tsconfig.json): this process starts the
//   round itself.
//   node's `--watch-path` cannot hold these: it follows a single file by its inode, which an editor's atomic save (a
//   temp file renamed over the original) replaces, so it stops seeing the file after the first such save. A watch on
//   the app's directory lasts, and a non-recursive one never sees the builds and snapshots it causes (dist-dev,
//   .cache, .turbo).
// A build that fails is logged and waits for the next change, on either watch.
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

import type * as Server from "./server.ts";

/** The client's development build failed: a source that does not compile, or a PO or config that does not. */
class ClientBuildFailed extends Schema.TaggedError<ClientBuildFailed>()("ClientBuildFailed", {
  /** Vite's error. */
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "the client's development build failed; fix the error above and save to retry";
  }
}

/** The snapshot's server module did not load: a source Node cannot run, or a module it imports that fails. */
class ServerLoadFailed extends Schema.TaggedError<ServerLoadFailed>()("ServerLoadFailed", {
  /** Node's error. */
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "the server's modules did not load; fix the error above and save to retry";
  }
}

const APP_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLIENT_DIR = new URL("../dist-dev/", import.meta.url);

// The rounds' snapshots, in the app's .cache, which git, lint and format ignore. Not under node_modules/.cache: Node
// refuses to strip the types of a file under node_modules, so it could not run the snapshot's server. Module resolution
// walks up from the snapshot to the app's package.json and node_modules either way.
const SNAPSHOTS = join(APP_DIR, ".cache", "dev");

// The files in the app's directory besides src that the snapshot copies and the config watch follows: the configs the
// build reads and the tsconfig Vite reads its compiler options from. Every app-root file the build or the server reads,
// including a module that vite.config.ts imports, belongs in this list.
const BUILD_CONFIGS = ["vite.config.ts", "elmera-intl.json", "tsconfig.json"] as const;

const isBuildConfig = (path: string): boolean => BUILD_CONFIGS.some((config) => config === basename(path));

// A copy of the inputs in a new directory, which the round builds and serves from. Its name is new on every round, so
// the server's modules load afresh from it rather than from Node's module cache, which holds a module by its URL.
// Earlier rounds' snapshots are removed first, since a process that node --watch stops leaves its last one behind. A
// file copied while it was half-written is harmless: the write that completes it starts the next round. The app's
// node_modules is linked beside the copy, not copied, so a path the stylesheet names from src (its `@source` on the
// installed fuse-effect, src/styles.css) resolves in the snapshot as in the app.
const snapshot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(SNAPSHOTS, { recursive: true, force: true });
  yield* fs.makeDirectory(SNAPSHOTS, { recursive: true });
  const dir = yield* fs.makeTempDirectory({ directory: SNAPSHOTS });
  yield* Effect.forEach(
    ["src", ...BUILD_CONFIGS],
    (input) => fs.copy(join(APP_DIR, input), join(dir, input)),
    {
      discard: true,
    }
  );
  yield* fs.symlink(join(APP_DIR, "node_modules"), join(dir, "node_modules"));

  return dir;
});

// `vite build --mode development` of the snapshot into dist-dev: its vite.config.ts compiles the catalogs as they are
// (no check), as the server does. `emptyOutDir: false` keeps the earlier builds' chunks: a page that loaded the previous
// `client.js` still finds its catalog chunks, which a rebuild would otherwise delete before the page asks for them. The
// chunks' names hold their content's hash, so the builds never clash; only the entry and the stylesheet, `client.js`
// and `client.css`, whose names are fixed, are overwritten. dist-dev is dev's alone, and `clean` removes it.
const buildClient = (root: string) =>
  Effect.tryPromise({
    try: () =>
      build({
        root,
        mode: "development",
        logLevel: "warn",
        build: { outDir: fileURLToPath(CLIENT_DIR), emptyOutDir: false },
      }),
    catch: (cause) => new ClientBuildFailed({ cause }),
  });

// The snapshot's server module, at a URL no earlier round loaded, so it and every app module it imports read the
// snapshot.
const loadServer = (root: string) =>
  Effect.tryPromise({
    // SAFETY: the snapshot's copy of ./server.ts, whose type is the original's; the type-check reads the original.
    try: () => import(pathToFileURL(join(root, "src", "server.ts")).href) as Promise<typeof Server>,
    catch: (cause) => new ServerLoadFailed({ cause }),
  });

// One round: the snapshot taken, the client built from it, then the snapshot's server over that build, until a config
// change interrupts it. Any failure is logged, and the process waits for the next change. The build itself is
// uninterruptible: a change during it waits for it to end, so two builds never write dist-dev at once.
const buildAndServe = Effect.gen(function* () {
  const root = yield* snapshot;
  yield* Effect.uninterruptible(buildClient(root));
  const { appLayer } = yield* loadServer(root);

  return yield* Layer.launch(appLayer(CLIENT_DIR));
}).pipe(Effect.catchCause((cause) => Effect.logError(cause)));

// Each save of a build config, after the editor's writes settle (an atomic save is a create and a rename).
const configChanges = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  return fs.watch(APP_DIR).pipe(Stream.filter((event) => isBuildConfig(event.path)));
}).pipe(Stream.unwrap, Stream.debounce("100 millis"));

Stream.make("start").pipe(
  Stream.concat(configChanges),
  Stream.switchMap(() => Stream.fromEffect(buildAndServe)),
  Stream.runDrain,
  Effect.provide(NodeFileSystem.layer),
  NodeRuntime.runMain
);
