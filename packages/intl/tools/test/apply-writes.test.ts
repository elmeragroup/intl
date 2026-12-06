import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect } from "vitest";

import type { CatalogFileSystem } from "../src/catalog-files";
import { NODE_CATALOG_FILES } from "../src/catalog-files";
import { NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "../src/catalog-write";
import { NodePlatform } from "../src/project-services";
import { apply, cli, HELLO, it, nbCatalog, OK, ORDER, patchText, translate, utf8 } from "./apply-project";

// Unit under test: `elmera-intl apply --json`'s guarded write and its one retry, with another writer's save, a removal,
// a retargeted link or a link to another locale's catalog made by a filesystem hook between the read, the flush and the
// rename. Oracle: the documents and catalogs written out by hand from the plan's contract (`.ref/agentic-intl/plan.md`,
// "PR 5"): one writer per catalog, a change seen before the rename re-plans once, a second change writes nothing, and a
// run that judged its entries keeps their results.
describe("apply's guarded write", () => {
  // Another writer saving before each guarded read: the run reads, judges and writes again once, then writes nothing.
  // The intruder's second save is what the catalog holds.
  it("writes nothing when the catalog changes under both guarded writes", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        saves += 1;
        translate(project, "nb", "OK", `Greit ${saves}`, saves === 1 ? "" : `Greit ${saves - 1}`);

        return NODE_CATALOG_FILES.read(path);
      },
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [
          {
            code: "CatalogChanged",
            message: "messages/nb.po changed while apply wrote it, on the retry too; nothing was written",
            fix: "rerun `elmera-intl todo --locale nb --json` and apply again, with one writer per catalog at a time (no second apply, editor or one-shot extract saving it meanwhile)",
            file: "messages/nb.po",
            locale: "nb",
          },
        ],
        applied: [],
        unchanged: [],
        rejected: [],
      },
    });
    expect(saves).toBe(2);
    expect(project.read("messages/nb.po")).toBe(
      nbCatalog({ hello: "", ok: "Greit 2", order: "", count: "" })
    );
  });

  // A save before the first guarded read only: the retry judges the saved catalog and writes over it, keeping the save.
  it("keeps another writer's save when the retry's write lands", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        if (saves === 0) {
          saves += 1;
          translate(project, "nb", "OK", "Greit");
        }

        return NODE_CATALOG_FILES.read(path);
      },
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 0,
      document: { schemaVersion: 1, ok: true, problems: [], applied: [HELLO], unchanged: [], rejected: [] },
    });
    expect(project.read("messages/nb.po")).toBe(
      nbCatalog({ hello: "Hei {name}", ok: "Greit", order: "", count: "" })
    );
  });

  // A save landing after the first write's temporary file is flushed, before its rename, through Node's own write
  // operations: the check asked last sees it, so nothing is renamed over it; the retry judges the saved catalog and
  // writes over it, keeping the save.
  it("keeps a save made while its write flushed", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    let saves = 0;
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (saves === 0) {
          saves += 1;
          translate(project, "nb", "OK", "Greit");
        }
      },
    };
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 0,
      document: { schemaVersion: 1, ok: true, problems: [], applied: [HELLO], unchanged: [], rejected: [] },
    });
    expect(saves).toBe(1);
    expect(project.read("messages/nb.po")).toBe(
      nbCatalog({ hello: "Hei {name}", ok: "Greit", order: "", count: "" })
    );
  });

  // A save landing while the first write flushes sends `apply` round again, and nb.po is removed right after the
  // retry's snapshot read finds it exists. Oracle: the contract by hand, as for a catalog removed during the write's
  // last read (below): the retry finds no catalog, so the run keeps what it judged (OK unchanged, Order rejected,
  // nothing applied) and refuses the missing catalog, rather than crashing on the read's ENOENT.
  it("keeps the judged results when its catalog is removed before the retry reads it", async ({
    project,
  }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Greit");
    const nb = project.path("messages/nb.po");
    let phase: "writing" | "saved" | "removed" = "writing";
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (phase === "writing") {
          phase = "saved";
          writeFileSync(nb, `${project.read("messages/nb.po")}\n`);
        }
      },
    };
    const platform = Layer.effect(
      FileSystem.FileSystem,
      FileSystem.FileSystem.useSync((live) => ({
        ...live,
        exists: (path: string) =>
          live.exists(path).pipe(
            Effect.tap((exists) =>
              Effect.sync(() => {
                if (exists && phase === "saved" && path === nb) {
                  phase = "removed";
                  rmSync(nb);
                }
              })
            )
          ),
      }))
    ).pipe(Layer.provideMerge(NodePlatform));
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
    };

    expect({
      result: await apply(
        project,
        patchText("nb", { [HELLO]: "Hei {name}", [OK]: "Greit", [ORDER]: "Ordre" }),
        {
          files,
          platform,
        }
      ),
    }).toStrictEqual({
      result: {
        code: 1,
        document: {
          schemaVersion: 1,
          ok: false,
          problems: [
            {
              code: "CatalogMissing",
              message: "messages/nb.po does not exist",
              fix: "run `elmera-intl extract`",
              file: "messages/nb.po",
              locale: "nb",
            },
          ],
          applied: [],
          unchanged: [OK],
          rejected: [
            {
              wire: ORDER,
              problems: [
                {
                  code: "PlaceholderMismatch",
                  message: "translation uses {}, the source {id}",
                  fix: "use exactly the source's placeholders in the msgstr in messages/nb.po",
                  file: "messages/nb.po",
                  locale: "nb",
                  key: "Order {id}",
                  wire: ORDER,
                },
              ],
            },
          ],
        },
      },
    });
    expect(phase).toBe("removed");
  });

  // nb.po a link to nb.a.po, saved and retargeted to nb.b.po (both the extracted catalog) after the first write's
  // temporary file is flushed, through Node's own write operations: the rename would land on nb.a.po, which the path no
  // longer names, over the save. Oracle: the contract by hand: nothing is renamed; the retry judges the catalog the link
  // now names and writes the fill into it. nb.a.po keeps the save byte for byte, the link stays as retargeted.
  it("retries when its link is retargeted while its write flushed", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const extracted = project.read("messages/nb.po");
    rmSync(project.path("messages/nb.po"));
    project.write("messages/nb.a.po", extracted);
    project.write("messages/nb.b.po", extracted);
    symlinkSync("nb.a.po", project.path("messages/nb.po"));
    let saves = 0;
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (saves === 0) {
          saves += 1;
          translate(project, "nb", "OK", "Greit");
          symlinkSync("nb.b.po", project.path("messages/nb.next"));
          renameSync(project.path("messages/nb.next"), project.path("messages/nb.po"));
        }
      },
    };
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
    };

    expect(await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files })).toStrictEqual({
      code: 0,
      document: { schemaVersion: 1, ok: true, problems: [], applied: [HELLO], unchanged: [], rejected: [] },
    });
    expect({
      saves,
      a: project.read("messages/nb.a.po"),
      link: readlinkSync(project.path("messages/nb.po")),
      b: project.read("messages/nb.b.po"),
    }).toStrictEqual({
      saves: 1,
      a: nbCatalog({ hello: "", ok: "Greit", order: "", count: "" }),
      link: "nb.b.po",
      b: nbCatalog({ hello: "Hei {name}", ok: "", order: "", count: "" }),
    });
  });

  // ja.po a copy of nb's extracted catalog, and nb.po replaced by a link to it once the write's own identity checks
  // passed, before its bytes are staged: both byte checks pass on ja.po's bytes. Oracle: the contract by hand: the
  // rename would put nb's fill in ja's catalog, so the write is refused as shared with ja's, nothing is applied, and
  // ja.po keeps its bytes.
  it("refuses a catalog that starts naming another locale's before its rename", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const extracted = project.read("messages/nb.po");
    project.write("messages/ja.po", extracted);
    const nb = project.path("messages/nb.po");
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) => {
        renameSync(nb, project.path("messages/old-nb.po"));
        symlinkSync("ja.po", nb);

        return NODE_CATALOG_FILES.write(path, bytes, check);
      },
    };

    expect({
      result: await apply(project, patchText("nb", { [HELLO]: "Hei {name}" }), { files }),
      ja: project.read("messages/ja.po"),
    }).toMatchObject({
      result: {
        code: 1,
        document: { ok: false, applied: [], problems: [{ code: "CatalogShared", locale: "nb" }] },
      },
      ja: extracted,
    });
  });

  // One save after the first write's temporary file is flushed, through Node's own write operations, that changes only
  // bytes the lenient decoding reads alike: a literal U+FFFD (EF BF BD) in OK's msgstr becomes a Windows-1252 `é`
  // (E9). Only a byte comparison sees it, so nothing is renamed over it; the retry's preflight then refuses bytes that
  // are not UTF-8 rather than read the E9 as U+FFFD and write that over it. Oracle: the document written out by hand
  // from the rule that a run which judged its entries keeps their results (Order rejected, nothing applied), with the
  // refusal as the run's problem, pinned as bytes; the catalog holds the save byte for byte.
  it("keeps a save of bytes that decode alike, refusing it on the retry", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Gr\uFFFDit");
    const literal = readFileSync(project.path("messages/nb.po"));
    const windows1252 = Buffer.from(
      literal.toString("latin1").replace("\u00EF\u00BF\u00BD", "\u00E9"),
      "latin1"
    );
    expect(windows1252.length).toBe(literal.length - 2);
    let saves = 0;
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (saves === 0) {
          saves += 1;
          writeFileSync(project.path("messages/nb.po"), windows1252);
        }
      },
    };
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
    };
    const run = await cli(project, ["apply", "--json"], {
      stdin: [utf8(patchText("nb", { [HELLO]: "Hei {name}", [ORDER]: "Ordre" }))],
      files,
    });

    expect(run).toStrictEqual({
      code: 1,
      stdout: `{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "CatalogUnreadable",
      "message": "messages/nb.po cannot be read: not UTF-8 text",
      "fix": "save messages/nb.po as UTF-8",
      "file": "messages/nb.po",
      "locale": "nb"
    }
  ],
  "applied": [],
  "unchanged": [],
  "rejected": [
    {
      "wire": "${ORDER}",
      "problems": [
        {
          "code": "PlaceholderMismatch",
          "message": "translation uses {}, the source {id}",
          "fix": "use exactly the source's placeholders in the msgstr in messages/nb.po",
          "file": "messages/nb.po",
          "locale": "nb",
          "key": "Order {id}",
          "wire": "${ORDER}"
        }
      ]
    }
  ]
}
`,
      stderr: "",
    });
    expect(saves).toBe(1);
    expect(readFileSync(project.path("messages/nb.po"))).toStrictEqual(windows1252);
  });

  // A run that judged its entries keeps their results: a directory replaces the catalog just before the first guarded
  // read, which Node's own read then fails on (EISDIR), a change; the retry's preflight refuses the path. The document
  // is the first judgment (OK unchanged, Order rejected), nothing applied, with the refusal as the run's problem.
  // Pinned as bytes.
  it("keeps the judged results when the retry's preflight refuses the catalog", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Greit");
    let replaced = false;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        if (!replaced) {
          replaced = true;
          rmSync(path);
          mkdirSync(path);
        }

        return NODE_CATALOG_FILES.read(path);
      },
    };
    const run = await cli(project, ["apply", "--json"], {
      stdin: [utf8(patchText("nb", { [HELLO]: "Hei {name}", [OK]: "Greit", [ORDER]: "Ordre" }))],
      files,
    });

    expect(run).toStrictEqual({
      code: 1,
      stdout: `{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "CatalogUnreadable",
      "message": "messages/nb.po cannot be read: EISDIR: illegal operation on a directory, read",
      "fix": "put the locale's PO file at messages/nb.po, readable by you (run \`elmera-intl extract\` once nothing else is there)",
      "file": "messages/nb.po",
      "locale": "nb"
    }
  ],
  "applied": [],
  "unchanged": [
    "${OK}"
  ],
  "rejected": [
    {
      "wire": "${ORDER}",
      "problems": [
        {
          "code": "PlaceholderMismatch",
          "message": "translation uses {}, the source {id}",
          "fix": "use exactly the source's placeholders in the msgstr in messages/nb.po",
          "file": "messages/nb.po",
          "locale": "nb",
          "key": "Order {id}",
          "wire": "${ORDER}"
        }
      ]
    }
  ]
}
`,
      stderr: "",
    });
  });
});

// The built `elmera-intl` executable, spawned as an agent's shell runs it.
const BIN = fileURLToPath(new URL("../bin/elmera-intl.js", import.meta.url));

// Unit under test: the built `elmera-intl apply --json`, with the catalog removed between the existence check and the
// read of the write's last guarded read: a hook the child loads first deletes it inside Node's own `existsSync`, the
// first time that is asked about the catalog after the temporary file's fsync. The guard takes the gone file for a
// change, and the retry's preflight refuses it. Oracle: the document written out by hand from the plan's rule that a
// run which judged its entries keeps their results (OK unchanged, Order rejected, nothing applied), with the refusal as
// the run's problem; nb.po is gone, no temporary file is left, and the other locales' catalogs stay. Pinned as bytes.
describe("apply with its catalog removed during the write's last read", { timeout: 20_000 }, () => {
  it("keeps the judged results and refuses the missing catalog", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    translate(project, "nb", "OK", "Greit");
    project.write(
      "remove-during-read.cjs",
      `const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const catalog = ${JSON.stringify(project.path("messages/nb.po"))};
const flush = fs.fsyncSync;
const exists = fs.existsSync;
let phase = "before";
fs.fsyncSync = (fd) => {
  flush(fd);
  if (phase === "before") phase = "flushed";
};
fs.existsSync = (path, ...rest) => {
  const present = exists(path, ...rest);
  if (phase === "flushed" && path === catalog && present) {
    fs.unlinkSync(catalog);
    phase = "removed";
  }
  return present;
};
syncBuiltinESMExports();
`
    );
    const spawned = spawnSync(
      execPath,
      ["--require", project.path("remove-during-read.cjs"), BIN, "apply", "--json"],
      {
        cwd: project.root,
        encoding: "utf8",
        input: patchText("nb", { [HELLO]: "Hei {name}", [OK]: "Greit", [ORDER]: "Ordre" }),
        ...project.spawnGuard(),
      }
    );

    expect({ code: spawned.status, stdout: spawned.stdout, stderr: spawned.stderr }).toStrictEqual({
      code: 1,
      stdout: `{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "CatalogMissing",
      "message": "messages/nb.po does not exist",
      "fix": "run \`elmera-intl extract\`",
      "file": "messages/nb.po",
      "locale": "nb"
    }
  ],
  "applied": [],
  "unchanged": [
    "${OK}"
  ],
  "rejected": [
    {
      "wire": "${ORDER}",
      "problems": [
        {
          "code": "PlaceholderMismatch",
          "message": "translation uses {}, the source {id}",
          "fix": "use exactly the source's placeholders in the msgstr in messages/nb.po",
          "file": "messages/nb.po",
          "locale": "nb",
          "key": "Order {id}",
          "wire": "${ORDER}"
        }
      ]
    }
  ]
}
`,
      stderr: "",
    });
    expect(readdirSync(project.path("messages")).toSorted()).toEqual(["en.po", "ja.po"]);
  });
});
