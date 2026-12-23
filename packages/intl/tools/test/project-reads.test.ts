import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PathFilter from "effect/PathFilter";
import * as PlatformError from "effect/PlatformError";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";

import { nodeSyncError, platformFailed } from "../src/catalog-files";
import type { ScanResult } from "../src/project";
import { scanProject, SourceCaches, SourceDiscovery } from "../src/project";
import { loadFormats } from "../src/project-formats";
import { ProjectFormats } from "../src/project-formats-service";
import { NodePlatform } from "../src/project-services";
import { openProject } from "./project-fixture";

// Each test owns its project (see `Project`).
const it = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-reads-", task.timeout);
  onCleanup(close);

  return project;
});

// Unit under test: the file-system boundary's mapping of a failed read to text. Oracle: Node's synchronous read, as
// the layer 5 CLI (963d3e4) printed it, as literals: `readFileSync` of a directory never names its path, and a NUL in
// a path is Node's own TypeError text. The inputs are the failures Node's asynchronous read reports: on Linux its
// EISDIR names the path, and effect's FileSystem prefixes an argument it rejects with `FileSystem.readFile: `.
test("words a failed read as Node's synchronous read does", () => {
  const eisdir = PlatformError.systemError({
    _tag: "BadResource",
    module: "FileSystem",
    method: "readFile",
    pathOrDescriptor: "/app/elmera-intl.json",
    syscall: "read",
    cause: Object.assign(
      new Error("EISDIR: illegal operation on a directory, read '/app/elmera-intl.json'"),
      {
        errno: -21,
        code: "EISDIR",
        syscall: "read",
        path: "/app/elmera-intl.json",
      }
    ),
  });
  const enoent = PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method: "readFile",
    pathOrDescriptor: "/app/f.ts",
    syscall: "open",
    cause: Object.assign(new Error("ENOENT: no such file or directory, open '/app/f.ts'"), {
      errno: -2,
      code: "ENOENT",
      syscall: "open",
      path: "/app/f.ts",
    }),
  });
  const nul = PlatformError.badArgument({
    module: "FileSystem",
    method: "readFile",
    description:
      "The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received '/app/f\\x00.ts'",
  });

  expect([nodeSyncError(eisdir), nodeSyncError(enoent), nodeSyncError(nul)].map(String)).toEqual([
    "Error: EISDIR: illegal operation on a directory, read",
    "Error: ENOENT: no such file or directory, open '/app/f.ts'",
    "TypeError: The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received '/app/f\\x00.ts'",
  ]);
});

// The formats module's reads through Node's file system, counted, with a test's edits staged around the real read:
// `before(read)` runs before the read reaches the disk, `after(read)` once it has, each given the read's number.
type Staging = { readonly before?: (read: number) => void; readonly after?: (read: number) => void };
const stagedReads = (module: string, staging: Staging = {}) => {
  let reads = 0;
  const layer = Layer.effect(
    FileSystem.FileSystem,
    FileSystem.FileSystem.useSync((live) => ({
      ...live,
      readFile: (path: string) =>
        path === module
          ? Effect.sync(() => {
              reads += 1;
              staging.before?.(reads);

              return reads;
            }).pipe(
              Effect.flatMap((read) =>
                live.readFile(path).pipe(Effect.tap(() => Effect.sync(() => staging.after?.(read))))
              )
            )
          : live.readFile(path),
    }))
  ).pipe(Layer.provide(NodePlatform));

  return { layer, reads: () => reads };
};
const configFor = (root: string, formats: string) => ({
  root,
  include: ["src/**"],
  exclude: [],
  catalogs: "messages/{locale}.po",
  locales: ["nb"],
  inherits: new Map(),
  formats,
});
// Two loads by one `ProjectFormats`, so the second can hit its memo.
const loadTwice = (layer: Layer.Layer<FileSystem.FileSystem>, config: ReturnType<typeof configFor>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const formats = yield* ProjectFormats;

      return [yield* formats.load(config), yield* formats.load(config)] as const;
    }).pipe(Effect.provide(ProjectFormats.layer.pipe(Layer.provide(layer))))
  );
const problemOf = (loaded: { readonly _tag: string; readonly problem?: { readonly message: string } }) =>
  loaded._tag === "ConfigInvalid" ? loaded.problem?.message : loaded._tag;
const moneyIn = (currency: string) =>
  `export const formats = { number: { money: { style: "currency", currency: "${currency}" } } };\n`;
const NOK = { _tag: "Formats", formats: { number: { money: { style: "currency", currency: "NOK" } } } };
const REFUSED = "cannot load: the formats module changed while Node loaded it, on all 3 attempts in total";

// Unit under test: `ProjectFormats.load` and its memo, through Node's file system, with an edit that the evaluation
// alone sees: the module changes right after the service reads it (before the child's import) and is restored before
// any later read, as an editor's save and undo would (#17). The edit changes the formats; the module's kind (an
// untyped `.js` whose format Node decides from its bytes, CommonJS turned ESM); leaves a partial save Node cannot
// strip (its load throws); or deletes the module (its resolution throws). Oracle: the contract by hand: no evaluation
// of bytes other than the text read is returned or memoized, so both loads return the formats of the text on disk at
// every read (NOK).
it.for([
  { kind: "formats", file: "intl-formats.ts", original: moneyIn("NOK"), edit: moneyIn("SEK") },
  {
    kind: "module kind",
    file: "untyped/intl-formats.js",
    original: `if (typeof exports === "object") exports.formats = { number: { money: { style: "currency", currency: "NOK" } } };\n`,
    edit: "export const formats = {};\n",
  },
  {
    kind: "partial save",
    file: "intl-formats.ts",
    original: moneyIn("NOK"),
    edit: "export const formats = {\n",
  },
  { kind: "deletion", file: "intl-formats.ts", original: moneyIn("NOK"), edit: undefined },
])(
  "never memoizes an evaluation of an edit only the import would see ($kind)",
  async (edited, { project }) => {
    project.write(edited.file, edited.original);
    const module = project.path(edited.file);
    let staged = false;
    const reads = stagedReads(module, {
      before: (read) => {
        if (read > 1) {
          writeFileSync(module, edited.original);
        }
      },
      after: (read) => {
        if (read === 1) {
          if (edited.edit === undefined) {
            rmSync(module);
          } else {
            writeFileSync(module, edited.edit);
          }
          staged =
            edited.edit === undefined ? !existsSync(module) : project.read(edited.file) === edited.edit;
        }
      },
    });
    const loads = await loadTwice(reads.layer, configFor(project.root, module));

    expect({ staged, loads, disk: project.read(edited.file) }).toEqual({
      staged: true,
      loads: [NOK, NOK],
      disk: edited.original,
    });
  }
);

// `moneyIn` with its currency declared before the export: outside the subset read without Node, so Node evaluates it.
const evaluatedMoneyIn = (currency: string) =>
  `const currency = "${currency}";\nexport const formats = { number: { money: { style: "currency", currency } } };\n`;

// Unit under test: `ProjectFormats.load`, as above, while something else writes to the evaluating Node's stderr first
// (NODE_DEBUG=esm logs the loader's work there). The refusal is carried on the exit code and stdout, never stderr.
// Oracle: the contract by hand: the edit is refused and read again, so both loads return NOK.
it("refuses an edit while Node writes to stderr first", async ({ project }) => {
  vi.stubEnv("NODE_DEBUG", "esm");
  project.write("intl-formats.ts", evaluatedMoneyIn("NOK"));
  const module = project.path("intl-formats.ts");
  const reads = stagedReads(module, {
    before: (read) => {
      if (read > 1) {
        writeFileSync(module, evaluatedMoneyIn("NOK"));
      }
    },
    after: (read) => {
      if (read === 1) {
        writeFileSync(module, evaluatedMoneyIn("SEK"));
      }
    },
  });
  const loads = await loadTwice(reads.layer, configFor(project.root, module)).finally(() =>
    vi.unstubAllEnvs()
  );

  // The first load refused and read again; the second is a memo hit.
  expect({ reads: reads.reads(), loads }).toEqual({ reads: 3, loads: [NOK, NOK] });
});

// Unit under test: `loadFormats`, the loaders' load, on each module format the config admits (FORMATS_MODULE). The
// child evaluates the module only when Node's own load of it, which decides the format, read the text the parent read.
// Oracle: the export as each module writes it: type stripping for the TypeScript ones, ESM for an untyped `.js`,
// CommonJS for a `.js` under a `"type": "commonjs"` package (with a byte order mark too, which Node strips for
// CommonJS and the comparison keeps on both sides), and a module through a symlinked directory, which Node resolves to
// its real path.
it.for([
  [
    "intl-formats.ts",
    `type C = string;\nexport const formats = { number: { money: { style: "currency", currency: "NOK" as C } } };\n`,
  ],
  [
    "intl-formats.mts",
    `type C = string;\nexport const formats = { number: { money: { style: "currency", currency: "NOK" as C } } };\n`,
  ],
  [
    "intl-formats.mjs",
    `export const formats = { number: { money: { style: "currency", currency: "NOK" } } };\n`,
  ],
  [
    "intl-formats.js",
    `export const formats = { number: { money: { style: "currency", currency: "NOK" } } };\n`,
  ],
  [
    "linked/intl-formats.ts",
    `export const formats = { number: { money: { style: "currency", currency: "NOK" } } };\n`,
  ],
  [
    "cjs/intl-formats.js",
    `exports.formats = { number: { money: { style: "currency", currency: "NOK" } } };\n`,
  ],
  ["cjs/bom.js", `\uFEFFexports.formats = { number: { money: { style: "currency", currency: "NOK" } } };\n`],
] as const)("loads the formats module %s", ([file, module], { project }) => {
  if (file.startsWith("cjs/")) {
    project.write("cjs/package.json", `{ "type": "commonjs" }\n`);
  }
  if (file.startsWith("linked/")) {
    project.write(file.replace("linked/", "real/"), module);
    symlinkSync("real", project.path("linked"));
  } else {
    project.write(file, module);
  }

  expect(
    loadFormats({
      root: project.root,
      include: ["src/**"],
      exclude: [],
      catalogs: "messages/{locale}.po",
      locales: ["nb"],
      inherits: new Map(),
      formats: project.path(file),
    })
  ).toEqual({ _tag: "Formats", formats: { number: { money: { style: "currency", currency: "NOK" } } } });
});

// Unit under test: `ProjectFormats.load`, on a module that changes after every read (an editor saving it over and over).
// Oracle: the contract by hand: each evaluation is refused, the load reads and evaluates the module 3 times in all and
// then reports it, and keeps nothing, so a load once it holds still returns its formats.
it("reports a module that changes while Node loads it on every attempt, and keeps nothing", async ({
  project,
}) => {
  project.write("intl-formats.ts", moneyIn("NOK"));
  const module = project.path("intl-formats.ts");
  let editing = true;
  let firstReads = 0;
  const reads = stagedReads(module, {
    after: (read) => {
      if (editing) {
        writeFileSync(module, moneyIn(read % 2 === 0 ? "NOK" : "SEK"));
      }
    },
  });
  const [changing, held] = await Effect.runPromise(
    Effect.gen(function* () {
      const formats = yield* ProjectFormats;
      const first = yield* formats.load(configFor(project.root, module));
      firstReads = reads.reads();
      editing = false;
      writeFileSync(module, moneyIn("NOK"));

      return [first, yield* formats.load(configFor(project.root, module))] as const;
    }).pipe(Effect.provide(ProjectFormats.layer.pipe(Layer.provide(reads.layer))))
  );

  expect({ reads: firstReads, changing: problemOf(changing), held }).toEqual({
    reads: 3,
    changing: REFUSED,
    held: NOK,
  });
});

// Unit under test: `ProjectFormats.load`, on a stable module that throws the refusal's own sentence. A refusal is the
// evaluating Node's own signal (exit 75 with its payload on stdout), never a module's error text, so this is the
// module's own failure. Oracle: the contract by hand: one read per load, its error reported as it is.
it("reports a module that throws the refusal's sentence as its own error, without retrying", async ({
  project,
}) => {
  project.write(
    "intl-formats.ts",
    `throw new Error("the formats module changed while Node loaded it");\nexport const formats = {};\n`
  );
  const reads = stagedReads(project.path("intl-formats.ts"));
  const [first] = await loadTwice(reads.layer, configFor(project.root, project.path("intl-formats.ts")));

  expect({ reads: reads.reads(), first: problemOf(first) }).toEqual({
    reads: 2,
    first: "cannot load: Error: the formats module changed while Node loaded it",
  });
});

// Unit under test: `ProjectFormats.load`, on a module that fakes the refusal signal (its payload on stdout, then exit
// 75). Oracle: the contract by hand: a fake can only cost retries and a report, never a kept result: 3 reads per load,
// each load reported, so the second load reads 3 times again.
it("lets a module faking the refusal cause only retries and a report", async ({ project }) => {
  project.write(
    "intl-formats.ts",
    `import { writeSync } from "node:fs";\nwriteSync(1, JSON.stringify({ elmeraIntlRefused: "the formats module changed while Node loaded it" }));\nprocess.exit(75);\nexport const formats = {};\n`
  );
  const reads = stagedReads(project.path("intl-formats.ts"));
  const loads = await loadTwice(reads.layer, configFor(project.root, project.path("intl-formats.ts")));

  expect({ reads: reads.reads(), loads: loads.map((loaded) => problemOf(loaded)) }).toEqual({
    reads: 6,
    loads: [REFUSED, REFUSED],
  });
});

// Unit under test: both formats memos, `ProjectFormats.load` and the loaders' `loadFormats`, on a module that loads but
// is invalid for a cause outside its own text: it re-exports formats from a module that holds none yet. Oracle: the
// contract by hand: only valid formats are kept, so once the other module holds them the same, unedited module loads.
it("keeps no invalid formats, so a module whose import is fixed loads unedited", async ({ project }) => {
  const formats = { number: { money: { style: "currency", currency: "NOK" } } };
  const setUp = (name: string) => {
    project.write(`${name}/intl-formats.ts`, `export { formats } from "./dep.ts";\n`);
    project.write(`${name}/dep.ts`, "export const formats = 5;\n");

    return configFor(project.root, project.path(`${name}/intl-formats.ts`));
  };
  const fix = (name: string) => {
    project.write(`${name}/dep.ts`, `export const formats = ${JSON.stringify(formats)};\n`);
  };
  const service = setUp("service");
  const loader = setUp("loader");

  const viaService = await Effect.runPromise(
    Effect.gen(function* () {
      const loaded = yield* ProjectFormats;
      const before = yield* loaded.load(service);
      fix("service");

      return [before, yield* loaded.load(service)] as const;
    }).pipe(Effect.provide(ProjectFormats.layer.pipe(Layer.provide(NodePlatform))))
  );
  const before = loadFormats(loader);
  fix("loader");
  const viaLoader = [before, loadFormats(loader)] as const;

  expect([viaService, viaLoader].map(([first, second]) => [first._tag, second])).toEqual([
    ["ConfigInvalid", { _tag: "Formats", formats }],
    ["ConfigInvalid", { _tag: "Formats", formats }],
  ]);
});

// Unit under test: both formats memos, `ProjectFormats.load` (through Node's file system) and the loaders' `loadFormats`,
// on a module whose evaluation fails for a cause outside its own text: it imports a module not there yet. Oracle: the
// settled contract by hand: a failed evaluation is re-run on every load, but only while the module is broken, so once
// the import exists the next load of the same, unedited module returns its formats.
it("keeps no failed evaluation, so a module whose import appears loads unedited", async ({ project }) => {
  const formats = { number: { money: { style: "currency", currency: "NOK" } } };
  const config = (name: string) => {
    project.write(
      `${name}/intl-formats.ts`,
      `import { currency } from "./dep.ts";\nexport const formats = { number: { money: { style: "currency", currency } } };\n`
    );

    return {
      root: project.root,
      include: ["src/**"],
      exclude: [],
      catalogs: "messages/{locale}.po",
      locales: ["nb"],
      inherits: new Map(),
      formats: project.path(`${name}/intl-formats.ts`),
    };
  };
  const dep = (name: string) => {
    project.write(`${name}/dep.ts`, `export const currency = "NOK";\n`);
  };
  const service = config("service");
  const loader = config("loader");

  const viaService = await Effect.runPromise(
    Effect.gen(function* () {
      const loaded = yield* ProjectFormats;
      const before = yield* loaded.load(service);
      dep("service");

      return [before, yield* loaded.load(service)] as const;
    }).pipe(Effect.provide(ProjectFormats.layer.pipe(Layer.provide(NodePlatform))))
  );
  const before = loadFormats(loader);
  dep("loader");
  const viaLoader = [before, loadFormats(loader)] as const;

  expect([viaService, viaLoader].map(([first, second]) => [first._tag, second])).toEqual([
    ["ConfigInvalid", { _tag: "Formats", formats }],
    ["ConfigInvalid", { _tag: "Formats", formats }],
  ]);
});

// An in-memory file system holding one source, `/memory/src/example.ts`.
const SOURCE = `import { msg } from "@elmeragroup/intl/react";\nexport const M = msg("Hello");\n`;
const directoryInfo = (type: FileSystem.File.Type): FileSystem.File.Info => ({
  type,
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  mode: 0o644,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  blksize: Option.none(),
  blocks: Option.none(),
});
const missing = (method: string, path: string) =>
  PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method, pathOrDescriptor: path });
const TREE = new Map<string, ReadonlyArray<FileSystem.DirectoryEntry>>([
  ["/memory", [{ name: "src", type: "Directory" }]],
  ["/memory/src", [{ name: "example.ts", type: "File" }]],
]);
const IN_MEMORY: Layer.Layer<FileSystem.FileSystem> = Layer.succeed(
  FileSystem.FileSystem,
  FileSystem.make({
    ...FileSystem.makeNoop({}),
    access: (path) =>
      TREE.has(path) || path === "/memory/src/example.ts"
        ? Effect.void
        : Effect.fail(missing("access", path)),
    stat: (path) =>
      TREE.has(path)
        ? Effect.succeed(directoryInfo("Directory"))
        : path === "/memory/src/example.ts"
          ? Effect.succeed(directoryInfo("File"))
          : Effect.fail(missing("stat", path)),
    readDirectoryEntries: (path) => {
      const entries = TREE.get(path);

      return entries === undefined
        ? Effect.fail(missing("readDirectoryEntries", path))
        : Effect.succeed(entries);
    },
    readFile: (path) =>
      path === "/memory/src/example.ts"
        ? Effect.succeed(new TextEncoder().encode(SOURCE))
        : Effect.fail(missing("readFile", path)),
  })
);

// Discovery by the supplied file system's own `glob`, for a file system that is not the host's disk. The selection is
// built from rules, never from `!`-prefixed strings, so an include pattern is a pattern whatever its first character.
// As `glob` read them before effect 4.2: the include's wildcards skip dot names, each exclude's match them, and an
// excluded directory is not walked (`exclude`'s default barrier); excludes come after the include, so they win.
const GLOB_DISCOVERY: Layer.Layer<SourceDiscovery, never, FileSystem.FileSystem> = Layer.effect(
  SourceDiscovery,
  FileSystem.FileSystem.useSync((files) => ({
    find: (root: string, pattern: string, exclude: ReadonlyArray<string>) =>
      files
        .glob(
          PathFilter.select([
            PathFilter.include(pattern, { dot: false }),
            ...exclude.map((excluded) => PathFilter.exclude(excluded)),
          ]),
          { root }
        )
        .pipe(Effect.mapError(platformFailed("scan"))),
  }))
);

// Unit under test: `scanProject` on a file system that is not the host's disk. Oracle: the contract by hand: the scan
// finds its sources through the supplied file system, so the one source it holds is scanned and its include pattern
// matches; no `/memory` exists on the host's disk, so a walk of the disk would report `IncludeUnmatched`.
test("scans the sources of a file system that is not the host's disk", async () => {
  const scanned = await Effect.runPromise(
    scanProject({
      root: "/memory",
      include: ["src/**/*.ts"],
      exclude: [],
      catalogs: "messages/{locale}.po",
      locales: ["nb"],
      inherits: new Map(),
      formats: undefined,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(GLOB_DISCOVERY, SourceCaches.layer).pipe(
          Layer.provideMerge(Layer.merge(IN_MEMORY, NodePath.layerPosix))
        )
      )
    )
  );

  expect(scanned).toEqual({
    _tag: "Scanned",
    messages: [
      { key: "Hello", source: "Hello", context: undefined, references: ["src/example.ts"], comments: [] },
    ],
    unmatched: [],
    sources: ["/memory/src/example.ts"],
  });
});

// A Win32 file system holding one source, `C:\memory\src\example.ts`, as Windows paths alone: its walk answers in
// `FileSystem.glob`'s terms (root-relative, `/`-separated), and every other operation knows only the backslashed path.
const WIN32_SOURCE = "C:\\memory\\src\\example.ts";
const win32Stat = Effect.fn("Win32.stat")(function* (path: string) {
  return path === WIN32_SOURCE ? directoryInfo("File") : yield* missing("stat", path);
});
const WIN32: Layer.Layer<FileSystem.FileSystem> = Layer.succeed(FileSystem.FileSystem, {
  ...FileSystem.makeNoop({}),
  // Its walk of `C:\memory`: the source, which it finds by its own path, when the filter keeps `src/example.ts`.
  glob: Effect.fn("Win32.glob")(function* (
    input: PathFilter.Input,
    options?: { readonly root?: string | undefined }
  ) {
    const walked =
      options?.root === "C:\\memory" && !PathFilter.excludes(PathFilter.fromInput(input), "src/example.ts");
    const found = walked && (yield* win32Stat(WIN32_SOURCE)).type === "File";

    return found ? ["src/example.ts"] : [];
  }),
  stat: win32Stat,
  readFile: Effect.fn("Win32.readFile")(function* (path: string) {
    return path === WIN32_SOURCE ? new TextEncoder().encode(SOURCE) : yield* missing("readFile", path);
  }),
});

// Unit under test: `scanProject` on a Win32 file system, with Win32 paths, whatever the host. Oracle: the contract by
// hand: the scan builds each source's path with the supplied `Path`, so the one source the file system holds is found
// and scanned, and its include pattern matches.
test("scans a Win32 file system with Win32 paths on any host", async () => {
  const scanned = await Effect.runPromise(
    scanProject({
      root: "C:\\memory",
      include: ["src/**/*.ts"],
      exclude: [],
      catalogs: "messages/{locale}.po",
      locales: ["nb"],
      inherits: new Map(),
      formats: undefined,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(GLOB_DISCOVERY, SourceCaches.layer).pipe(
          Layer.provideMerge(Layer.merge(WIN32, NodePath.layerWin32))
        )
      )
    )
  );

  expect(scanned).toEqual({
    _tag: "Scanned",
    messages: [
      { key: "Hello", source: "Hello", context: undefined, references: ["src/example.ts"], comments: [] },
    ],
    unmatched: [],
    sources: [WIN32_SOURCE],
  });
});

// Unit under test: `scanProject`'s parse cache, which a runtime's scans share. Oracle: the contract by hand: a scan
// asking for sites gets them even when an earlier scan of the same unchanged file asked for none, and a later scan
// asking for none gets none (the cache keys on the option, as on the text); `msg(` sits at line 2, column 21 (after `export const HELLO = `, 21 characters).
it("keys the parse cache on whether the scan asked for sites", async ({ project }) => {
  project.write(
    "src/example.ts",
    `import { msg } from "@elmeragroup/intl/core";\nexport const HELLO = msg("Hello");\n`
  );
  const config = {
    root: project.root,
    include: ["src/**/*.ts"],
    exclude: [],
    catalogs: "messages/{locale}.po",
    locales: ["nb"],
    inherits: new Map(),
    formats: undefined,
  };
  const sitesOf = (scanned: ScanResult) =>
    scanned._tag === "Scanned" ? scanned.messages.map((message) => message.sites) : scanned.problems;
  const scans = await Effect.runPromise(
    Effect.all([
      scanProject(config),
      scanProject(config, { sites: true }),
      scanProject(config, { sites: false }),
    ]).pipe(
      Effect.provide(
        Layer.mergeAll(SourceDiscovery.node, SourceCaches.layer).pipe(Layer.provideMerge(NodePlatform))
      )
    )
  );

  expect(scans.map((scanned) => sitesOf(scanned))).toEqual([
    [undefined],
    [[{ file: "src/example.ts", line: 2, column: 21 }]],
    [undefined],
  ]);
});

// Unit under test: `loadFormats` static fast-path fallback parity with Node. Oracle: Node's own TypeScript/ESM/CJS
// evaluation rules — comments inside `import type { ... }` work, a newline before `satisfies Formats` is a syntax
// error, strict-mode restricted bindings (`eval`) and unary TS type operators (`keyof`) are rejected, `.ts` under
// `node_modules` or an array `package.json` fails, a `package.json` repeating an invalid `name` or `type` before a
// valid one fails (Node validates the field `JSON.parse` discards), U+2028 ends a `//` line comment, `.ts` under `"type": "commonjs"`
// follows CommonJS rules, and a dotfile named `.ts` or `.mts` has no extension (`extname`), so runs as JavaScript.
it.for([
  [
    "comment-in-import.ts",
    `import type { /* } */ Foo } from "./missing.ts";\nexport const formats = { number: { money: { style: "currency", currency: "NOK" } } };\n`,
    true,
  ],
  [
    "newline-satisfies.ts",
    `export const formats = { number: { money: { style: "currency", currency: "NOK" } } }\nsatisfies Formats;\n`,
    false,
  ],
  ["eval-binding.ts", `import type { X as eval } from "./types.ts";\nexport const formats = {};\n`, false],
  ["keyof-satisfies.ts", `export const formats = {} satisfies keyof;\n`, false],
  ["node_modules/pkg/intl-formats.ts", `export const formats = {};\n`, false],
  ["bad-pkg/intl-formats.ts", `export const formats = {};\n`, false],
  ["null-name-pkg/intl-formats.ts", `export const formats = {};\n`, false],
  ["escaped-type-pkg/intl-formats.ts", `export const formats = {};\n`, false],
  ["duplicate-name-pkg/intl-formats.ts", `export const formats = {};\n`, false],
  ["duplicate-type-pkg/intl-formats.ts", `export const formats = {};\n`, false],
  ["u2028-comment.ts", `// comment\u2028throw new Error("ran");\nexport const formats = {};\n`, false],
  [
    "cjs-ts/intl-formats.ts",
    `export const formats = { number: { money: { style: "currency", currency: "NOK" } } };\n`,
    false,
  ],
  ["dotfile/.ts", `export const formats = {} satisfies Formats;\n`, false],
  ["dotfile/.mts", `export const formats = {} satisfies Formats;\n`, false],
] as const)("matches Node evaluation for static-path edge case %s", ([file, content, ok], { project }) => {
  if (file.startsWith("cjs-ts/")) {
    project.write("cjs-ts/package.json", `{ "type": "commonjs" }\n`);
  } else if (file.startsWith("bad-pkg/")) {
    project.write("bad-pkg/package.json", `[]\n`);
  } else if (file.startsWith("null-name-pkg/")) {
    project.write("null-name-pkg/package.json", `{"type":"module","name":null}\n`);
  } else if (file.startsWith("escaped-type-pkg/")) {
    project.write("escaped-type-pkg/package.json", `{"type":"commonjs","\\u0074ype":"module"}\n`);
  } else if (file.startsWith("duplicate-name-pkg/")) {
    project.write("duplicate-name-pkg/package.json", `{"name":null,"name":"valid"}\n`);
  } else if (file.startsWith("duplicate-type-pkg/")) {
    project.write("duplicate-type-pkg/package.json", `{"type":false,"type":"module"}\n`);
  }
  project.write(file, content);

  const loaded = loadFormats({
    root: project.root,
    include: ["src/**"],
    exclude: [],
    catalogs: "messages/{locale}.po",
    locales: ["nb"],
    inherits: new Map(),
    formats: project.path(file),
  });

  if (ok) {
    expect(loaded).toEqual({
      _tag: "Formats",
      formats: { number: { money: { style: "currency", currency: "NOK" } } },
    });
  } else {
    expect(loaded._tag).toBe("ConfigInvalid");
  }
});

// Unit under test: `loadFormats` on a module in the static subset whose printed formats pass the child's 1 MiB output
// cap: 180,000 raw control characters in a key exceed `MAX_STATIC_FORMATS_LENGTH` (131,072 units), so the static
// evaluator leaves the module to Node, and JSON escapes each as six bytes (`\u0000`), past the cap had it been read
// statically. Oracle: Node's evaluation, whose `spawnSync` refuses the output with ENOBUFS.
it("leaves a static module whose printed formats pass the 1 MiB cap to Node", ({ project }) => {
  project.write(
    "intl-formats.mts",
    `export const formats = { number: { "${"\0".repeat(180_000)}": {} } };\n`
  );

  expect(problemOf(loadFormats(configFor(project.root, project.path("intl-formats.mts"))))).toBe(
    `cannot load: spawnSync ${process.execPath} ENOBUFS`
  );
});

// Unit under test: `loadFormats` in a Node whose permission model reads only the workspace and the formats module's own
// directory, so looking for the `package.json` above that directory throws `ERR_ACCESS_DENIED`. A child runs it from
// source, resolving its relative imports to their `.ts` files. Oracle: Node's own evaluation of the module, which
// loads its formats (NOK); a static reader that cannot tell the module's type leaves it to Node rather than failing.
it("leaves a module to Node when the permission model denies the package.json above it", ({ project }) => {
  project.write("package.json", `{ "type": "module" }\n`);
  project.write("app/intl-formats.ts", moneyIn("NOK"));
  const probe = `
    import { registerHooks } from "node:module";
    registerHooks({
      resolve: (specifier, context, next) => {
        try {
          return next(specifier, context);
        } catch (error) {
          if (specifier.startsWith(".")) return next(specifier + ".ts", context);
          throw error;
        }
      },
    });
    const [loader, root, formats] = process.argv.slice(1);
    const { loadFormats } = await import(loader);
    const config = { root, include: ["src/**"], exclude: [], catalogs: "messages/{locale}.po", locales: ["nb"], formats };
    process.stdout.write(JSON.stringify(loadFormats(config)));
  `;
  const ran = spawnSync(
    process.execPath,
    [
      "--no-warnings",
      "--conditions=elmera-source",
      "--permission",
      `--allow-fs-read=${fileURLToPath(new URL("../../../..", import.meta.url))}`,
      `--allow-fs-read=${project.path("app")}`,
      "--allow-child-process",
      "--input-type=module",
      "--eval",
      probe,
      new URL("../src/project-formats.ts", import.meta.url).href,
      project.root,
      project.path("app/intl-formats.ts"),
    ],
    { encoding: "utf8", ...project.spawnGuard() }
  );

  expect({ stderr: ran.stderr, loaded: ran.stdout }).toEqual({ stderr: "", loaded: JSON.stringify(NOK) });
});

// Unit under test: `loadFormats` on a formats module reached through a symlink whose target climbs out of a symlinked
// directory (`current -> target/sub`): the module itself (`formats.ts -> current/../actual.ts`), or a directory above
// it (`linked -> current/../real`). The file system follows `current` before `..`, so the text read is the one under
// `target` (NOK). Oracle: Node's own import, which loads the file Node's `realpathSync` names (finalizeResolution):
// Node 24 and 25 resolve the target lexically, to the one outside `target` (USD), other bytes than the text read, so
// the load is refused on every attempt (REFUSED); Node 26 follows the file system, so it loads NOK.
it.for([
  ["formats.ts", "target/actual.ts"],
  ["linked/formats.ts", "target/real/formats.ts"],
] as const)(
  "loads %s, through a symlink climbing out of a symlinked directory, as Node does",
  ([file, read], { project }) => {
    project.write("actual.ts", moneyIn("USD"));
    project.write("target/actual.ts", moneyIn("NOK"));
    project.write("real/formats.ts", moneyIn("USD"));
    project.write("target/real/formats.ts", moneyIn("NOK"));
    project.write("target/sub/.keep", "");
    symlinkSync("target/sub", project.path("current"));
    symlinkSync("current/../actual.ts", project.path("formats.ts"));
    symlinkSync("current/../real", project.path("linked"));

    const loaded = loadFormats(configFor(project.root, project.path(file)));

    if (realpathSync(project.path(file)) === project.path(read)) {
      expect(loaded).toEqual(NOK);
    } else {
      expect(problemOf(loaded)).toBe(REFUSED);
    }
  }
);

// Unit under test: `loadFormats` on a POSIX file name holding a backslash, in each extension the static path reads.
// Oracle: Node's import, which percent-encodes the backslash in the module's URL and refuses it
// (`ERR_INVALID_MODULE_SPECIFIER`). On Windows the backslash separates directories, so the case does not exist there.
it.skipIf(process.platform === "win32").for(["x\\formats.ts", "x\\formats.mts", "x\\formats.mjs"])(
  "refuses a module whose POSIX file name holds a backslash, as Node does: %s",
  (file, { project }) => {
    project.write(file, moneyIn("NOK"));

    expect(loadFormats(configFor(project.root, project.path(file)))._tag).toBe("ConfigInvalid");
  }
);
