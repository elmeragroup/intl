import { describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { pid } from "node:process";
import { test } from "vitest";

import { CatalogFiles, NODE_CATALOG_FILES } from "../src/catalog-files";
import type { CatalogWriteOps } from "../src/catalog-write";
import { isCatalogTemp, NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "../src/catalog-write";
import type { WatchMode } from "../src/watch";
import { openProject } from "./project-fixture";
import { component, deliveredEvents, it, startWatch } from "./watch-project";

// The catalog as it stood, and the text a write puts there.
const OLD = 'msgid ""\nmsgstr ""\n"Language: nb\\n"\n\nmsgid "Hello"\nmsgstr "Hei"\n';
const NEW = `${OLD}\nmsgid "Ready"\nmsgstr ""\n`;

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
        write: (fd, text) => {
          NODE_CATALOG_WRITE_OPS.write(fd, text.slice(0, text.length / 2));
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

    expect(() => writeCatalogFile(ops, project.path("messages/nb.po"), NEW)).toThrow(`${step} failed`);
    expect({
      catalog: project.read("messages/nb.po"),
      files: readdirSync(project.path("messages")),
    }).toEqual({ catalog: OLD, files: ["nb.po"] });
  });
});

// Unit under test: `writeCatalogFile` with Node's operations in a real directory. Oracle: the contract by hand, per
// case: the text lands; a link stays the link the test made, its target (made by the write when absent) holding the
// text; a mode the test set stays; a new file gets the mode `writeFileSync` gives a file beside it; a 0444 catalog is
// refused with EACCES, as `writeFileSync` refuses it, its bytes kept; the temporary file is `.<name>.<pid>.<8 hex
// digits>.tmp` beside the target, and none is left.
describe("writeCatalogFile on Node's files", () => {
  withProject("creates a fresh catalog with the default mode", ({ project }) => {
    mkdirSync(project.path("messages"));
    writeFileSync(project.path("messages/default"), "");
    const { ops, temps } = recordingTemps();

    writeCatalogFile(ops, project.path("messages/nb.po"), NEW);

    expect({
      catalog: project.read("messages/nb.po"),
      mode: statSync(project.path("messages/nb.po")).mode,
      files: readdirSync(project.path("messages")).toSorted(),
      temp: new RegExp(`^\\.nb\\.po\\.${pid}\\.[0-9a-f]{8}\\.tmp$`, "u").test(basename(temps[0] ?? "")),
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

    writeCatalogFile(ops, project.path("messages/nb.po"), NEW);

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

    writeCatalogFile(NODE_CATALOG_WRITE_OPS, project.path("messages/nb.po"), NEW);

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

    writeCatalogFile(NODE_CATALOG_WRITE_OPS, project.path("messages/nb.po"), NEW);

    expect({
      catalog: project.read("messages/nb.po"),
      mode: statSync(project.path("messages/nb.po")).mode & 0o777,
    }).toEqual({ catalog: NEW, mode: 0o640 });
  });

  withProject("refuses a 0444 catalog with EACCES, as writeFileSync does", ({ project }) => {
    project.write("messages/nb.po", OLD);
    chmodSync(project.path("messages/nb.po"), 0o444);

    expect(() => writeCatalogFile(NODE_CATALOG_WRITE_OPS, project.path("messages/nb.po"), NEW)).toThrow(
      expect.objectContaining({ code: "EACCES" })
    );
    expect({
      catalog: readFileSync(project.path("messages/nb.po"), "utf8"),
      files: readdirSync(project.path("messages")),
    }).toEqual({ catalog: OLD, files: ["nb.po"] });
  });
});

// Unit under test: `isCatalogTemp`. Oracle: the writer's name format, written out by hand: `.<name>.<pid>.<8 hex
// digits>.tmp`, and nothing else (a catalog, a source, a dotfile ending `.tmp` without the pid and random part).
describe("isCatalogTemp", () => {
  test.for([
    { path: "/app/src/messages/.nb.po.4242.0a1b2c3d.tmp", temp: true },
    { path: "/app/src/messages/nb.po", temp: false },
    { path: "/app/src/page.tsx", temp: false },
    { path: "/app/src/.nb.po.tmp", temp: false },
    { path: "/app/src/.nb.po.4242.tmp", temp: false },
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
        write: (path, text) => {
          writeCatalogFile(ops, path, text);
        },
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
