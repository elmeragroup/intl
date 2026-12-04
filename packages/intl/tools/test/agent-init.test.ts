import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Buffer } from "node:buffer";
import {
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import type { CatalogFileSystem } from "../src/catalog-files";
import { NODE_CATALOG_FILES } from "../src/catalog-files";
import { NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "../src/catalog-write";
import { NodePlatform } from "../src/project-services";
import type { CliRun } from "./apply-project";
import { cli as runCli } from "./apply-project";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";

const CONFIG = { include: ["src/**/*.tsx"], catalogs: "messages/{locale}.po", locales: ["nb"] };

// Oracle: the block, written out by hand from the plan's list (stack layer 9), every command and flag in it one the
// usage text in cli.test.ts lists.
const BLOCK = [
  "<!-- elmera-intl:start -->",
  "## Translations (elmera-intl)",
  "",
  "- Write UI text in English, with `<T>` or `useT`. Never edit a locale's PO catalog by hand.",
  "- If the project's config is not the `elmera-intl.json` in the directory you run commands from, pass `--config <path>` to every command below but `explain`, which reads no project.",
  "- After changing UI text, run `elmera-intl extract`.",
  "- Run `elmera-intl todo --json` to see which locales have work left.",
  '- For each locale with work, run `elmera-intl todo --locale <locale> --json`, translate its items into a patch, and run `elmera-intl apply <patch file> --json`. Fix each rejected entry and apply again. Repeat until `elmera-intl todo --locale <locale> --json` reports `"remaining": 0`.',
  "- Then run `elmera-intl check`, which must pass.",
  "- `elmera-intl explain agents` prints the full guide: the patch, what `apply` answers, and the rules it judges by.",
  "<!-- elmera-intl:end -->",
];
const LF_BLOCK = BLOCK.join("\n");
const CRLF_BLOCK = BLOCK.join("\r\n");

const FIX =
  "keep exactly one <!-- elmera-intl:start --> line before one <!-- elmera-intl:end --> line around the elmera-intl block, or remove every marker to have the block appended, then run `elmera-intl init --agent` again";

// Each test owns its project (see `Project`).
const it = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-init-", task.timeout);
  onCleanup(close);
  project.write("elmera-intl.json", JSON.stringify(CONFIG));

  return project;
});

// `cliProgram` in-process (`apply-project.ts`), its exit read as the executable reads it; a crash rejects with the
// thrown Error.
const cli = (project: Project, ...args: Array<string>): Promise<CliRun> => runCli(project, args);

// `cli`, its guarded writes run through `files`.
const cliWith = (project: Project, files: CatalogFileSystem, args: ReadonlyArray<string>): Promise<CliRun> =>
  runCli(project, args, { files });

// The `--json` document of a run that wrote or kept the file, written out by hand: the envelope's fields first.
const doneDocument = (file: string, action: string) =>
  `{\n  "schemaVersion": 1,\n  "ok": true,\n  "problems": [],\n  "file": ${JSON.stringify(file)},\n  "action": "${action}"\n}\n`;

// The file's path as the document names it: absolute, under the config's root at its real path.
const agentsPath = (project: Project, directory = "") =>
  join(realpathSync(project.root), directory, "AGENTS.md");

// Backdates the file, so a write in the next run would move its mtime.
function backdate(project: Project, relative: string): number {
  const past = new Date("2020-01-01T00:00:00Z");
  utimesSync(project.path(relative), past, past);

  return statSync(project.path(relative)).mtimeMs;
}

// Unit under test: `elmera-intl init --agent`. Oracle: the before and after files, written out by hand per case.
describe("init --agent", () => {
  it("creates AGENTS.md beside the config", async ({ project }) => {
    const run = await cli(project, "init", "--agent", "--json");

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "created"), stderr: "" });
    expect(project.read("AGENTS.md")).toBe(`${LF_BLOCK}\n`);
  });

  // AGENTS.md removed right after the file system says it exists, before it is read. Oracle: the contract by hand: a
  // file gone by its read is absent, so init creates it with the block, rather than crashing on the read's ENOENT.
  it("creates AGENTS.md removed after its existence check", async ({ project }) => {
    project.write("AGENTS.md", "# Project\n");
    const agents = project.path("AGENTS.md");
    let removed = false;
    const platform = Layer.effect(
      FileSystem.FileSystem,
      FileSystem.FileSystem.useSync((live) => ({
        ...live,
        exists: (path: string) =>
          live.exists(path).pipe(
            Effect.tap((exists) =>
              Effect.sync(() => {
                if (exists && !removed && path === agents) {
                  removed = true;
                  rmSync(agents);
                }
              })
            )
          ),
      }))
    ).pipe(Layer.provideMerge(NodePlatform));
    const run = await runCli(project, ["init", "--agent", "--json"], { platform });

    expect({ run, removed, agents: project.read("AGENTS.md") }).toEqual({
      run: { code: 0, stdout: doneDocument(agentsPath(project), "created"), stderr: "" },
      removed: true,
      agents: `${LF_BLOCK}\n`,
    });
  });

  it.for([
    ["ending in a line break", "# Project\n\nRun `pnpm test`.\n", "# Project\n\nRun `pnpm test`.\n\n"],
    ["ending without a line break", "# Project", "# Project\n\n"],
    ["ending in a blank line", "# Project\n\n", "# Project\n\n"],
    ["empty", "", ""],
  ] as const)(
    "appends the block after a blank line to a file %s",
    async ([_label, before, kept], { project }) => {
      project.write("AGENTS.md", before);
      const run = await cli(project, "init", "--agent", "--json");

      expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "updated"), stderr: "" });
      expect(project.read("AGENTS.md")).toBe(`${kept}${LF_BLOCK}\n`);
    }
  );

  it("replaces only the block, keeping the text around it byte for byte", async ({ project }) => {
    const before =
      "# Project\n\nBefore.\n<!-- elmera-intl:start -->\nOld instructions.\n<!-- elmera-intl:end -->\nAfter, no break";
    project.write("AGENTS.md", before);
    const run = await cli(project, "init", "--agent", "--json");

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "updated"), stderr: "" });
    expect(project.read("AGENTS.md")).toBe(`# Project\n\nBefore.\n${LF_BLOCK}\nAfter, no break`);
  });

  // The rerun finds the block it wrote: nothing to write, so the file's bytes and its mtime stay.
  it("leaves the file unwritten on a rerun", async ({ project }) => {
    project.write("AGENTS.md", "# Project\n");
    expect((await cli(project, "init", "--agent")).code).toBe(0);
    const after = `# Project\n\n${LF_BLOCK}\n`;
    expect(project.read("AGENTS.md")).toBe(after);
    const mtime = backdate(project, "AGENTS.md");

    const run = await cli(project, "init", "--agent", "--json");

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "unchanged"), stderr: "" });
    expect(project.read("AGENTS.md")).toBe(after);
    expect(statSync(project.path("AGENTS.md")).mtimeMs).toBe(mtime);
  });

  it("writes a CRLF block into a CRLF file, and keeps it on a rerun", async ({ project }) => {
    project.write("AGENTS.md", "# Project\r\n\r\nRules.\r\n");
    expect((await cli(project, "init", "--agent", "--json")).code).toBe(0);
    const after = `# Project\r\n\r\nRules.\r\n\r\n${CRLF_BLOCK}\r\n`;
    expect(project.read("AGENTS.md")).toBe(after);

    const rerun = await cli(project, "init", "--agent", "--json");

    expect(rerun.stdout).toBe(doneDocument(agentsPath(project), "unchanged"));
    expect(project.read("AGENTS.md")).toBe(after);
  });

  // A file whose first line ends in one kind of break and whose last ends in another: the block takes the first break,
  // and the file's last line already ends in a break, so one more makes the blank line before the block. After a lone
  // CR, an LF would join it into one CRLF break, so two LFs do; a file already ending in a blank line (an LF, then a
  // lone CR) gets no break at all, the block right after its CR. Oracle: the bytes written out by hand per case.
  it.for([
    [
      "a lone CR first, a CRLF last",
      "# Project\rworking notes\r\n",
      `# Project\rworking notes\r\n\r${BLOCK.join("\r")}\r`,
    ],
    ["an LF first, a lone CR last", "first\nlast\r", `first\nlast\r\n\n${LF_BLOCK}\n`],
    ["an LF first, a blank line ending in a lone CR last", "first\nlast\n\r", `first\nlast\n\r${LF_BLOCK}\n`],
  ] as const)(
    "appends after one blank line to a file ending in a break of another kind: %s",
    async ([, before, after], { project }) => {
      project.write("AGENTS.md", before);
      const run = await cli(project, "init", "--agent", "--json");

      expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "updated"), stderr: "" });
      expect(project.read("AGENTS.md")).toBe(after);
    }
  );

  it("replaces a block in a CRLF file with a CRLF block", async ({ project }) => {
    project.write(
      "AGENTS.md",
      "# Project\r\n<!-- elmera-intl:start -->\r\nOld.\r\n<!-- elmera-intl:end -->\r\n"
    );
    expect((await cli(project, "init", "--agent")).code).toBe(0);
    expect(project.read("AGENTS.md")).toBe(`# Project\r\n${CRLF_BLOCK}\r\n`);
  });

  // A file whose lines end in a lone CR (classic Mac OS): its marker lines are lines of their own, so the one block is
  // replaced, never appended as a second, and the new block takes the file's CR breaks.
  it("replaces a block in a CR-only file with a CR block", async ({ project }) => {
    project.write(
      "AGENTS.md",
      "# Project\r<!-- elmera-intl:start -->\rOld.\r<!-- elmera-intl:end -->\rAfter.\r"
    );
    const run = await cli(project, "init", "--agent", "--json");

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "updated"), stderr: "" });
    const after = project.read("AGENTS.md");
    expect(after).toBe(`# Project\r${BLOCK.join("\r")}\rAfter.\r`);
    expect(after.split("<!-- elmera-intl:start -->")).toHaveLength(2);
  });

  // Any marker layout but one start before one end leaves no one span that is the block: refused, the file untouched.
  it.for([
    [
      "a duplicate start marker",
      "<!-- elmera-intl:start -->\nOne.\n<!-- elmera-intl:start -->\nTwo.\n<!-- elmera-intl:end -->\n",
      "AGENTS.md holds 2 start and 1 end markers",
    ],
    [
      "the end marker before the start marker",
      "# Project\n<!-- elmera-intl:end -->\nText.\n<!-- elmera-intl:start -->\n",
      "AGENTS.md has its end marker before its start marker",
    ],
    [
      "a start marker alone",
      "# Project\n<!-- elmera-intl:start -->\n",
      "AGENTS.md has a start marker without an end marker",
    ],
    [
      "an end marker alone",
      "<!-- elmera-intl:end -->\n",
      "AGENTS.md has an end marker without a start marker",
    ],
  ] as const)("refuses %s, the file untouched", async ([_label, before, message], { project }) => {
    project.write("AGENTS.md", before);
    const mtime = backdate(project, "AGENTS.md");

    const run = await cli(project, "init", "--agent", "--json");

    expect([run.code, run.stderr]).toEqual([1, ""]);
    expect(JSON.parse(run.stdout)).toEqual({
      schemaVersion: 1,
      ok: false,
      problems: [{ code: "AgentsBlockInvalid", message, fix: FIX, file: "AGENTS.md" }],
    });
    expect(project.read("AGENTS.md")).toBe(before);
    expect(statSync(project.path("AGENTS.md")).mtimeMs).toBe(mtime);
  });

  it("prints a refusal's problem on stderr without --json", async ({ project }) => {
    project.write("AGENTS.md", "<!-- elmera-intl:end -->\n");
    const run = await cli(project, "init", "--agent");

    expect(run).toEqual({
      code: 1,
      stdout: "",
      stderr: `AGENTS.md: AgentsBlockInvalid: AGENTS.md has an end marker without a start marker\n  fix: ${FIX}\n`,
    });
  });

  it("prints the file and what it did without --json", async ({ project }) => {
    expect(await cli(project, "init", "--agent")).toEqual({
      code: 0,
      stdout: `${agentsPath(project)}: created\n`,
      stderr: "",
    });
  });

  // A marker counts only as a line of its own: mentions inside prose (here backticked, around a publishing section) are
  // ordinary text, so the file has no block, gets one appended, and keeps every original byte.
  it("appends the block to a file that only mentions the markers inline", async ({ project }) => {
    const before = [
      "# Project",
      "",
      "Generated sections sit between `<!-- elmera-intl:start -->` and `<!-- elmera-intl:end -->`; never edit them.",
      "",
      "## Publishing",
      "",
      "Run `pnpm release`. The text after `<!-- elmera-intl:start -->` is regenerated.",
      "Stop at `<!-- elmera-intl:end -->`.",
      "",
    ].join("\n");
    project.write("AGENTS.md", before);
    const run = await cli(project, "init", "--agent", "--json");

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "updated"), stderr: "" });
    expect(project.read("AGENTS.md")).toBe(`${before}\n${LF_BLOCK}\n`);
  });

  // Marker lines indented or with trailing spaces still stand alone, and the block replaces the span between them.
  it("reads an indented marker line as a marker", async ({ project }) => {
    project.write(
      "AGENTS.md",
      "# Project\n  <!-- elmera-intl:start -->  \nOld.\n\t<!-- elmera-intl:end -->\nAfter.\n"
    );
    expect((await cli(project, "init", "--agent")).code).toBe(0);
    expect(project.read("AGENTS.md")).toBe(`# Project\n  ${LF_BLOCK}\nAfter.\n`);
  });

  // A file that is not UTF-8 is refused, untouched: decoding it leniently would rewrite each bad byte as U+FFFD. Latin-1
  // `å` is the lone byte 0xE5, Windows-1252 `é` the lone byte 0xE9, neither UTF-8.
  it.for([
    ["Latin-1 `På plass`", "# P\u00E5 plass\n"],
    ["Windows-1252 `Café`", "# Caf\u00E9\n"],
  ] as const)(
    "refuses a %s file as AgentsBlockInvalid, its bytes untouched",
    async ([, text], { project }) => {
      const bytes = Uint8Array.from(text, (character) => character.codePointAt(0) ?? 0);
      writeFileSync(project.path("AGENTS.md"), bytes);
      const run = await cli(project, "init", "--agent", "--json");

      expect([run.code, run.stderr]).toEqual([1, ""]);
      expect(JSON.parse(run.stdout)).toEqual({
        schemaVersion: 1,
        ok: false,
        problems: [
          { code: "AgentsBlockInvalid", message: "AGENTS.md is not UTF-8 text", fix: FIX, file: "AGENTS.md" },
        ],
      });
      expect(new Uint8Array(readFileSync(project.path("AGENTS.md")))).toStrictEqual(bytes);
    }
  );

  // A byte order mark stays the file's first bytes, on an append, a replacement, and a rerun that writes nothing.
  it.for([
    ["appended to", "\uFEFF# Project\n", `\uFEFF# Project\n\n${LF_BLOCK}\n`],
    [
      "replaced in",
      "\uFEFF<!-- elmera-intl:start -->\nOld.\n<!-- elmera-intl:end -->\n",
      `\uFEFF${LF_BLOCK}\n`,
    ],
  ] as const)("keeps a byte order mark in a file the block is %s", async ([, before, after], { project }) => {
    project.write("AGENTS.md", before);
    expect((await cli(project, "init", "--agent")).code).toBe(0);
    expect(readFileSync(project.path("AGENTS.md")).subarray(0, 3)).toStrictEqual(
      Buffer.from([0xef, 0xbb, 0xbf])
    );
    expect(project.read("AGENTS.md")).toBe(after);

    expect((await cli(project, "init", "--agent", "--json")).stdout).toBe(
      doneDocument(agentsPath(project), "unchanged")
    );
  });

  // Another writer saving between the read and the write: the run reads and plans again from the saved text, and
  // writes the block into it, so the save survives.
  it("plans again from a save that lands before its write", async ({ project }) => {
    project.write("AGENTS.md", "# Project\n");
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        if (saves === 0) {
          saves += 1;
          writeFileSync(path, "# Project\n\nSaved meanwhile.\n");
        }

        return NODE_CATALOG_FILES.read(path);
      },
    };
    const run = await cliWith(project, files, ["init", "--agent", "--json"]);

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "updated"), stderr: "" });
    expect(project.read("AGENTS.md")).toBe(`# Project\n\nSaved meanwhile.\n\n${LF_BLOCK}\n`);
  });

  // A save landing after the write's temporary file is flushed, before its rename, through Node's own write operations:
  // the check asked last sees it, so nothing is renamed over it; the run plans again from the saved text and writes the
  // block into it, so the save survives.
  it("plans again from a save made while its write flushed", async ({ project }) => {
    project.write("AGENTS.md", "# Project\n");
    let saves = 0;
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (saves === 0) {
          saves += 1;
          writeFileSync(project.path("AGENTS.md"), "# Project\n\nSaved meanwhile.\n");
        }
      },
    };
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
    };
    const run = await cliWith(project, files, ["init", "--agent", "--json"]);

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "updated"), stderr: "" });
    expect(saves).toBe(1);
    expect(project.read("AGENTS.md")).toBe(`# Project\n\nSaved meanwhile.\n\n${LF_BLOCK}\n`);
  });

  // AGENTS.md a link to first.md, saved and retargeted to second.md after the write's temporary file is flushed,
  // through Node's own write operations: the rename would land on first.md, which the path no longer names, over the
  // save. Oracle: the contract by hand: nothing is renamed; the run plans again from the file the link now names and
  // writes the block into it. first.md keeps the save byte for byte, the link stays as retargeted.
  it("plans again when its link is retargeted while its write flushed", async ({ project }) => {
    project.write("first.md", "# Project\n");
    project.write("second.md", "# Project\n");
    symlinkSync("first.md", project.path("AGENTS.md"));
    let saves = 0;
    const ops = {
      ...NODE_CATALOG_WRITE_OPS,
      fsync: (fd: number) => {
        NODE_CATALOG_WRITE_OPS.fsync(fd);

        if (saves === 0) {
          saves += 1;
          writeFileSync(project.path("first.md"), "# Project\n\nSaved meanwhile.\n");
          symlinkSync("second.md", project.path("AGENTS.next"));
          renameSync(project.path("AGENTS.next"), project.path("AGENTS.md"));
        }
      },
    };
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) => writeCatalogFile(ops, path, bytes, check),
    };
    const run = await cliWith(project, files, ["init", "--agent", "--json"]);

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project), "updated"), stderr: "" });
    expect({
      saves,
      first: project.read("first.md"),
      link: readlinkSync(project.path("AGENTS.md")),
      second: project.read("second.md"),
    }).toEqual({
      saves: 1,
      first: "# Project\n\nSaved meanwhile.\n",
      link: "second.md",
      second: `# Project\n\n${LF_BLOCK}\n`,
    });
  });

  // A save that changes only bytes the lenient decoding reads alike: a literal U+FFFD (EF BF BD) becomes a
  // Windows-1252 `é` (E9) before the guarded read. Only a byte comparison sees it; the run plans again from the saved
  // bytes, which are not UTF-8, so it refuses them, the save untouched.
  it("takes a save of bytes that decode alike for a change", async ({ project }) => {
    project.write("AGENTS.md", "# Caf\uFFFD\n");
    const saved = Uint8Array.from([0x23, 0x20, 0x43, 0x61, 0x66, 0xe9, 0x0a]);
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        if (saves === 0) {
          saves += 1;
          writeFileSync(path, saved);
        }

        return NODE_CATALOG_FILES.read(path);
      },
    };
    const run = await cliWith(project, files, ["init", "--agent", "--json"]);

    expect([run.code, run.stderr]).toEqual([1, ""]);
    expect(JSON.parse(run.stdout)).toEqual({
      schemaVersion: 1,
      ok: false,
      problems: [
        { code: "AgentsBlockInvalid", message: "AGENTS.md is not UTF-8 text", fix: FIX, file: "AGENTS.md" },
      ],
    });
    expect(new Uint8Array(readFileSync(project.path("AGENTS.md")))).toStrictEqual(saved);
  });

  // A save before each write: nothing is written over it, and the run fails as a crash (exit 2), telling the user to
  // rerun. The file holds the last save.
  it("writes nothing and fails when the file changes before both writes", async ({ project }) => {
    project.write("AGENTS.md", "# Project\n");
    let saves = 0;
    const files: CatalogFileSystem = {
      ...NODE_CATALOG_FILES,
      read: (path) => {
        saves += 1;
        writeFileSync(path, `# Project\n\nSave ${saves}.\n`);

        return NODE_CATALOG_FILES.read(path);
      },
    };

    await expect(cliWith(project, files, ["init", "--agent", "--json"])).rejects.toThrow(
      `${agentsPath(project)} changed while init --agent wrote it, on the retry too; nothing was written. Rerun \`elmera-intl init --agent\` once nothing else is saving it`
    );
    expect(saves).toBe(2);
    expect(project.read("AGENTS.md")).toBe("# Project\n\nSave 2.\n");
  });

  // Every command the block `init --agent` writes names is one the CLI runs, with `--config` where the block says to
  // pass it: with its placeholders filled in, none is a usage error (exit 2). The commands are read from the file init
  // wrote, so a command the code writes and the CLI does not parse fails here; the byte-for-byte cases above hold the
  // wording.
  it("names only commands and flags the CLI parses", async ({ project }) => {
    expect((await cli(project, "init", "--agent")).code).toBe(0);
    const commands = [...project.read("AGENTS.md").matchAll(/`elmera-intl ([^`]+)`/gu)].map(
      ([, command]) => command ?? ""
    );
    // The seven the block names (the per-locale to-do list twice), so a block that lost its commands cannot pass empty.
    expect(commands).toHaveLength(7);
    project.write("app/elmera-intl.json", JSON.stringify(CONFIG));
    const filled = (command: string) =>
      command.replace("<locale>", "nb").replace("<patch file>", "patch.json").split(" ");

    // One after another (each may write the project's catalogs), `--config` on every command but `explain`, as the
    // block says.
    const exits = await commands.reduce<Promise<ReadonlyArray<readonly [string, number]>>>(
      async (previous, command) => {
        const done = await previous;
        const config = command.startsWith("explain") ? [] : ["--config", "app/elmera-intl.json"];
        const run = await cli(project, ...filled(command), ...config);

        return [...done, [command, run.code] as const];
      },
      Promise.resolve([])
    );
    expect(exits.filter(([, code]) => code === 2)).toEqual([]);
    expect(exits).toHaveLength(commands.length);
  });

  // `--config` decides which directory: the file goes beside the config named, not in the working directory.
  it("writes beside the config --config names", async ({ project }) => {
    project.write("app/elmera-intl.json", JSON.stringify(CONFIG));
    const run = await cli(project, "init", "--config", "app/elmera-intl.json", "--agent", "--json");

    expect(run).toEqual({ code: 0, stdout: doneDocument(agentsPath(project, "app"), "created"), stderr: "" });
    expect(project.read("app/AGENTS.md")).toBe(`${LF_BLOCK}\n`);
    expect(existsSync(project.path("AGENTS.md"))).toBe(false);
  });

  // The project loads as for every command: a config that does not is the usual refusal, and nothing is written.
  it("refuses a missing config, writing nothing", async ({ project }) => {
    const missing = join(project.root, "app", "elmera-intl.json");
    project.write("app/.keep", "");
    const run = await cli(project, "init", "--agent", "--json", "--config", "app/elmera-intl.json");

    expect([run.code, run.stderr]).toEqual([1, ""]);
    expect(JSON.parse(run.stdout)).toMatchObject({
      schemaVersion: 1,
      ok: false,
      problems: [{ code: "ConfigInvalid", message: `${missing} not found` }],
    });
    expect(existsSync(project.path("app/AGENTS.md"))).toBe(false);
  });
});
