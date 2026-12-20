import { describe, expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Buffer } from "node:buffer";
import { readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import { CatalogFiles } from "../src/catalog-files";
import type { OneShotCommand } from "../src/command-run";
import { oneShot } from "../src/command-run";
import { NodePlatform, projectServices } from "../src/project-services";
import { Reporter } from "../src/reporter";
import type { Project } from "./project-fixture";
import { component, it, wrapped } from "./watch-project";

// A storage operation on nb a hook runs after.
type Operation = "read" | "readExisting";

// Runs `command` on `files`, with the problems and summary collected.
const run = (
  project: Project,
  command: OneShotCommand,
  files: Layer.Layer<CatalogFiles, never, FileSystem.FileSystem>,
  platform = NodePlatform
) => {
  let output = "";

  return oneShot(command, {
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
      projectServices(files, platform),
    ]),
    Effect.exit,
    Effect.map((exit) => ({ exit, output }))
  );
};

// Node's catalog files, running `after` once, right after the first `operation` on `file` (nb's).
const afterFirst = (
  project: Project,
  operation: Operation,
  after: () => void,
  file = "messages/nb.po"
): Layer.Layer<CatalogFiles, never, FileSystem.FileSystem> => {
  const nb = project.path(file);
  let done = false;
  const hook = (path: string) =>
    Effect.sync(() => {
      if (!done && path === nb) {
        done = true;
        after();
      }
    });

  return wrapped((live) =>
    operation === "read"
      ? { ...live, read: (path: string) => live.read(path).pipe(Effect.tap(() => hook(path))) }
      : {
          ...live,
          readExisting: (path: string) => live.readExisting(path).pipe(Effect.tap(() => hook(path))),
        }
  );
};

// `check` reads each PO where its rules read it and again for each compile (its locale's, and the English pass from
// the first locale's), as the loaders will read it: a PO removed in between fails that read, and one replaced in
// between is not the PO the rules passed. Unit under test: `oneShot("check")`, the in-process run the hosts share, on
// the project's services on Node with a hook after one read of nb. Oracle: the layer 4 check, by hand (62bfdb1): a PO
// removed after its first read, or after the Norwegian compile's, crashes with the next read's ENOENT; and the contract
// by hand: a malformed one swapped in is CatalogChanged at the next read (the English pass's, after the Norwegian
// compile), reported once and compiled by no pass.
describe("check reads each catalog again to compile it", () => {
  // Extracts the seeded project and translates its one message, so check passes as it stands.
  const synced = Effect.fnUntraced(function* (project: Project) {
    yield* run(project, "extract", CatalogFiles.layer());
    project.write(
      "messages/nb.po",
      project.read("messages/nb.po").replace(`msgid "Hello"\nmsgstr ""`, `msgid "Hello"\nmsgstr "Hei"`)
    );
  });

  // A moment in check's reads of nb: its first read (the rules'), or its read for the Norwegian compile, after which
  // only the English pass reads it again.
  type Moment = { readonly when: string; readonly operation: Operation };
  const MOMENTS: ReadonlyArray<Moment> = [
    { when: "its first read", operation: "read" },
    { when: "the Norwegian compile's read", operation: "readExisting" },
  ];

  it.effect.each(MOMENTS)("crashes on a PO removed after $when", ({ operation }, { project }) =>
    Effect.gen(function* () {
      yield* synced(project);
      const { exit } = yield* run(
        project,
        "check",
        afterFirst(project, operation, () => {
          rmSync(project.path("messages/nb.po"));
        })
      );

      expect(Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : exit).toMatch(/^Error: ENOENT/u);
    })
  );

  it.effect.each(MOMENTS)(
    "reports a malformed PO swapped in after $when as changed",
    ({ operation }, { project }) =>
      Effect.gen(function* () {
        yield* synced(project);
        const { exit, output } = yield* run(
          project,
          "check",
          afterFirst(project, operation, () => {
            project.write("messages/nb.po", `${project.read("messages/nb.po")}msgid "Broken\n`);
          })
        );

        expect({ exit, output }).toEqual({
          exit: Exit.succeed("problems"),
          output:
            "messages/nb.po: CatalogChanged: nb's catalog messages/nb.po changed between validation and compilation, so check did not compile it\n" +
            "  fix: run `elmera-intl check` again after the catalogs stop changing\n" +
            "1 messages; 1 problem(s)\n",
        });
      })
  );
});

// Catalogs reached through a directory link that a deploy retargets from one revision to the next while `check` reads
// them. Revision A translates only nb, B only sv, each catalog with its own locale's header: each fails `check` alone,
// on the locale it leaves untranslated (asserted first). Retargeted right after the rules read A's nb, the rules read
// B's sv, and both rules pass; the compile then reads B's nb, where an untranslated entry compiles as English. Unit
// under test: `oneShot("check")` on the project's services on Node, with that retarget after nb's first read. Oracle:
// the contract by hand: no run over two revisions that each fail passes, and nb's compile read, which differs from its
// rules' read, is the change `check` reports (`CatalogChanged`, exit 1).
describe("check reads catalogs whose directory a link retargets meanwhile", () => {
  it.effect("reports the catalog that changed between its reads", ({ project }) =>
    Effect.gen(function* () {
      const config = (catalogs: string) =>
        project.write(
          "elmera-intl.json",
          JSON.stringify({ include: ["src/**/*.{ts,tsx}"], catalogs, locales: ["nb", "sv"] })
        );
      const translate = (from: string, to: string, text: string) =>
        project.write(
          to,
          project.read(from).replace(`msgid "Hello"\nmsgstr ""`, `msgid "Hello"\nmsgstr "${text}"`)
        );
      config("b/{locale}.po");
      yield* run(project, "extract", CatalogFiles.layer());
      config("a/{locale}.po");
      yield* run(project, "extract", CatalogFiles.layer());
      translate("a/nb.po", "a/nb.po", "Hei");
      translate("b/sv.po", "b/sv.po", "Hej");
      config("current/{locale}.po");
      const alone = [];
      for (const revision of ["a", "b"]) {
        rmSync(project.path("current"), { force: true });
        symlinkSync(revision, project.path("current"));
        const { exit, output } = yield* run(project, "check", CatalogFiles.layer());
        alone.push({ exit, problems: output.split("\n").filter((line) => line.startsWith("current/")) });
      }
      rmSync(project.path("current"));
      symlinkSync("a", project.path("current"));
      let retargeted = false;
      const files = afterFirst(
        project,
        "read",
        () => {
          retargeted = true;
          symlinkSync("b", project.path("next"));
          renameSync(project.path("next"), project.path("current"));
        },
        "current/nb.po"
      );
      const { exit, output } = yield* run(project, "check", files);

      expect({ alone, retargeted, exit, output }).toEqual({
        alone: [
          {
            exit: Exit.succeed("problems"),
            problems: [`current/sv.po: TranslationMissing: untranslated ["Hello"]`],
          },
          {
            exit: Exit.succeed("problems"),
            problems: [`current/nb.po: TranslationMissing: untranslated ["Hello"]`],
          },
        ],
        retargeted: true,
        exit: Exit.succeed("problems"),
        output:
          "current/nb.po: CatalogChanged: nb's catalog current/nb.po changed between validation and compilation, so check did not compile it\n" +
          "  fix: run `elmera-intl check` again after the catalogs stop changing\n" +
          "1 messages; 1 problem(s)\n",
      });
    })
  );
});

// With `en` configured after `nb`, `check` compiles `en` from its own PO, `en.po`, never from the first locale's. Unit
// under test: `oneShot("check")` on the project's services on Node, a malformed `en.po` swapped in right after the
// rules read it. Oracle: the contract by hand: the compile reads `en.po` again, so the swap is a CatalogChanged naming
// `messages/en.po` (compiled from `nb.po`, which no hook changes, `en` would pass).
describe("check compiles a configured en from en.po", () => {
  it.effect("reports an en.po swapped in after its first read as changed", ({ project }) =>
    Effect.gen(function* () {
      project.write(
        "elmera-intl.json",
        '{ "include": ["src/**/*.{ts,tsx}"], "catalogs": "messages/{locale}.po", "locales": ["nb", "en"] }'
      );
      yield* run(project, "extract", CatalogFiles.layer());
      project.write(
        "messages/nb.po",
        project.read("messages/nb.po").replace(`msgid "Hello"\nmsgstr ""`, `msgid "Hello"\nmsgstr "Hei"`)
      );
      const en = project.path("messages/en.po");
      let swapped = false;
      const files = wrapped((live) => ({
        ...live,
        read: (path: string) =>
          live.read(path).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (!swapped && path === en) {
                  swapped = true;
                  project.write("messages/en.po", `${project.read("messages/en.po")}msgid "Broken\n`);
                }
              })
            )
          ),
      }));
      const { exit, output } = yield* run(project, "check", files);

      expect(swapped).toBe(true);
      expect(output).toContain("messages/en.po: CatalogChanged");
      expect(exit).toEqual(Exit.succeed("problems"));
    })
  );
});

// A one-shot `extract` is the developer's own command: it writes the catalog it planned over whatever an existing PO
// holds by then, a msgstr saved since its read included, where a watch's sync yields to such a save. Unit under test:
// `oneShot("extract")`, the in-process run the hosts share, on the project's services on Node with a hook after its
// read of nb. Oracle: the contract by hand (`extractCatalogs`: writes over whatever a catalog that existed at its read
// holds): the save is gone, and the message added since the last extract is written.
describe("extract writes over a catalog saved while it runs", () => {
  it.effect("writes its planned catalog over a msgstr saved after its read", ({ project }) =>
    Effect.gen(function* () {
      yield* run(project, "extract", CatalogFiles.layer());
      project.write("src/ready.tsx", component("Ready"));
      let saved = "";
      const { exit } = yield* run(
        project,
        "extract",
        afterFirst(project, "read", () => {
          project.write(
            "messages/nb.po",
            project.read("messages/nb.po").replace(`msgid "Hello"\nmsgstr ""`, `msgid "Hello"\nmsgstr "Hei"`)
          );
          saved = project.read("messages/nb.po");
        })
      );
      const nb = project.read("messages/nb.po");

      expect(saved).toContain(`msgid "Hello"\nmsgstr "Hei"`);
      expect(exit).toEqual(Exit.succeed("ok"));
      expect(nb).toMatch(/msgid "Hello"\nmsgstr ""\n[\s\S]*msgid "Ready"\nmsgstr ""/u);
    })
  );

  // A save after the planning read that is not UTF-8 is overwritten too, as the changeset documents, not refused: its
  // bytes are not the planned text's, even where a lenient decoding reads them alike (a lone 0xE9 and the planned
  // U+FFFD, EF BF BD, both decode to U+FFFD), so the write is never reported unchanged while the bytes differ.
  it.effect("writes its planned catalog over a save after its read that is not UTF-8", ({ project }) =>
    Effect.gen(function* () {
      yield* run(project, "extract", CatalogFiles.layer());
      const path = project.path("messages/nb.po");
      const planned = Buffer.from(
        readFileSync(path, "utf8").replace(`msgid "Hello"\nmsgstr ""`, `msgid "Hello"\nmsgstr "Caf\uFFFD"`),
        "utf8"
      );
      writeFileSync(path, planned);
      const replacement = Buffer.from([0xef, 0xbf, 0xbd]);
      const at = planned.indexOf(replacement);
      const saved = Buffer.concat([planned.subarray(0, at), Buffer.from([0xe9]), planned.subarray(at + 3)]);

      // The collision this test depends on: decoded leniently, the save is the planned text, though its bytes differ.
      expect({
        lenient: saved.toString("utf8") === planned.toString("utf8"),
        sameBytes: saved.equals(planned),
      }).toEqual({
        lenient: true,
        sameBytes: false,
      });
      const { exit, output } = yield* run(
        project,
        "extract",
        afterFirst(project, "read", () => {
          writeFileSync(path, saved);
        })
      );

      expect({ exit, output, nb: readFileSync(path) }).toEqual({
        exit: Exit.succeed("ok"),
        output: "1 messages; wrote 1 file(s)\n",
        nb: planned,
      });
    })
  );
});

// A catalog `extract` read as absent is planned from nothing, so a file a second writer created there since holds what
// the plan never read (#187). Unit under test: `oneShot("extract")` on the project's services on Node, on a project
// never extracted, with a hook after its read of nb that creates nb's catalog. Oracle: the contract by hand
// (`extractCatalogs`: a catalog read as absent is written only while it still is): nb's write is refused with one
// `CatalogChanged` (its printed form, problem.ts), exit 1, nothing written, and the catalog is as the other writer
// wrote it.
describe("extract leaves a catalog created after it read none", () => {
  it.effect("refuses nb's write, keeping the catalog another writer created", ({ project }) =>
    Effect.gen(function* () {
      const created = `msgid ""\nmsgstr ""\n"Language: nb\\n"\n\nmsgid "Hello"\nmsgstr "Hei"\n`;
      const { exit, output } = yield* run(
        project,
        "extract",
        afterFirst(project, "read", () => {
          project.write("messages/nb.po", created);
        })
      );

      expect({ exit, output, nb: project.read("messages/nb.po") }).toEqual({
        exit: Exit.succeed("problems"),
        output:
          "messages/nb.po: CatalogChanged: nb's catalog messages/nb.po was absent when extract read it, and its write found the path changed since, so extract did not write it\n" +
          "  fix: check where the path leads, through any link on it (the file's or a directory's), and correct it if it reaches a file that is not nb's catalog; then run `elmera-intl extract` again, which reads what is there now\n" +
          "1 messages; wrote 0 file(s)\n",
        nb: created,
      });
    })
  );
});

// A catalog whose bytes are not all UTF-8: a translator's editor saved "Hello"'s msgstr in Windows-1252, its `é` the
// byte 0xE9, isolated: it would start a three-byte UTF-8 sequence, but the ASCII `"` after it ends that sequence.
// Decoded leniently, that byte reads as U+FFFD, and a write of that text would put U+FFFD in its place for good (#146).
// Unit under test: `oneShot("extract")` and `oneShot("check")` on the project's services on Node. Oracle: the contract
// by hand: the catalog is refused as `CatalogUnreadable` "not UTF-8 text", naming the file, with the fix to save it as
// UTF-8 (the problem's printed form, problem.ts), and before anything is written, so every catalog keeps its bytes; a
// correctly encoded U+FFFD (EF BF BD) is UTF-8 like any other character, and reads as it is.
describe("a catalog that is not UTF-8", () => {
  const unreadable = (file: string) =>
    `${file}: CatalogUnreadable: ${file} cannot be read: not UTF-8 text\n  fix: save ${file} as UTF-8\n`;

  // The locale's catalog with "Hello" translated as `text`, encoded as `encoding`: every other character is ASCII.
  const translated = (project: Project, locale: string, text: string, encoding: "latin1" | "utf8") => {
    const path = project.path(`messages/${locale}.po`);
    const bytes = Buffer.from(
      readFileSync(path, "utf8").replace(`msgid "Hello"\nmsgstr ""`, `msgid "Hello"\nmsgstr "${text}"`),
      encoding
    );
    writeFileSync(path, bytes);

    return bytes;
  };

  // A catalog in sync: a lenient read would find nothing to write, so this is the refusal alone.
  it.effect("extract refuses it in sync, its bytes as they were", ({ project }) =>
    Effect.gen(function* () {
      yield* run(project, "extract", CatalogFiles.layer());
      const bytes = translated(project, "nb", "Caf\u00E9", "latin1");
      const { exit, output } = yield* run(project, "extract", CatalogFiles.layer());

      expect(bytes).toContain(0xe9);
      expect({ exit, output, bytes: readFileSync(project.path("messages/nb.po")) }).toEqual({
        exit: Exit.succeed("problems"),
        output: `${unreadable("messages/nb.po")}1 messages; wrote 0 file(s)\n`,
        bytes,
      });
    })
  );

  // The earlier locale's rewrite is due (a new message), the later one's catalog is not UTF-8: the plan is refused
  // whole, so the earlier catalog is not written either.
  it.effect("extract writes no catalog when a later one is not UTF-8", ({ project }) =>
    Effect.gen(function* () {
      project.write(
        "elmera-intl.json",
        '{ "include": ["src/**/*.{ts,tsx}"], "catalogs": "messages/{locale}.po", "locales": ["nb", "sv"] }'
      );
      yield* run(project, "extract", CatalogFiles.layer());
      project.write("src/ready.tsx", component("Ready"));
      const nb = readFileSync(project.path("messages/nb.po"));
      const sv = translated(project, "sv", "Caf\u00E9", "latin1");
      const { exit, output } = yield* run(project, "extract", CatalogFiles.layer());

      expect({
        exit,
        output,
        nb: readFileSync(project.path("messages/nb.po")),
        sv: readFileSync(project.path("messages/sv.po")),
      }).toEqual({
        exit: Exit.succeed("problems"),
        output: `${unreadable("messages/sv.po")}2 messages; wrote 0 file(s)\n`,
        nb,
        sv,
      });
    })
  );

  // Saved as UTF-8 again right after the rules read it, so the refusal is the rules read's own: a compile's read of
  // the PO would find it valid.
  it.effect("check reports it", ({ project }) =>
    Effect.gen(function* () {
      yield* run(project, "extract", CatalogFiles.layer());
      const path = project.path("messages/nb.po");
      const valid = readFileSync(path, "utf8").replace(
        `msgid "Hello"\nmsgstr ""`,
        `msgid "Hello"\nmsgstr "Caf\u00E9"`
      );
      translated(project, "nb", "Caf\u00E9", "latin1");
      let restored = false;
      const { exit, output } = yield* run(
        project,
        "check",
        afterFirst(project, "read", () => {
          writeFileSync(path, valid, "utf8");
          restored = true;
        })
      );

      expect({ restored, exit, output }).toEqual({
        restored: true,
        exit: Exit.succeed("problems"),
        output: `${unreadable("messages/nb.po")}1 messages; 1 problem(s)\n`,
      });
    })
  );

  // `check` reads each PO again to compile it (above). A save in Windows-1252 after its rules' read is refused at nb's
  // compile, once: the English pass, which compiles from nb's PO, does not read a refused file again. Left in place, a
  // second read would report it twice; removed after nb's compile read it, a second read would crash the run on its
  // ENOENT, the problem lost.
  it.effect.each([
    { after: "left in place", removeAfterCompileRead: false },
    { after: "removed after its first compile read", removeAfterCompileRead: true },
  ])(
    "check reports it once when saved after the rules read it, then $after",
    ({ removeAfterCompileRead }, { project }) =>
      Effect.gen(function* () {
        yield* run(project, "extract", CatalogFiles.layer());
        translated(project, "nb", "Hei", "utf8");
        const nb = project.path("messages/nb.po");
        const saved = Buffer.from(
          readFileSync(nb, "utf8").replace(`msgstr "Hei"`, `msgstr "Caf\u00E9"`),
          "latin1"
        );
        let compileReads = 0;
        const files = wrapped((live) => ({
          ...live,
          read: (path: string) =>
            live.read(path).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (path === nb) {
                    writeFileSync(nb, saved);
                  }
                })
              )
            ),
          readExisting: (path: string) =>
            live.readExisting(path).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (path === nb) {
                    compileReads += 1;

                    if (removeAfterCompileRead) {
                      rmSync(nb);
                    }
                  }
                })
              )
            ),
        }));
        const { exit, output } = yield* run(project, "check", files);

        expect({ compileReads, exit, output }).toEqual({
          compileReads: 1,
          exit: Exit.succeed("problems"),
          output: `${unreadable("messages/nb.po")}1 messages; 1 problem(s)\n`,
        });
      })
  );

  it.effect("extract and check read a U+FFFD encoded as UTF-8 as it is", ({ project }) =>
    Effect.gen(function* () {
      yield* run(project, "extract", CatalogFiles.layer());
      translated(project, "nb", "Caf\uFFFD", "utf8");
      const checked = yield* run(project, "check", CatalogFiles.layer());
      project.write("src/ready.tsx", component("Ready"));
      const extracted = yield* run(project, "extract", CatalogFiles.layer());

      expect({ checked: checked.exit, extracted: extracted.exit }).toEqual({
        checked: Exit.succeed("ok"),
        extracted: Exit.succeed("ok"),
      });
      // Bytes, not text: read leniently, a Windows-1252 `é` would read as U+FFFD too.
      const nb = readFileSync(project.path("messages/nb.po"));
      expect({
        hello: nb.includes(Buffer.from(`msgid "Hello"\nmsgstr "Caf\uFFFD"`, "utf8")),
        ready: nb.includes(Buffer.from(`msgid "Ready"\nmsgstr ""`, "utf8")),
      }).toEqual({ hello: true, ready: true });
    })
  );
});

// A PO removed after the file system says it exists, before it is read: the read is the snapshot `check`, the to-do
// list and `apply` judge (`CatalogFiles.read`). Unit under test: `oneShot("check")` on the project's services on Node, whose
// `exists` removes nb's PO once right after answering for it. Oracle: the contract by hand: a PO gone by its read is
// absent, as the guarded write's own read takes it, so `check` reports it missing (`CatalogMissing`) rather than
// crashing on the read's ENOENT.
describe("check reads a catalog removed after its existence check", () => {
  it.effect("reports it missing", ({ project }) =>
    Effect.gen(function* () {
      yield* run(project, "extract", CatalogFiles.layer());
      const nb = project.path("messages/nb.po");
      let removed = false;
      const platform = Layer.effect(
        FileSystem.FileSystem,
        FileSystem.FileSystem.useSync((live) => ({
          ...live,
          exists: (path: string) =>
            live.exists(path).pipe(
              Effect.tap((exists) =>
                Effect.sync(() => {
                  if (exists && !removed && path === nb) {
                    removed = true;
                    rmSync(nb);
                  }
                })
              )
            ),
        }))
      ).pipe(Layer.provideMerge(NodePlatform));
      const { exit, output } = yield* run(project, "check", CatalogFiles.layer(), platform);

      expect({
        exit,
        removed,
        missing: output.includes("CatalogMissing: messages/nb.po does not exist"),
      }).toEqual({
        exit: Exit.succeed("problems"),
        removed: true,
        missing: true,
      });
    })
  );
});
