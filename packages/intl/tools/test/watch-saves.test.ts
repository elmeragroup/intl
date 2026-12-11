import { describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { existsSync, linkSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { relative } from "node:path";

import { CatalogFiles, NODE_CATALOG_FILES } from "../src/catalog-files";
import { extractCatalogs } from "../src/catalog-sync";
import { projectServices } from "../src/project-services";
import type { SyncResult, WatchMode } from "../src/watch";
import type { Project } from "./project-fixture";
import {
  afterCatalogWrite,
  CONFIG,
  component,
  deliveredEvents,
  it,
  projectConfig,
  startWatch,
  woken,
  wrapped,
} from "./watch-project";

// The saves the watch keeps: a translator's editor saves a catalog while a sync runs, and the sync never writes over it;
// the next sync merges it. Unit under test: `watchCatalogs` with the real `CatalogSync`, on the test clock, its catalogs
// on Node's files, with a hook after a storage operation where a case saves. Oracle: the contract per case, by hand: a
// msgstr saved during a sync survives and the next sync merges it; every catalog a sync wrote is reported and taken
// for the watch's own write; locales whose catalogs are one file are refused (`CatalogShared`), nothing written.
describe("extract --watch keeps a catalog saved during a sync", () => {
  // Native file events, which a test delivers itself through `deliveredEvents`.
  const NATIVE: WatchMode = { _tag: "native" };
  const TWO_LOCALES = `{ "include": ["src/**/*.{ts,tsx}"], "catalogs": "messages/{locale}.po", "locales": ["nb", "sv"] }`;

  // Each result as the CLI's watch prints it (`wrote` and the files, relative to the root), or its tag.
  const recorded = (project: Project) => {
    const lines: Array<string> = [];
    const report = (result: SyncResult) =>
      Effect.sync(() => {
        lines.push(
          result._tag === "Written"
            ? `wrote ${result.files.map((file) => relative(project.root, file)).join(", ")}`
            : result._tag === "Failed"
              ? `failed: ${result.problems.map((problem) => `${problem.code} ${problem.locale ?? ""} ${problem.message}`).join("; ")}`
              : result._tag
        );
      });

    return { lines, report };
  };

  // The project's config: the base one with `fields` over it, serialized so any character in a path stays a string.
  const configure = (project: Project, fields: Partial<typeof CONFIG>) => {
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, ...fields }));
  };

  // A translator's save of "Hello" in `po`, as its editor writes it.
  const translate = (project: Project, po: string, text: string) => {
    project.write(
      po,
      project.read(po).replace(`msgid "Hello"\nmsgstr ""`, `msgid "Hello"\nmsgstr "${text}"`)
    );
  };

  // Node's catalog files, saving sv's "Hello" right after the sync writes nb with "Ready" in it.
  const savingAfterNb = (project: Project) => {
    let saved = false;
    const layer = afterCatalogWrite(
      project.path("messages/nb.po"),
      () => {
        saved = true;
        translate(project, "messages/sv.po", "Hej");
      },
      (text) => text.includes(`msgid "Ready"`)
    );

    return { layer, saved: () => saved };
  };

  // A save that lands right after the sync's writes, before the sync takes its record (a tap on the storage's write):
  // it is no text of the sync's own, so it starts a sync of its own, which merges it rather than writing the PO it read
  // before.
  it.effect("keeps a msgstr saved right after the sync that added its message", ({ project }) =>
    Effect.gen(function* () {
      let saved = false;
      const files = afterCatalogWrite(
        project.path("messages/nb.po"),
        (text) => {
          saved = true;
          project.write(
            "messages/nb.po",
            text.replace(`msgid "Ready"\nmsgstr ""`, `msgid "Ready"\nmsgstr "Klar"`)
          );
        },
        (text) => text.includes(`msgid "Ready"`)
      );
      const { reports } = yield* startWatch(project, { files });
      project.write("src/ready.tsx", component("Ready"));
      yield* TestClock.adjust("1 second");
      expect({ saved, reports: [...reports] }).toEqual({
        saved: true,
        reports: ["Written", "Written", "Unchanged"],
      });
      expect(project.read("messages/nb.po")).toContain(`msgid "Ready"\nmsgstr "Klar"`);

      project.write("src/after.tsx", component("After"));
      yield* TestClock.adjust("1 second");
      expect(project.read("messages/nb.po")).toContain(`msgid "Ready"\nmsgstr "Klar"`);
      expect(project.read("messages/nb.po")).toContain(`msgid "After"`);
    })
  );

  // A save that lands after a sync read the PO and before it writes (a tap on the storage's first read of nb once the
  // new source exists, the sync's snapshot): the sync yields, and the next one merges the save.
  it.effect("keeps a msgstr saved while a sync runs", ({ project }) =>
    Effect.gen(function* () {
      const po = project.path("messages/nb.po");
      let saved = false;
      const files = wrapped((live) => ({
        ...live,
        read: (path) =>
          live.read(path).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (!saved && path === po && existsSync(project.path("src/ready.tsx"))) {
                  saved = true;
                  translate(project, "messages/nb.po", "Hei");
                }
              })
            )
          ),
      }));
      yield* startWatch(project, { files });
      project.write("src/ready.tsx", component("Ready"));
      yield* TestClock.adjust("1 second");
      expect(project.read("messages/nb.po")).toContain(`msgid "Hello"\nmsgstr "Hei"`);
      expect(project.read("messages/nb.po")).toContain(`msgid "Ready"`);
    })
  );

  // The save lands on sv after the sync wrote nb and before it writes sv. Through the real `CatalogSync`: the sync's
  // write of sv finds it changed and stops, nb's write reported, and the next sync merges the save.
  it.effect("keeps a msgstr saved in one catalog while the sync writes another", ({ project }) =>
    Effect.gen(function* () {
      project.write("elmera-intl.json", TWO_LOCALES);
      const saving = savingAfterNb(project);
      const { reports } = yield* startWatch(project, { files: saving.layer });
      project.write("src/ready.tsx", component("Ready"));
      yield* TestClock.adjust("1 second");

      expect(project.read("messages/sv.po")).toMatch(/msgid "Hello"\nmsgstr "Hej"[\s\S]*msgid "Ready"/u);
      expect({ saved: saving.saved(), reports }).toEqual({
        saved: true,
        reports: ["Written", "Written", "Written"],
      });
    })
  );

  // A translator seeds sv from nb, copying nb's catalog onto sv's after the sync wrote nb and before it writes sv. sv
  // then holds a text the sync wrote, but to another file: the sync's write of sv finds it changed and stops, having
  // written nb alone, and the next sync merges the copy, writing sv alone.
  it.effect("keeps a catalog copied onto another while the sync writes the one it copies", ({ project }) =>
    Effect.gen(function* () {
      project.write("elmera-intl.json", TWO_LOCALES);
      const reports = recorded(project);
      let copied = false;
      const files = afterCatalogWrite(
        project.path("messages/nb.po"),
        () => {
          copied = true;
          project.write("messages/sv.po", project.read("messages/nb.po"));
        },
        (text) => text.includes(`msgid "Ready"`)
      );
      yield* startWatch(project, { files, report: reports.report });
      translate(project, "messages/nb.po", "Hei");
      yield* TestClock.adjust("1 second");
      project.write("src/ready.tsx", component("Ready"));
      yield* TestClock.adjust("1 second");

      expect({ copied, lines: reports.lines }).toEqual({
        copied: true,
        lines: [
          "wrote messages/nb.po, messages/sv.po",
          "Unchanged",
          "wrote messages/nb.po",
          "wrote messages/sv.po",
        ],
      });
      expect(project.read("messages/sv.po")).toMatch(/msgid "Hello"\nmsgstr "Hei"[\s\S]*msgid "Ready"/u);
    })
  );

  // The runtime yields to another fiber at any step of a sync. A fiber that saves sv just after the sync's storage
  // operation on it (once nb is written) runs at that yield: the check of sv and its write are one operation, so the
  // save lands after the write, never between them, and the next sync merges it.
  it.effect(
    "keeps a msgstr another fiber saves while the sync yields between catalog operations",
    ({ project }) =>
      Effect.gen(function* () {
        project.write("elmera-intl.json", TWO_LOCALES);
        const nb = project.path("messages/nb.po");
        const sv = project.path("messages/sv.po");
        let nbWritten = false;
        let saved = false;
        // After an operation on sv, once nb holds "Ready": another fiber saves sv, and the sync yields to it.
        const yieldingToSave = Effect.suspend(() => {
          if (saved || !nbWritten) {
            return Effect.void;
          }

          saved = true;

          return Effect.forkChild(Effect.sync(() => translate(project, "messages/sv.po", "Hej"))).pipe(
            Effect.andThen(Effect.yieldNow)
          );
        });
        const files = wrapped((live) => ({
          ...live,
          read: (path) =>
            live.read(path).pipe(Effect.tap(() => (path === sv ? yieldingToSave : Effect.void))),
          write: (write) =>
            live.write(write).pipe(
              Effect.tap((outcome) =>
                Effect.suspend(() => {
                  nbWritten ||=
                    outcome._tag === "Written" && write.path === nb && write.text.includes(`msgid "Ready"`);

                  return write.path === sv ? yieldingToSave : Effect.void;
                })
              )
            ),
        }));
        yield* startWatch(project, { files });
        project.write("src/ready.tsx", component("Ready"));
        yield* TestClock.adjust("1 second");

        expect(saved).toBe(true);
        expect(project.read("messages/sv.po")).toMatch(/msgid "Hello"\nmsgstr "Hej"[\s\S]*msgid "Ready"/u);
      })
  );

  // Within the guarded write too: a fiber that saves sv, started from the storage's own read of sv inside sv's guarded
  // write, runs at the sync's next yield, which comes only after the write.
  it.effect(
    "keeps a msgstr another fiber saves while the sync yields inside a guarded write",
    ({ project }) =>
      Effect.gen(function* () {
        project.write("elmera-intl.json", TWO_LOCALES);
        const nb = project.path("messages/nb.po");
        const sv = project.path("messages/sv.po");
        const context = yield* Effect.context();
        let nbWritten = false;
        let saved = false;
        const files = CatalogFiles.layer({
          ...NODE_CATALOG_FILES,
          read: (path) => {
            const bytes = NODE_CATALOG_FILES.read(path);

            if (path === sv && nbWritten && !saved) {
              saved = true;
              // Starts now and yields at once: it saves at the first yield of the fiber that read.
              Effect.runForkWith(context)(
                Effect.yieldNow.pipe(
                  Effect.andThen(Effect.sync(() => translate(project, "messages/sv.po", "Hej")))
                )
              );
            }

            return bytes;
          },
          write: (path, bytes, holds) => {
            const outcome = NODE_CATALOG_FILES.write(path, bytes, holds);
            nbWritten ||= path === nb && new TextDecoder().decode(bytes).includes(`msgid "Ready"`);

            return outcome;
          },
        });
        yield* startWatch(project, { files });
        project.write("src/ready.tsx", component("Ready"));
        yield* TestClock.adjust("1 second");

        expect(saved).toBe(true);
        expect(project.read("messages/sv.po")).toMatch(/msgid "Hello"\nmsgstr "Hej"[\s\S]*msgid "Ready"/u);
      })
  );

  // A superseded sync records what it wrote as its own, and vouches for nothing else: the others' snapshots may be
  // stale, and through a link a catalog it never wrote may hold its write. nb is written, then sv's save supersedes the
  // sync before it writes sv or da; halfway through the retry's debounce, a change event arrives for one catalog. Oracle:
  // the contract by hand: the retry runs 100 ms after the last change. An event for nb, the sync's own write, is no
  // change, so the retry runs at its deadline, 100 ms after the superseded sync; an event for da, which it did not write,
  // is one, so at that deadline only the superseded sync is reported, and the retry follows 50 ms later. The retry then
  // completes, and nb.po, which it left as its snapshot, is its own: a second event for nb.po starts no sync.
  it.effect.each([
    {
      changed: "nb.po, which the sync wrote",
      setup: (project: Project) => {
        mkdirSync(project.path("messages"));
      },
      event: "nb.po",
      atRetryDue: ["wrote messages/nb.po", "wrote messages/sv.po, messages/da.po"],
    },
    {
      changed: "da.po, a catalog of its own still holding its snapshot",
      setup: (project: Project) => {
        mkdirSync(project.path("messages"));
      },
      event: "da.po",
      atRetryDue: ["wrote messages/nb.po"],
    },
  ])(
    "times the retry after a superseded sync from a change to $changed",
    ({ setup, event, atRetryDue }, { project }) =>
      Effect.gen(function* () {
        project.write(
          "elmera-intl.json",
          `{ "include": ["src/**/*.{ts,tsx}"], "catalogs": "messages/{locale}.po", "locales": ["nb", "sv", "da"] }`
        );
        setup(project);
        const events = deliveredEvents();
        const reports = recorded(project);
        yield* startWatch(project, {
          files: savingAfterNb(project).layer,
          mode: NATIVE,
          events: events.layer,
          report: reports.report,
        });
        const started = reports.lines.length;
        project.write("src/ready.tsx", component("Ready"));
        events.listener(project.path("src")).change("rename", "ready.tsx");
        yield* TestClock.adjust("100 millis");
        const superseded = reports.lines.slice(started);
        // Deliver at exactly 50 ms from a clock wake, so the clock drains catalog classification
        // before it advances to the retry deadline. woken advances the final millisecond.
        yield* TestClock.adjust("49 millis");
        yield* woken(Effect.sync(() => events.listener(project.path("messages")).change("change", event)));
        yield* TestClock.adjust("50 millis");
        const atDeadline = reports.lines.slice(started);
        yield* TestClock.adjust("50 millis");
        const after = reports.lines.slice(started);
        events.listener(project.path("messages")).change("change", "nb.po");
        yield* TestClock.adjust("1 second");

        expect({ superseded, atDeadline, after, settled: reports.lines.slice(started) }).toEqual({
          superseded: ["wrote messages/nb.po"],
          atDeadline: atRetryDue,
          after: ["wrote messages/nb.po", "wrote messages/sv.po, messages/da.po"],
          settled: ["wrote messages/nb.po", "wrote messages/sv.po, messages/da.po"],
        });
      })
  );

  // Locales whose catalogs are links to one file (#120): each locale's write would replace the other's, so the watch's
  // sync refuses the config before it writes anything, naming each later locale and the first whose file it is. Oracle:
  // the contract by hand: one failed sync with a `CatalogShared` for sv and for da, each naming nb's catalog; the one
  // file still holds what the test put there (nothing, or no file for dangling links); five debounces later, still that
  // one sync.
  it.effect.each([
    {
      link: "symbolic links",
      nb: "",
      setup: (project: Project) => {
        project.write("messages/nb.po", "");
        symlinkSync("nb.po", project.path("messages/sv.po"));
        symlinkSync("nb.po", project.path("messages/da.po"));
      },
    },
    {
      link: "hard links",
      nb: "",
      setup: (project: Project) => {
        project.write("messages/nb.po", "");
        linkSync(project.path("messages/nb.po"), project.path("messages/sv.po"));
        linkSync(project.path("messages/nb.po"), project.path("messages/da.po"));
      },
    },
    {
      link: "dangling symbolic links",
      nb: "absent",
      setup: (project: Project) => {
        mkdirSync(project.path("messages"));
        symlinkSync("nb.po", project.path("messages/sv.po"));
        symlinkSync("nb.po", project.path("messages/da.po"));
      },
    },
  ])("refuses locales whose catalogs are $link to one file, writing nothing", ({ setup, nb }, { project }) =>
    Effect.gen(function* () {
      project.write(
        "elmera-intl.json",
        `{ "include": ["src/**/*.{ts,tsx}"], "catalogs": "messages/{locale}.po", "locales": ["nb", "sv", "da"] }`
      );
      setup(project);
      const reports = recorded(project);
      yield* startWatch(project, { report: reports.report });
      for (let debounce = 0; debounce < 5; debounce += 1) {
        yield* TestClock.adjust("1 second");
      }

      expect(reports.lines).toEqual([
        "failed: CatalogShared sv sv's catalog is the same file as nb's (messages/nb.po), so each locale's write would replace the other's; " +
          "CatalogShared da da's catalog is the same file as nb's (messages/nb.po), so each locale's write would replace the other's",
      ]);
      expect(existsSync(project.path("messages/nb.po")) ? project.read("messages/nb.po") : "absent").toBe(nb);
    })
  );

  // A write to a catalog absent at the read can make another catalog's link reach a third's file: here da's write
  // creates `messages/da`, so `sv/catalog.po -> ../da/../nb/catalog.po`, which named no file at the read, now names
  // nb's catalog. Each write checks the file it lands on against the other catalogs', so da is written and sv's write
  // is refused, naming nb. A failed sync leaves no record, so da's write is a change: the next sync's check before any
  // write finds nb's catalog is sv's file, and refuses it the other way round. Oracle: the contract by hand: those two
  // failed syncs and no more; da's catalog names da; nb's holds the text the test wrote.
  it.effect(
    "refuses a write a link an earlier write made reachable lands on another catalog through",
    ({ project }) =>
      Effect.gen(function* () {
        const nb = 'msgid ""\nmsgstr ""\n"Language: nb\\n"\n';
        project.write("src/page.tsx", `export const page = "no message";\n`);
        project.write("messages/nb/catalog.po", nb);
        mkdirSync(project.path("messages/sv"));
        symlinkSync("../da/../nb/catalog.po", project.path("messages/sv/catalog.po"));
        configure(project, { catalogs: "messages/{locale}/catalog.po", locales: ["da", "sv", "nb"] });
        const reports = recorded(project);
        yield* startWatch(project, { report: reports.report });
        for (let debounce = 0; debounce < 5; debounce += 1) {
          yield* TestClock.adjust("1 second");
        }

        expect({
          lines: reports.lines,
          da: project.read("messages/da/catalog.po").includes(String.raw`"Language: da\n"`),
          nb: project.read("messages/nb/catalog.po"),
        }).toEqual({
          lines: [
            "failed: CatalogShared sv sv's catalog is the same file as nb's (messages/nb/catalog.po), so each locale's write would replace the other's",
            "failed: CatalogShared nb nb's catalog is the same file as sv's (messages/sv/catalog.po), so each locale's write would replace the other's",
          ],
          da: true,
          nb,
        });
      })
  );

  // A link through which a directory da's own write makes lets da's path and sv's reach one missing file:
  // `sv/catalog.po -> ../da/../da/catalog.po` names no file while `messages/da` is absent, and da's own catalog once
  // it exists. da's write checks before it makes the directory (no match), makes it, checks again and finds sv's
  // catalog, so it writes no catalog. A directory is no source and no catalog, so it starts no sync: the refusal stands
  // until the next change. Oracle: the contract by hand: that one failed sync and no more; `messages/da/` exists,
  // empty.
  it.effect("refuses a write whose own directory makes another catalog's link reach it", ({ project }) =>
    Effect.gen(function* () {
      project.write("src/page.tsx", `export const page = "no message";\n`);
      mkdirSync(project.path("messages/sv"), { recursive: true });
      symlinkSync("../da/../da/catalog.po", project.path("messages/sv/catalog.po"));
      configure(project, { catalogs: "messages/{locale}/catalog.po", locales: ["da", "sv"] });
      const reports = recorded(project);
      yield* startWatch(project, { report: reports.report });
      for (let debounce = 0; debounce < 5; debounce += 1) {
        yield* TestClock.adjust("1 second");
      }

      expect({ lines: reports.lines, da: readdirSync(project.path("messages/da")) }).toEqual({
        lines: [
          "failed: CatalogShared da da's catalog is the same file as sv's (messages/sv/catalog.po), so each locale's write would replace the other's",
        ],
        da: [],
      });
    })
  );

  // A translator copies a catalog the watch wrote onto another: nb.po, saved with "Ready" before its source, is left
  // as it is when the source arrives, and only sv.po is written; then nb's first text is copied over sv.po. The copy is
  // not the bytes the watch's last sync left on sv's path, so it syncs. Oracle: the contract by hand: sv.po ends with
  // "Ready" again, written by the sync after the copy.
  it.effect("syncs a catalog another catalog's earlier text is copied onto", ({ project }) =>
    Effect.gen(function* () {
      project.write("elmera-intl.json", TWO_LOCALES);
      const reports = recorded(project);
      yield* startWatch(project, { report: reports.report });
      const first = project.read("messages/nb.po");
      project.write("messages/nb.po", `${first}\n#: src/ready.tsx\nmsgid "Ready"\nmsgstr ""\n`);
      project.write("src/ready.tsx", component("Ready"));
      yield* TestClock.adjust("1 second");
      const beforeCopy = [...reports.lines];
      project.write("messages/sv.po", first);
      for (let debounce = 0; debounce < 3; debounce += 1) {
        yield* TestClock.adjust("1 second");
      }

      expect({ beforeCopy, afterCopy: reports.lines.slice(beforeCopy.length) }).toEqual({
        beforeCopy: ["wrote messages/nb.po, messages/sv.po", "wrote messages/sv.po"],
        afterCopy: ["wrote messages/sv.po"],
      });
      expect(project.read("messages/sv.po")).toMatch(/"Language: sv\\n"[\s\S]*msgid "Ready"/u);
    })
  );

  // A translator copies one catalog onto another in the moment after the sync wrote both and before it took its record
  // (a tap on the storage's write of sv, the sync's last catalog): sv.po then holds the bytes this sync just wrote to
  // nb.po. The two catalogs read alike when the watch's first sync, at its start, read them: both absent, as in a new
  // project, or both holding the same bytes. Keyed by what a catalog read as, the copy was taken for the sync's own
  // write and never synced (#145). Native events the test delivers: only sv.po's, so nothing but the copy can start
  // another sync. Oracle: the contract by hand: the record vouches for a path only while it holds the bytes this sync
  // wrote to that path, so the copy is a change and starts another sync, which writes sv.po alone, with its own header;
  // then each catalog holds the bytes a sync wrote to it, so an event for either is the watch's own and starts none.
  it.effect.each([
    { read: "both absent", both: undefined },
    { read: "both holding the same bytes", both: 'msgid ""\nmsgstr ""\n' },
  ])(
    "syncs a catalog copied onto another between the sync's writes and its record, $read",
    ({ both }, { project }) =>
      Effect.gen(function* () {
        project.write("elmera-intl.json", TWO_LOCALES);
        // The catalogs' directory, made before the watch starts, so it listens to it (catalogs absent or not).
        mkdirSync(project.path("messages"));
        if (both !== undefined) {
          project.write("messages/nb.po", both);
          project.write("messages/sv.po", both);
        }
        const reports = recorded(project);
        let copied = false;
        const files = afterCatalogWrite(project.path("messages/sv.po"), () => {
          copied = true;
          project.write("messages/sv.po", project.read("messages/nb.po"));
        });
        const events = deliveredEvents();
        yield* startWatch(project, { files, mode: NATIVE, events: events.layer, report: reports.report });
        const first = { copied, lines: [...reports.lines] };
        events.listener(project.path("messages")).change("change", "sv.po");
        yield* TestClock.adjust("1 second");
        const after = reports.lines.slice(first.lines.length);
        // Both catalogs now hold the bytes a sync wrote to them: their events start no sync.
        events.listener(project.path("messages")).change("change", "nb.po");
        events.listener(project.path("messages")).change("change", "sv.po");
        yield* TestClock.adjust("1 second");

        expect({ first, after, own: reports.lines.slice(first.lines.length + after.length) }).toEqual({
          first: { copied: true, lines: ["wrote messages/nb.po, messages/sv.po"] },
          after: ["wrote messages/sv.po"],
          own: [],
        });
        expect(project.read("messages/sv.po")).toContain(String.raw`"Language: sv\n"`);
      })
  );

  // A sync that leaves one catalog as it read it vouches for the bytes it read there. nb.po already holds exactly what
  // the sync plans for it (an `extract` with nb alone configured wrote it), and sv.po is absent, so the watch's first
  // sync writes sv.po alone; right after that write, before the sync takes its record, a translator copies the new sv.po
  // over nb.po. Native events the test delivers: only nb.po's. Oracle: the contract by hand: the record holds the bytes
  // nb.po was read as, not what it holds when the record is taken, so the copy is a change and starts another sync,
  // which writes nb.po alone, with its own header again.
  it.effect(
    "syncs a catalog the sync left as it was, copied over before the sync took its record",
    ({ project }) =>
      Effect.gen(function* () {
        yield* extractCatalogs(projectConfig(project)).pipe(Effect.provide(projectServices()));
        const seeded = project.read("messages/nb.po");
        project.write("elmera-intl.json", TWO_LOCALES);
        const reports = recorded(project);
        const files = afterCatalogWrite(project.path("messages/sv.po"), () => {
          project.write("messages/nb.po", project.read("messages/sv.po"));
        });
        const events = deliveredEvents();
        yield* startWatch(project, { files, mode: NATIVE, events: events.layer, report: reports.report });
        const first = { copied: project.read("messages/nb.po") !== seeded, lines: [...reports.lines] };
        events.listener(project.path("messages")).change("change", "nb.po");
        yield* TestClock.adjust("1 second");

        expect({ first, after: reports.lines.slice(first.lines.length) }).toEqual({
          first: { copied: true, lines: ["wrote messages/sv.po"] },
          after: ["wrote messages/nb.po"],
        });
        expect(project.read("messages/nb.po")).toBe(seeded);
      })
  );

  // A link through a linked directory: `sv.po -> jump/../nb.po` with `jump -> ../other/sub` names `other/nb.po`, not
  // `messages/nb.po`. Each path is its own snapshot, so both writes are made and reported, as the layer 4 watch's were
  // (62bfdb1), and the file the link names exists once the watch is ready.
  it.effect("writes a catalog whose link resolves through a linked directory", ({ project }) =>
    Effect.gen(function* () {
      project.write("elmera-intl.json", TWO_LOCALES);
      mkdirSync(project.path("messages"));
      mkdirSync(project.path("other/sub"), { recursive: true });
      symlinkSync("../other/sub", project.path("messages/jump"));
      symlinkSync("jump/../nb.po", project.path("messages/sv.po"));
      const reports = recorded(project);
      yield* startWatch(project, { report: reports.report });

      expect(reports.lines).toEqual(["wrote messages/nb.po, messages/sv.po"]);
      expect(project.read("other/nb.po")).toContain(String.raw`"Language: sv\n"`);
    })
  );

  // An absolute catalog path through a linked directory: `messages/jump/../nb.po` with `jump -> ../other/sub` names
  // `other/nb.po`, while the string's lexical `messages/nb.po` is another file. The sync reads, checks and writes the
  // path as configured, so a new message reaches the file the path names, as at e5f111b.
  it.effect("adds a message to a catalog an absolute path names through a linked directory", ({ project }) =>
    Effect.gen(function* () {
      configure(project, { catalogs: `${project.root}/messages/jump/../{locale}.po` });
      mkdirSync(project.path("messages"));
      mkdirSync(project.path("other/sub"), { recursive: true });
      symlinkSync("../other/sub", project.path("messages/jump"));
      const { reports } = yield* startWatch(project);
      project.write("src/ready.tsx", component("Ready"));
      yield* TestClock.adjust("1 second");

      expect({ reports, nb: existsSync(project.path("messages/nb.po")) }).toEqual({
        reports: ["Written", "Written"],
        nb: false,
      });
      expect(project.read("other/nb.po")).toContain(`msgid "Ready"`);
    })
  );
});
