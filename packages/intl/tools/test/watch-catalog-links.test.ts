import { describe, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";

import type { WatchMode } from "../src/watch";
import { component, CONFIG, deliveredEvents, it, POLLING, startWatch, wrapped } from "./watch-project";

describe("extract --watch on linked catalogs", () => {
  const NATIVE: WatchMode = { _tag: "native" };
  // The initial failed read predates the first sample. Only a repair should start a second
  // sync. The next malformed edit must still surface, even when its bytes match the first.
  const malformed = 'msgid "unterminated';
  const stale = 'msgid ""\nmsgstr ""\n"X-Elmera-Serializer: 0\\n"\n';
  const repaired = 'msgid ""\nmsgstr ""\n"X-Elmera-Serializer: 1\\n"\n';
  it.effect.each([
    { code: "CatalogUnreadable", initial: malformed, edit: "repair", mode: NATIVE },
    { code: "CatalogUnreadable", initial: malformed, edit: "unchanged", mode: NATIVE },
    { code: "SerializerMismatch", initial: stale, edit: "repair", mode: NATIVE },
    { code: "SerializerMismatch", initial: stale, edit: "repair", mode: POLLING },
  ])(
    "checks a late first sample after $code ($edit, $mode._tag)",
    ({ code, initial, edit, mode }, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        project.write("shared/nb.po", initial);
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        const { reports, results } = yield* startWatch(project, {
          mode,
          events: deliveredEvents().layer,
          beforeSample: Deferred.await(gate),
        });
        const first = results[0];
        expect(first).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code, file: "messages/nb.po" })],
        });
        expect(project.read("shared/nb.po")).toBe(initial);
        if (edit === "repair") {
          project.write("shared/nb.po", repaired);
        }
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        if (edit === "unchanged") {
          expect(reports).toEqual(["Failed"]);
          project.write("shared/nb.po", "");
          yield* TestClock.adjust("1 second");
        }
        expect(reports).toEqual(["Failed", "Written"]);
        expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
        project.write("shared/nb.po", initial);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Written", "Failed"]);
      })
  );

  // The original PO's metadata is unchanged across the round trip. The sync read or wrote
  // a different file through the same path, so its first sample cannot remain the baseline.
  it.effect.each([
    { mode: NATIVE, first: "Failed" },
    { mode: POLLING, first: "Failed" },
    { mode: NATIVE, first: "Written" },
    { mode: POLLING, first: "Written" },
  ])(
    "recovers when a link returns to the file sampled before $first ($mode._tag)",
    ({ mode, first }, { project }) =>
      Effect.gen(function* () {
        project.write("shared/original/nb.po", repaired);
        project.write("shared/other/nb.po", first === "Failed" ? stale : repaired);
        const link = project.path("shared/current");
        symlinkSync("original", link);
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/current/nb.po", project.path("messages/nb.po"));
        let switched = false;
        const { reports, results } = yield* startWatch(project, {
          mode,
          events: deliveredEvents().layer,
          afterSample: Effect.sync(() => {
            if (!switched) {
              switched = true;
              rmSync(link);
              symlinkSync("other", link);
            }
          }),
        });
        if (first === "Failed") {
          expect(results[0]).toEqual({
            _tag: "Failed",
            problems: [expect.objectContaining({ code: "SerializerMismatch" })],
          });
          expect(project.read("shared/other/nb.po")).toBe(stale);
        } else {
          expect(project.read("shared/other/nb.po")).toContain('msgid "Hello"');
        }
        rmSync(link);
        symlinkSync("original", link);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual([first, "Written"]);
        expect(project.read("shared/original/nb.po")).toContain('msgid "Hello"');
      })
  );

  // A directory at the PO path fails the read before it returns bytes. The first sample is
  // the only evidence of that directory when a translator replaces it just after the stat.
  it.effect("catches a repair just after a late first sample following an I/O failure", ({ project }) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const target = project.path("shared/nb.po");
      mkdirSync(target, { recursive: true });
      mkdirSync(project.path("messages"));
      symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
      let fixed = false;
      const { reports, results } = yield* startWatch(project, {
        mode: NATIVE,
        events: deliveredEvents().layer,
        beforeSample: Deferred.await(gate),
        afterSample: Effect.sync(() => {
          if (!fixed) {
            fixed = true;
            rmSync(target, { recursive: true });
            project.write("shared/nb.po", repaired);
          }
        }),
      });
      expect(results[0]).toEqual({
        _tag: "Failed",
        problems: [expect.objectContaining({ code: "SyncFailed" })],
      });
      yield* Deferred.succeed(gate, undefined);
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual(["Failed", "Written"]);
      expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
    })
  );

  // A source event can start another sync before metadata arrives. A malformed save replaces
  // the previous observation, but a shared-file refusal happens before either catalog is read.
  const twoLocales = JSON.stringify({ ...CONFIG, locales: ["nb", "sv"] });
  it.effect.each(["CatalogUnreadable", "CatalogShared"])(
    "catches a repair after a later sync fails with %s before the first sample",
    (code, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const shared = code === "CatalogShared";
        project.write("elmera-intl.json", twoLocales);
        project.write("shared/nb.po", shared ? malformed : "");
        project.write("messages/sv.po", "");
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        const events = deliveredEvents();
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: events.layer,
          beforeSample: Deferred.await(gate),
        });
        const repair = shared ? repaired : project.read("shared/nb.po");
        if (shared) {
          rmSync(project.path("shared/nb.po"));
          symlinkSync("../messages/sv.po", project.path("shared/nb.po"));
        } else {
          project.write("shared/nb.po", malformed);
        }
        project.write("src/later.tsx", component("Later"));
        events.listener(project.path("src")).change("rename", "later.tsx");
        yield* TestClock.adjust("1 second");
        expect(results[1]).toEqual({ _tag: "Failed", problems: [expect.objectContaining({ code })] });

        if (shared) {
          rmSync(project.path("shared/nb.po"));
        }
        project.write("shared/nb.po", repair);
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual([shared ? "Failed" : "Written", "Failed", "Written"]);
        expect(project.read("shared/nb.po")).toContain('msgid "Later"');
      })
  );

  // Both POs have equal bytes. Only their identity changes, either before the preflight or
  // after both reads, as the guarded write begins. Separating either path must unblock both.
  it.effect.each([
    { conflict: "preflight", link: "nb", target: "sv" },
    { conflict: "preflight", link: "sv", target: "nb" },
    { conflict: "write", link: "nb", target: "sv" },
    { conflict: "write", link: "sv", target: "nb" },
  ])(
    "recovers after a $conflict conflict when $link is separated before the first sample",
    ({ conflict, link, target }, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        project.write("elmera-intl.json", twoLocales);
        mkdirSync(project.path("messages"));
        for (const locale of ["nb", "sv"]) {
          project.write(`shared/${locale}.po`, repaired);
          symlinkSync(`../shared/${locale}.po`, project.path(`messages/${locale}.po`));
        }
        const path = project.path(`shared/${link}.po`);
        const share = () => {
          rmSync(path);
          symlinkSync(`${target}.po`, path);
        };
        if (conflict === "preflight") {
          share();
        }
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: deliveredEvents().layer,
          beforeSample: Deferred.await(gate),
          files: wrapped((live) => ({
            ...live,
            write: (write) =>
              Effect.suspend(() => {
                if (conflict === "write" && !Deferred.isDoneUnsafe(gate)) {
                  share();
                }
                return live.write(write);
              }),
          })),
        });
        expect(results[0]).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "CatalogShared" })],
        });
        rmSync(path);
        project.write(`shared/${link}.po`, repaired);
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Written"]);
        expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
        expect(project.read("shared/sv.po")).toContain('msgid "Hello"');
      })
  );

  // A sample can finish after the catalog operation but before the sync returns. No tree event
  // announces either save, so the watcher must compare against the read or the committed write.
  it.effect.each(["read", "write"])(
    "catches a linked save sampled during the first sync after its %s",
    (step, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const sampled = yield* Deferred.make<void>();
        project.write("shared/nb.po", step === "read" ? stale : "");
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        const save = Effect.gen(function* () {
          if (!Deferred.isDoneUnsafe(gate)) {
            project.write("shared/nb.po", step === "read" ? repaired : malformed);
            yield* Deferred.succeed(gate, undefined);
            yield* Deferred.await(sampled);
          }
        });
        const { reports } = yield* startWatch(project, {
          mode: NATIVE,
          events: deliveredEvents().layer,
          beforeSample: Deferred.await(gate),
          afterSample: Deferred.succeed(sampled, undefined).pipe(Effect.asVoid),
          files: wrapped((live) => ({
            ...live,
            read: (path) => live.read(path).pipe(Effect.tap(step === "read" ? save : Effect.void)),
            write: (write) => live.write(write).pipe(Effect.tap(step === "write" ? save : Effect.void)),
          })),
        });
        yield* TestClock.adjust("1 second");
        if (step === "read") {
          expect(reports).toEqual(["Failed", "Written"]);
          expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
        } else {
          expect(reports).toEqual(["Written", "Failed"]);
          expect(project.read("shared/nb.po")).toBe(malformed);
        }
      })
  );

  // Readiness must not await metadata. Until its first sample, only the successful sync's byte
  // record can distinguish its own output from a translator's edit, even if the link is gone.
  it.effect.each(["save", "save after stat", "delete", "replace link", "unchanged"])(
    "checks a late first catalog sample after a successful sync (%s)",
    (edit, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const catalog = project.path("messages/nb.po");
        project.write("shared/nb.po", "");
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", catalog);
        const events = deliveredEvents();
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: events.layer,
          ...(edit === "save after stat"
            ? { afterSample: Deferred.await(gate) }
            : { beforeSample: Deferred.await(gate) }),
        });
        expect(reports).toEqual(["Written"]);
        expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
        if (edit === "save" || edit === "save after stat") {
          project.write("shared/nb.po", malformed);
        } else if (edit === "delete") {
          rmSync(catalog);
        } else if (edit === "replace link") {
          project.write("messages/plain", malformed);
          renameSync(project.path("messages/plain"), catalog);
        }
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        if (edit === "unchanged") {
          expect(reports).toEqual(["Written"]);
        } else if (edit === "delete") {
          expect(reports).toEqual(["Written", "Written"]);
          expect(project.read("messages/nb.po")).toContain('msgid "Hello"');
        } else {
          expect(reports).toEqual(["Written", "Failed"]);
          const failure = results[1];
          expect(failure?._tag === "Failed" && failure.problems[0]?.code).toBe("CatalogUnreadable");
          expect(project.read("messages/nb.po")).toBe(malformed);
        }
      })
  );

  // One malformed revision seen first at its configured name and then at the target gives one
  // failure even after the 250 ms sample. A second edit to the target still deserves a report.
  it.effect("reports each malformed revision once when a link replaces a catalog", ({ project }) =>
    Effect.gen(function* () {
      const events = deliveredEvents();
      const { reports } = yield* startWatch(project, { mode: NATIVE, events: events.layer });
      project.write("shared/bad.po", 'msgid "unterminated');
      symlinkSync("../shared/bad.po", project.path("messages/new"));
      renameSync(project.path("messages/new"), project.path("messages/nb.po"));
      events.listener(project.root).change("rename", "messages/nb.po");
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual(["Written", "Failed"]);
      project.write("shared/bad.po", 'msgid "another');
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual(["Written", "Failed", "Failed"]);
      // In the opposite order, the sampler sees the replacement before the tree event.
      project.write("messages/plain", 'msgid "still broken');
      renameSync(project.path("messages/plain"), project.path("messages/nb.po"));
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual(["Written", "Failed", "Failed", "Failed"]);
      events.listener(project.root).change("rename", "messages/nb.po");
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual(["Written", "Failed", "Failed", "Failed"]);
    })
  );
});
