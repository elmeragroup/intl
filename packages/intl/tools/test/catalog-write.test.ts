import { describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { execPath, pid, getgroups } from "node:process";
import { test } from "vitest";

import { CatalogFiles, NODE_CATALOG_FILES } from "../src/catalog-files";
import type { CatalogWriteOps, FinalCheck } from "../src/catalog-write";
import { isCatalogTemp, NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "../src/catalog-write";
import { oneShot } from "../src/command-run";
import { projectServices } from "../src/project-services";
import { Reporter } from "../src/reporter";
import type { WatchMode } from "../src/watch";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";
import { component, deliveredEvents, it, startWatch } from "./watch-project";

// The catalog as it stood, and the text a write puts there.
const OLD = 'msgid ""\nmsgstr ""\n"Language: nb\\n"\n\nmsgid "Hello"\nmsgstr "Hei"\n';
const NEW = `${OLD}\nmsgid "Ready"\nmsgstr ""\n`;
// That text's bytes, as a write is handed them.
const NEW_BYTES = new TextEncoder().encode(NEW);
// A save another writer makes while a write runs.
const SAVED = OLD.replace('msgstr "Hei"', 'msgstr "Hei, du"');

// The last check of a write that replaces whatever is there, with no other catalog configured.
const NO_PEER = () => undefined;
const ALWAYS: FinalCheck = { _tag: "Overwrite", sharedWith: NO_PEER };

// A project of its own on Node's files: what a rename leaves, only the kernel can say.
const withProject = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-write-", task.timeout);
  onCleanup(close);

  return project;
});

// Node's operations, with the temporary file each write renames recorded.
const recordingTemps = () => {
  const temps: Array<string> = [];
  const ops: CatalogWriteOps = {
    ...NODE_CATALOG_WRITE_OPS,
    rename: (from, to) => {
      temps.push(from);
      NODE_CATALOG_WRITE_OPS.rename(from, to);
    },
  };

  return { ops, temps };
};

// Unit under test: `writeCatalogFile` on Node's files in a real directory, with one operation failing where a case
// says. Oracle: the contract by hand: a write that fails at or before its rename leaves the catalog byte for byte as it
// was (`OLD`, written by the test) and no other file in its directory, and fails with what the operation threw.
describe("writeCatalogFile on a failure up to its rename", () => {
  const failing = (step: string) => new Error(`${step} failed`);

  withProject.for<{ readonly step: string; readonly ops: CatalogWriteOps }>([
    {
      step: "the temporary file's open",
      ops: {
        ...NODE_CATALOG_WRITE_OPS,
        open: () => {
          throw failing("the temporary file's open");
        },
      },
    },
    {
      step: "the ownership copy",
      ops: {
        ...NODE_CATALOG_WRITE_OPS,
        ownership: () => {
          throw failing("the ownership copy");
        },
      },
    },
    {
      step: "the mode's copy",
      ops: {
        ...NODE_CATALOG_WRITE_OPS,
        chmod: () => {
          throw failing("the mode's copy");
        },
      },
    },
    {
      // Half the bytes land, as when a process dies mid-write.
      step: "the write",
      ops: {
        ...NODE_CATALOG_WRITE_OPS,
        write: (fd, bytes) => {
          NODE_CATALOG_WRITE_OPS.write(fd, bytes.subarray(0, bytes.length / 2));
          throw failing("the write");
        },
      },
    },
    {
      step: "the fsync",
      ops: {
        ...NODE_CATALOG_WRITE_OPS,
        fsync: () => {
          throw failing("the fsync");
        },
      },
    },
    {
      step: "the close",
      ops: {
        ...NODE_CATALOG_WRITE_OPS,
        close: (fd) => {
          NODE_CATALOG_WRITE_OPS.close(fd);
          throw failing("the close");
        },
      },
    },
    {
      step: "the rename",
      ops: {
        ...NODE_CATALOG_WRITE_OPS,
        rename: () => {
          throw failing("the rename");
        },
      },
    },
  ])("keeps the old catalog and no temporary file when $step fails", ({ step, ops }, { project }) => {
    project.write("messages/nb.po", OLD);

    expect(() => writeCatalogFile(ops, project.path("messages/nb.po"), NEW_BYTES, ALWAYS)).toThrow(
      `${step} failed`
    );
    expect({
      catalog: project.read("messages/nb.po"),
      files: readdirSync(project.path("messages")),
    }).toEqual({ catalog: OLD, files: ["nb.po"] });
  });
});

// Unit under test: `writeCatalogFile` with Node's operations in a real directory, a save landing after the temporary
// file's fsync, before the rename. Oracle: the contract by hand: the last check, asked after the flush, reads the save
// (the catalog no longer holds `OLD`), so the write ends `Changed`, the catalog holds the save byte for byte, and no
// temporary file is left.
describe("writeCatalogFile on a save made while it flushed", () => {
  withProject("keeps the save and no temporary file", ({ project }) => {
    const catalog = project.path("messages/nb.po");
    project.write("messages/nb.po", OLD);
    const ops: CatalogWriteOps = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);
        writeFileSync(catalog, SAVED);
      },
    };

    expect(
      writeCatalogFile(ops, catalog, NEW_BYTES, {
        _tag: "IfHolds",
        sharedWith: NO_PEER,
        holds: (target) => readFileSync(target, "utf8") === OLD,
      })
    ).toEqual({ _tag: "Changed" });
    expect({ catalog: project.read("messages/nb.po"), files: readdirSync(project.path("messages")) }).toEqual(
      {
        catalog: SAVED,
        files: ["nb.po"],
      }
    );
  });

  // A link retargeted after the flush to another file holding exactly `OLD`, the file it named first saved meanwhile
  // or left as it was: either way the rename would land on the first file, which is no longer the path's. Oracle: the
  // contract by hand: the path no longer lands on the staged target, so the write ends `Changed`; the first file holds
  // what the case left there (the save, or `OLD`), the second `OLD`, the link names the second, and no temporary file
  // is left.
  withProject.for([
    ["saved", SAVED],
    ["left as it was", OLD],
  ] as const)("keeps a link retargeted meanwhile, its first file %s", ([, first], { project }) => {
    project.write("messages/first.po", OLD);
    project.write("messages/second.po", OLD);
    symlinkSync("first.po", project.path("messages/nb.po"));
    const ops: CatalogWriteOps = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);
        writeFileSync(project.path("messages/first.po"), first);
        symlinkSync("second.po", project.path("messages/nb.next"));
        renameSync(project.path("messages/nb.next"), project.path("messages/nb.po"));
      },
    };

    expect(
      writeCatalogFile(ops, project.path("messages/nb.po"), NEW_BYTES, {
        _tag: "IfHolds",
        sharedWith: NO_PEER,
        holds: (target) => readFileSync(target, "utf8") === OLD,
      })
    ).toEqual({ _tag: "Changed" });
    expect({
      first: project.read("messages/first.po"),
      second: project.read("messages/second.po"),
      link: readlinkSync(project.path("messages/nb.po")),
      files: readdirSync(project.path("messages")).toSorted(),
    }).toEqual({ first, second: OLD, link: "second.po", files: ["first.po", "nb.po", "second.po"] });
  });
});

// Unit under test: `writeCatalogFile` with Node's operations in a real directory. Oracle: the contract by hand, per
// case: the text lands; a link stays the link the test made, its target (made by the write when absent) holding the
// text; a mode the test set stays; a new file gets the mode `writeFileSync` gives a file beside it; a 0444 catalog is
// refused with EACCES, as `writeFileSync` refuses it, its bytes kept; the temporary file is `.elmera-intl.<pid>.<8 hex
// digits>.tmp` beside the target, 0600 from its creation, and none is left; a catalog name near the file system's
// 255-byte limit still writes.
describe("writeCatalogFile on Node's files", () => {
  withProject("creates a fresh catalog with the default mode", ({ project }) => {
    mkdirSync(project.path("messages"));
    writeFileSync(project.path("messages/default"), "");
    const { ops, temps } = recordingTemps();

    writeCatalogFile(ops, project.path("messages/nb.po"), NEW_BYTES, ALWAYS);

    expect({
      catalog: project.read("messages/nb.po"),
      mode: statSync(project.path("messages/nb.po")).mode,
      files: readdirSync(project.path("messages")).toSorted(),
      temp: new RegExp(`^\\.elmera-intl\\.${pid}\\.[0-9a-f]{8}\\.tmp$`, "u").test(basename(temps[0] ?? "")),
      beside: temps.map((temp) => dirname(temp)),
    }).toEqual({
      catalog: NEW,
      mode: statSync(project.path("messages/default")).mode,
      files: ["default", "nb.po"],
      temp: true,
      beside: [project.path("messages")],
    });
  });

  withProject("writes through a symbolic link, which stays a link", ({ project }) => {
    project.write("shared/nb.po", OLD);
    mkdirSync(project.path("messages"));
    symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
    const { ops, temps } = recordingTemps();

    writeCatalogFile(ops, project.path("messages/nb.po"), NEW_BYTES, ALWAYS);

    expect({
      link: lstatSync(project.path("messages/nb.po")).isSymbolicLink(),
      to: readlinkSync(project.path("messages/nb.po")),
      target: project.read("shared/nb.po"),
      beside: temps.map((temp) => dirname(temp)),
      files: readdirSync(project.path("shared")),
    }).toEqual({
      link: true,
      to: "../shared/nb.po",
      target: NEW,
      beside: [project.path("shared")],
      files: ["nb.po"],
    });
  });

  withProject("creates a dangling link's target, and the link stays", ({ project }) => {
    mkdirSync(project.path("messages"));
    mkdirSync(project.path("shared"));
    symlinkSync("../shared/nb.po", project.path("messages/nb.po"));

    writeCatalogFile(NODE_CATALOG_WRITE_OPS, project.path("messages/nb.po"), NEW_BYTES, ALWAYS);

    expect({
      link: lstatSync(project.path("messages/nb.po")).isSymbolicLink(),
      to: readlinkSync(project.path("messages/nb.po")),
      target: project.read("shared/nb.po"),
      files: readdirSync(project.path("shared")),
    }).toEqual({ link: true, to: "../shared/nb.po", target: NEW, files: ["nb.po"] });
  });

  withProject("keeps a catalog's 0640 mode", ({ project }) => {
    project.write("messages/nb.po", OLD);
    chmodSync(project.path("messages/nb.po"), 0o640);

    writeCatalogFile(NODE_CATALOG_WRITE_OPS, project.path("messages/nb.po"), NEW_BYTES, ALWAYS);

    expect({
      catalog: project.read("messages/nb.po"),
      mode: statSync(project.path("messages/nb.po")).mode & 0o777,
    }).toEqual({ catalog: NEW, mode: 0o640 });
  });

  // The temporary file's mode at its open, seen from a child process started under umask 022, where a temporary file
  // created with the default mode is 0644 (under a stricter umask, such as 077, it would be 0600 either way and the
  // test would prove nothing). The child loads the writer's source with Node's type stripping, resolving its relative
  // imports to their `.ts` files, and stats the temporary file right after each open.
  withProject("keeps a catalog's 0600 mode, its temporary file 0600 from its open", ({ project }) => {
    project.write("messages/nb.po", OLD);
    chmodSync(project.path("messages/nb.po"), 0o600);
    const probe = `
      import { statSync } from "node:fs";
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
      const [writer, catalog, text] = process.argv.slice(1);
      const { NODE_CATALOG_WRITE_OPS, writeCatalogFile } = await import(writer);
      const opened = [];
      const open = (path, mode) => {
        const fd = NODE_CATALOG_WRITE_OPS.open(path, mode);
        opened.push(statSync(path).mode & 0o777);
        return fd;
      };
      writeCatalogFile({ ...NODE_CATALOG_WRITE_OPS, open }, catalog, Buffer.from(text, "utf8"), { _tag: "Overwrite", sharedWith: () => undefined });
      process.stdout.write(JSON.stringify(opened));
    `;
    const ran = spawnSync(
      "/bin/sh",
      [
        "-c",
        'umask 022 && exec "$0" "$@"',
        execPath,
        "--input-type=module",
        "--eval",
        probe,
        new URL("../src/catalog-write.ts", import.meta.url).href,
        project.path("messages/nb.po"),
        NEW,
      ],
      { encoding: "utf8", ...project.spawnGuard() }
    );

    expect({
      stderr: ran.stderr,
      opened: ran.stdout,
      catalog: project.read("messages/nb.po"),
      mode: statSync(project.path("messages/nb.po")).mode & 0o777,
    }).toEqual({ stderr: "", opened: JSON.stringify([0o600]), catalog: NEW, mode: 0o600 });
  });

  withProject("writes a catalog whose name is 244 bytes", ({ project }) => {
    const name = `messages/${"n".repeat(241)}.po`;
    mkdirSync(project.path("messages"));

    writeCatalogFile(NODE_CATALOG_WRITE_OPS, project.path(name), NEW_BYTES, ALWAYS);

    expect({ catalog: project.read(name), files: readdirSync(project.path("messages")).length }).toEqual({
      catalog: NEW,
      files: 1,
    });
  });

  withProject("refuses a 0444 catalog with EACCES, as writeFileSync does", ({ project }) => {
    project.write("messages/nb.po", OLD);
    chmodSync(project.path("messages/nb.po"), 0o444);

    expect(() =>
      writeCatalogFile(NODE_CATALOG_WRITE_OPS, project.path("messages/nb.po"), NEW_BYTES, ALWAYS)
    ).toThrow(expect.objectContaining({ code: "EACCES" }));
    expect({
      catalog: readFileSync(project.path("messages/nb.po"), "utf8"),
      files: readdirSync(project.path("messages")),
    }).toEqual({ catalog: OLD, files: ["nb.po"] });
  });
});

// Unit under test: `writeCatalogFile` with Node's operations on a path the kernel resolves to no file. Oracle: the
// kernel's resolution error on each path (ENOTDIR, ELOOP, ENOENT), written by hand, no open at all, and every file the
// test made byte for byte as it made it (the code before replaced nb's catalog through `sv.po -> nb.po/`, and opened
// the path with a truncating write when it named nothing). The opens are counted because the kernel refuses these
// paths to a truncating open too: only the count tells a write that opened nothing from one the kernel stopped.
describe("writeCatalogFile on a path with no target", () => {
  // Every entry under `messages`, each file's bytes or each link's text.
  const entries = (project: Project) =>
    Object.fromEntries(
      readdirSync(project.path("messages"))
        .toSorted()
        .map((name) => {
          const path = project.path(`messages/${name}`);

          return [
            name,
            lstatSync(path).isSymbolicLink() ? `-> ${readlinkSync(path)}` : readFileSync(path, "utf8"),
          ];
        })
    );

  withProject.for<{
    readonly case: string;
    readonly path: string;
    readonly setup: (project: Project) => void;
    readonly code: string;
    readonly after: Record<string, string>;
  }>([
    {
      case: "a link through a file (nb.po/)",
      path: "messages/sv.po",
      setup: (project) => {
        project.write("messages/nb.po", OLD);
        symlinkSync("nb.po/", project.path("messages/sv.po"));
      },
      code: "ENOTDIR",
      after: { "nb.po": OLD, "sv.po": "-> nb.po/" },
    },
    {
      case: "a dangling link naming a directory",
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("nb.po/", project.path("messages/sv.po"));
      },
      code: "ENOENT",
      after: { "sv.po": "-> nb.po/" },
    },
    {
      // Past both macOS's limit (32) and Linux's (40).
      case: "a chain of 41 links to a catalog",
      path: "messages/c41.po",
      setup: (project) => {
        project.write("messages/c0.po", OLD);
        for (let link = 1; link <= 41; link += 1) {
          symlinkSync(`c${link - 1}.po`, project.path(`messages/c${link}.po`));
        }
      },
      code: "ELOOP",
      after: {
        ...Object.fromEntries(Array.from({ length: 41 }, (_, at) => [`c${at + 1}.po`, `-> c${at}.po`])),
        "c0.po": OLD,
      },
    },
    // A final component of `.`, which `join` collapses onto the missing file before it (the code before created
    // `missing.po`, and replaced da's link to `absent.po` with a regular file).
    {
      case: "a dangling link to missing.po/.",
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("missing.po/.", project.path("messages/sv.po"));
      },
      code: "ENOENT",
      after: { "sv.po": "-> missing.po/." },
    },
    {
      case: "a link to da.po/., da.po a dangling link",
      path: "messages/sv.po",
      setup: (project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("da.po/.", project.path("messages/sv.po"));
        symlinkSync("absent.po", project.path("messages/da.po"));
      },
      code: "ENOENT",
      after: { "da.po": "-> absent.po", "sv.po": "-> da.po/." },
    },
    {
      case: "a link with a `..` after a missing directory",
      path: "messages/sv.po",
      setup: (project) => {
        project.write("messages/nb.po", OLD);
        symlinkSync("da/../nb.po", project.path("messages/sv.po"));
      },
      code: "ENOENT",
      after: { "nb.po": OLD, "sv.po": "-> da/../nb.po" },
    },
  ])(
    "fails on $case with the kernel's error, opening no file",
    ({ path, setup, code, after }, { project }) => {
      setup(project);
      let opens = 0;
      const ops: CatalogWriteOps = {
        ...NODE_CATALOG_WRITE_OPS,
        open: (at, mode) => {
          opens += 1;

          return NODE_CATALOG_WRITE_OPS.open(at, mode);
        },
      };

      expect(() => writeCatalogFile(ops, project.path(path), NEW_BYTES, ALWAYS)).toThrow(
        expect.objectContaining({ code })
      );
      expect({ opens, entries: entries(project) }).toEqual({ opens: 0, entries: after });
    }
  );
});

// Unit under test: `isCatalogTemp`. Oracle: the writer's name format, written out by hand:
// `.elmera-intl.<pid>.<8 hex digits>.tmp`, and nothing else (a catalog, a source, the catalog-named form, a dotfile
// ending `.tmp` without the pid and random part).
// Unit under test: `NODE_CATALOG_FILES.read`, the guarded write's read, on Node's files, with the catalog removed
// between its existence check and its read: the window an editor's delete or a checkout lands in. The child loads the
// source with Node's type stripping (as above) and removes the file inside Node's own `existsSync`, after it answered.
// Oracle: the contract by hand: a file gone by the time it is read is absent (`null` printed), not an ENOENT thrown.
describe("NODE_CATALOG_FILES.read on a catalog removed while it is read", () => {
  withProject("reads it as absent", ({ project }) => {
    project.write("messages/nb.po", OLD);
    const probe = `
      import fs from "node:fs";
      import { registerHooks, syncBuiltinESMExports } from "node:module";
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
      const [files, catalog] = process.argv.slice(1);
      const exists = fs.existsSync;
      fs.existsSync = (path) => {
        const present = exists(path);
        if (present && path === catalog) fs.unlinkSync(path);
        return present;
      };
      syncBuiltinESMExports();
      const { NODE_CATALOG_FILES } = await import(files);
      process.stdout.write(JSON.stringify(NODE_CATALOG_FILES.read(catalog) ?? null));
    `;
    const ran = spawnSync(
      execPath,
      [
        "--conditions=elmera-source",
        "--input-type=module",
        "--eval",
        probe,
        new URL("../src/catalog-files.ts", import.meta.url).href,
        project.path("messages/nb.po"),
      ],
      { encoding: "utf8", ...project.spawnGuard() }
    );

    expect({ status: ran.status, stdout: ran.stdout, stderr: ran.stderr }).toEqual({
      status: 0,
      stdout: "null",
      stderr: "",
    });
    expect(existsSync(project.path("messages/nb.po"))).toBe(false);
  });
});

describe("isCatalogTemp", () => {
  test.for([
    { path: "/app/src/messages/.elmera-intl.4242.0a1b2c3d.tmp", temp: true },
    { path: "/app/src/messages/nb.po", temp: false },
    { path: "/app/src/page.tsx", temp: false },
    { path: "/app/src/messages/.nb.po.4242.0a1b2c3d.tmp", temp: false },
    { path: "/app/src/.elmera-intl.tmp", temp: false },
    { path: "/app/src/.elmera-intl.4242.tmp", temp: false },
  ])("$path is a temporary file: $temp", ({ path, temp }) => {
    expect(isCatalogTemp(path)).toBe(temp);
  });
});

// Unit under test: `watchCatalogs` with the real `CatalogSync` and Node's catalog files, on the test clock, a catalog
// under the include root `src`, the events each write makes delivered by hand. Oracle: the contract by hand: a source
// change starts one sync, which writes the catalog; the events of that write (its temporary file appearing and renamed
// away, the catalog replaced) start none, so the burst reports one sync.
describe("extract --watch on a catalog under an include root", () => {
  const NATIVE: WatchMode = { _tag: "native" };
  const UNDER_SRC = `{ "include": ["src/**/*.{ts,tsx}"], "catalogs": "src/messages/{locale}.po", "locales": ["nb"] }`;

  it.effect("syncs once per write burst", ({ project }) =>
    Effect.gen(function* () {
      project.write("elmera-intl.json", UNDER_SRC);
      const { ops, temps } = recordingTemps();
      const files = CatalogFiles.layer({
        ...NODE_CATALOG_FILES,
        write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
      });
      const events = deliveredEvents();
      const { reports } = yield* startWatch(project, { files, mode: NATIVE, events: events.layer });
      const started = reports.length;
      const src = events.listener(project.path("src"));

      project.write("src/ready.tsx", component("Ready"));
      src.change("rename", "ready.tsx");
      yield* TestClock.adjust("1 second");
      const written = reports.slice(started);
      const temp = temps.at(-1) ?? "";
      src.change("rename", `messages/${basename(temp)}`);
      src.change("rename", `messages/${basename(temp)}`);
      src.change("rename", "messages/nb.po");
      yield* TestClock.adjust("1 second");

      expect({
        written,
        after: reports.slice(started),
        temp: dirname(temp),
        ready: project.read("src/messages/nb.po").includes(`msgid "Ready"`),
      }).toEqual({
        written: ["Written"],
        after: ["Written"],
        temp: project.path("src/messages"),
        ready: true,
      });
    })
  );
});

// Unit under test: one-shot `extract` in process on Node's files, with an orphan temporary file (a crashed write's)
// under an include glob that matches it. Oracle: the contract by hand: the temporary file is no source, so `extract`
// succeeds with two messages (the seeded source's and `Ready`) and writes the catalog (the code before parsed it as a source).
describe("extract beside an orphan temporary file", () => {
  const ORPHAN_CONFIG = `{ "include": ["src/**/{*.tsx,.*.tmp}"], "catalogs": "src/messages/{locale}.po", "locales": ["nb"] }`;

  it.effect("takes the orphan for no source", ({ project }) =>
    Effect.gen(function* () {
      project.write("elmera-intl.json", ORPHAN_CONFIG);
      project.write("src/ready.tsx", component("Ready"));
      project.write("src/messages/.elmera-intl.4242.0a1b2c3d.tmp", OLD);
      let output = "";
      const exit = yield* oneShot("extract", {
        configPath: project.path("elmera-intl.json"),
        crash: "reject",
      }).pipe(
        Effect.provide([
          Reporter.layer({
            stdout: (text) => {
              output += text;
            },
            stderr: (text) => {
              output += text;
            },
          }),
          projectServices(CatalogFiles.layer()),
        ]),
        Effect.exit
      );

      expect({
        exit,
        output,
        ready:
          existsSync(project.path("src/messages/nb.po")) &&
          project.read("src/messages/nb.po").includes(`msgid "Ready"`),
      }).toEqual({ exit: Exit.succeed("ok"), output: "2 messages; wrote 1 file(s)\n", ready: true });
    })
  );
});

// Unit under test: one-shot `extract` in process on Node's files, rewriting a catalog whose mode carries the
// set-user-ID bit (set-group-ID needs the file's group among the user's, which a test cannot rely on). Oracle: the
// contract by hand: the catalog keeps its mode, 4750, whatever the kernel clears on a write to the temporary file
// (a process without the privilege to keep the set-ID bits loses them on every write, so the mode is copied after).
describe("extract on a catalog with the set-user-ID bit", () => {
  it.effect("keeps the catalog's mode", ({ project }) =>
    Effect.gen(function* () {
      let output = "";
      const extract = oneShot("extract", {
        configPath: project.path("elmera-intl.json"),
        crash: "reject",
      }).pipe(
        Effect.provide([
          Reporter.layer({
            stdout: (text) => {
              output += text;
            },
            stderr: (text) => {
              output += text;
            },
          }),
          projectServices(CatalogFiles.layer()),
        ])
      );
      yield* extract;
      const path = project.path("messages/nb.po");
      const { uid, gid } = statSync(path);
      // Exercise group preservation where a second group is available. The mode contract runs everywhere.
      const group = getgroups?.().find((id) => id !== gid) ?? gid;
      if (group !== gid) {
        chownSync(path, uid, group);
      }
      chmodSync(path, 0o4750);
      project.write("src/ready.tsx", component("Ready"));
      output = "";
      const exit = yield* Effect.exit(extract);

      expect({
        exit,
        output,
        ready: project.read("messages/nb.po").includes(`msgid "Ready"`),
        group: statSync(path).gid,
        mode: statSync(path).mode & 0o7777,
      }).toEqual({
        exit: Exit.succeed("ok"),
        output: "2 messages; wrote 1 file(s)\n",
        ready: true,
        group,
        mode: 0o4750,
      });
    })
  );
});
