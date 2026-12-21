import { describe, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { mkdirSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";

import type { WatchMode } from "../src/watch";
import { catalogSample } from "../src/watch-trees";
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

  // Unit under test: `watchCatalogs`' startup baseline (`catalogBaseline` on `syncStep`'s evidence). Oracle: the contract
  // by hand: a repair made after a sync failed syncs once, though the first sample is taken only after the repair (#227).
  // The failure leaves no read to compare it with: the catalog's own (a directory), or the source scan's before any (a
  // link to itself, gone again with no event).
  it.effect.each(["read", "scan"])(
    "syncs a repair the late first sample settled on after an I/O failure of the %s",
    (failure, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const broken = project.path(failure === "read" ? "shared/nb.po" : "src/loop.tsx");
        if (failure === "read") {
          mkdirSync(broken, { recursive: true });
        } else {
          project.write("shared/nb.po", malformed);
          symlinkSync("loop.tsx", broken);
        }
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: deliveredEvents().layer,
          beforeSample: Deferred.await(gate),
        });
        expect(results[0]).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "SyncFailed" })],
        });
        rmSync(broken, { recursive: true });
        project.write("shared/nb.po", repaired);
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Written"]);
        expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Written"]);
      })
  );

  // Unit under test: `watchCatalogs`' startup baseline (`catalogBaseline` on `syncStep`'s evidence). Oracle: the contract
  // by hand: a repair the failing sync did not see syncs once. The read has failed on the directory, and the repair and
  // the whole first sample land before the sync ends: only what the catalog was as the watch opened tells them apart.
  it.effect("syncs a repair sampled while the sync is failing to read the catalog", ({ project }) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const sampled = yield* Deferred.make<void>();
      const target = project.path("shared/nb.po");
      mkdirSync(target, { recursive: true });
      mkdirSync(project.path("messages"));
      symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
      const { reports, results } = yield* startWatch(project, {
        mode: NATIVE,
        events: deliveredEvents().layer,
        beforeSample: Deferred.await(gate),
        afterSample: Deferred.succeed(sampled, undefined).pipe(Effect.asVoid),
        files: wrapped((live) => ({
          ...live,
          read: (path) =>
            live.read(path).pipe(
              Effect.tapError(() =>
                Effect.gen(function* () {
                  rmSync(target, { recursive: true });
                  project.write("shared/nb.po", repaired);
                  yield* Deferred.succeed(gate, undefined);
                  yield* Deferred.await(sampled);
                })
              )
            ),
        })),
      });
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual(["Failed", "Written"]);
      expect(results[0]).toEqual({
        _tag: "Failed",
        problems: [expect.objectContaining({ code: "SyncFailed" })],
      });
      expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
    })
  );

  // Unit under test: `watchCatalogs`' startup baseline (`catalogBaseline` on `syncStep`'s evidence). Oracle: the contract
  // by hand: a save no sync has read syncs, and with none the failure is reported once. The first sync read the catalog,
  // and refused it or wrote it. The last, for a source edit, failed its scan, so it never read a save made before it.
  // Between them, a source problem can end a sync that reads no catalog either.
  it.effect.each([
    { first: "Failed", initial: malformed, between: "nothing", saved: true },
    { first: "Failed", initial: malformed, between: "nothing", saved: false },
    { first: "Written", initial: "", between: "nothing", saved: true },
    { first: "Written", initial: "", between: "nothing", saved: false },
    { first: "Written", initial: "", between: "a source problem", saved: false },
  ])(
    "checks a $first sync's catalog after a failed scan (between them $between, saved $saved)",
    ({ first, initial, between, saved }, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        project.write("shared/nb.po", initial);
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        const events = deliveredEvents();
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: events.layer,
          beforeSample: Deferred.await(gate),
        });
        const refused = between === "a source problem" ? ["Failed"] : [];
        if (refused.length > 0) {
          project.write("src/page.tsx", component("{name}"));
          events.listener(project.path("src")).change("change", "page.tsx");
          yield* TestClock.adjust("1 second");
          project.write("src/page.tsx", component("Hello"));
        }
        expect(reports).toEqual([first, ...refused]);
        if (saved) {
          project.write("shared/nb.po", repaired);
        }
        symlinkSync("loop.tsx", project.path("src/loop.tsx"));
        events.listener(project.path("src")).change("rename", "loop.tsx");
        yield* TestClock.adjust("1 second");
        expect(results.at(-1)).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "SyncFailed" })],
        });
        rmSync(project.path("src/loop.tsx"));
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual([first, ...refused, "Failed", ...(saved ? ["Written"] : [])]);
        expect(project.read("shared/nb.po").includes('msgid "Hello"')).toBe(saved || first === "Written");
      })
  );

  // Unit under test: `watchCatalogs`' startup baseline (`catalogBaseline` on `syncStep`'s evidence). Oracle: the contract
  // by hand: an unchanged project reports its failure once, whether the first sample came before the failure or after.
  it.effect.each(["early", "late"])(
    "reports an I/O failure once when the %s first sample finds nothing changed",
    (sample, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        mkdirSync(project.path("shared/nb.po"), { recursive: true });
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: deliveredEvents().layer,
          beforeSample: sample === "late" ? Deferred.await(gate) : Effect.void,
        });
        expect(results[0]).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "SyncFailed" })],
        });
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed"]);
      })
  );

  // Unit under test: `watchCatalogs`' startup baseline (`catalogBaseline` with `followCatalogPath`). Oracle: the contract
  // by hand: a catalog removed after the failed sync is missing, so the watch writes it once. The late first sample saw
  // the directory at its path, which is removed before any later sample.
  it.effect(
    "writes the catalog removed just after a late first sample following an I/O failure",
    ({ project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const target = project.path("shared/nb.po");
        mkdirSync(target, { recursive: true });
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        let removed = false;
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: deliveredEvents().layer,
          beforeSample: Deferred.await(gate),
          afterSample: Effect.sync(() => {
            if (!removed) {
              removed = true;
              rmSync(target, { recursive: true });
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
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Written"]);
      })
  );

  // Unit under test: `watchCatalogs`' startup baseline (`catalogBaseline` with `followCatalogPath`). Oracle: the contract
  // by hand: one revision reports one failure. The late first sample saw the directory at the path, and a malformed PO
  // replaces the directory before any later sample: the sync the baseline starts reports it, and the next sample, seeing
  // the same malformed revision, reports nothing again until the PO changes.
  it.effect(
    "reports a malformed catalog once when it replaced the directory just after a late first sample",
    ({ project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const target = project.path("shared/nb.po");
        mkdirSync(target, { recursive: true });
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        let replaced = false;
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: deliveredEvents().layer,
          beforeSample: Deferred.await(gate),
          afterSample: Effect.sync(() => {
            if (!replaced) {
              replaced = true;
              rmSync(target, { recursive: true });
              project.write("shared/nb.po", malformed);
            }
          }),
        });
        expect(results[0]).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "SyncFailed" })],
        });
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        expect(results[1]).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "CatalogUnreadable", file: "messages/nb.po" })],
        });
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Failed"]);
        project.write("shared/nb.po", repaired);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Failed", "Written"]);
        expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
      })
  );

  // Unit under test: `watchCatalogs`' startup baseline (`catalogBaseline` with `followCatalogPath`). Oracle: the contract
  // by hand: one revision reports one failure. The late first sample settles on a malformed PO that replaced the
  // directory, and while the baseline's refresh is held a source edit starts a sync that reports it. The PO is unchanged
  // when the refresh returns, so that sync's read is the baseline and no second report follows; a repair still syncs.
  it.effect(
    "reports a malformed catalog once when a source sync reads it during a late first sample's refresh",
    ({ project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const refreshing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const target = project.path("shared/nb.po");
        mkdirSync(target, { recursive: true });
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        const events = deliveredEvents();
        // The first sample waits for the gate, the second (the baseline's refresh) for the release.
        let samples = 0;
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: events.layer,
          beforeSample: Effect.suspend(() => {
            samples += 1;
            if (samples === 1) {
              return Deferred.await(gate);
            }
            return samples === 2
              ? Deferred.succeed(refreshing, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void;
          }),
        });
        expect(results[0]).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "SyncFailed" })],
        });
        rmSync(target, { recursive: true });
        project.write("shared/nb.po", malformed);
        yield* Deferred.succeed(gate, undefined);
        yield* Deferred.await(refreshing);
        project.write("src/later.tsx", component("Later"));
        events.listener(project.path("src")).change("rename", "later.tsx");
        yield* TestClock.adjust("1 second");
        expect(results[1]).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "CatalogUnreadable", file: "messages/nb.po" })],
        });
        yield* Deferred.succeed(release, undefined);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Failed"]);
        project.write("shared/nb.po", repaired);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Failed", "Written"]);
        expect(project.read("shared/nb.po")).toContain('msgid "Later"');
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

  // Unit under test: `watchCatalogs` polling a linked catalog with `followCatalogPath`. Oracle: the contract by hand:
  // one malformed revision gives one failure. When the sample sees a link replaced by a plain file before the walk
  // does, the walk's `change` for that same unchanged revision is a duplicate.
  it.effect("reports a link's replacement once when a sample sees it before the poll walk", ({ project }) =>
    Effect.gen(function* () {
      const catalog = project.path("messages/nb.po");
      project.write("shared/nb.po", "");
      mkdirSync(project.path("messages"));
      symlinkSync("../shared/nb.po", catalog);
      const gate = yield* Deferred.make<void>();
      let hold = false;
      const { reports } = yield* startWatch(project, {
        mode: { _tag: "poll", intervalMs: 1_000 },
        // The one sample started while `hold` is set waits for the gate: the sampler's next one runs 1 s after it.
        beforeSample: Effect.suspend(() => {
          const held = hold;
          hold = false;
          return held ? Deferred.await(gate) : Effect.void;
        }),
      });
      // The walk at 1 s sees the first sync's write through the link and wakes the sampler with it.
      yield* TestClock.adjust("1100 millis");
      expect(reports).toEqual(["Written"]);
      hold = true;
      // The sample at 2 s waits; the replacement lands after the walk at 2 s, and that sample sees it first.
      yield* TestClock.adjust("1 second");
      project.write("messages/plain", malformed);
      renameSync(project.path("messages/plain"), catalog);
      yield* Deferred.succeed(gate, undefined);
      yield* TestClock.adjust("500 millis");
      expect(reports).toEqual(["Written", "Failed"]);
      // The walk at 3 s sees the same revision.
      yield* TestClock.adjust("2 seconds");
      expect(reports).toEqual(["Written", "Failed"]);
    })
  );

  // Unit under test: `watchCatalogs` following a linked catalog with `followCatalogPath`. Oracle: the contract by hand:
  // one malformed revision gives one failure. When the tree's own `rename` delivers a link's replacement by a plain
  // file, a repeat of that `rename` for the same unchanged revision is a duplicate.
  it.effect("reports a link's replacement once when its rename arrives twice", ({ project }) =>
    Effect.gen(function* () {
      const catalog = project.path("messages/nb.po");
      project.write("shared/nb.po", "");
      mkdirSync(project.path("messages"));
      symlinkSync("../shared/nb.po", catalog);
      const events = deliveredEvents();
      const { reports } = yield* startWatch(project, { mode: NATIVE, events: events.layer });
      expect(reports).toEqual(["Written"]);
      project.write("messages/plain", malformed);
      renameSync(project.path("messages/plain"), catalog);
      events.listener(project.path("messages")).change("rename", "nb.po");
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual(["Written", "Failed"]);
      events.listener(project.path("messages")).change("rename", "nb.po");
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual(["Written", "Failed"]);
    })
  );

  // Unit under test: `watchCatalogs`' per-catalog slot with `followCatalogPath`. Oracle: the contract by hand: once a
  // sample delivered a link's replacement by a plain file, a lone delayed `rename` for that unchanged revision is a
  // duplicate and syncs nothing, but a save whose stamp the file system cannot tell apart (coarse timestamps), delivered
  // with that `rename` in one burst, is still an edit, so the repair syncs.
  it.effect(
    "syncs a same-stamp repair delivered behind a delayed rename for a sampled link replacement",
    ({ project }) =>
      Effect.gen(function* () {
        let frozen: string | undefined;
        const catalog = project.path("messages/nb.po");
        project.write("shared/nb.po", "");
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", catalog);
        const events = deliveredEvents();
        const { reports } = yield* startWatch(project, {
          mode: NATIVE,
          events: events.layer,
          stamp: () => frozen,
        });
        expect(reports).toEqual(["Written"]);
        // No tree event: only the 250 ms sample sees the link replaced by a malformed plain file.
        project.write("messages/plain", malformed);
        renameSync(project.path("messages/plain"), catalog);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Written", "Failed"]);
        // The tree's delayed notification of that replacement duplicates it.
        events.listener(project.path("messages")).change("rename", "nb.po");
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Written", "Failed"]);
        // The repair keeps the replacement's stamp, and its `change` arrives behind another delayed `rename`.
        frozen = catalogSample(statSync(catalog, { bigint: true }), false).stamp;
        project.write("messages/nb.po", repaired);
        events.listener(project.path("messages")).change("rename", "nb.po");
        events.listener(project.path("messages")).change("change", "nb.po");
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Written", "Failed", "Written"]);
        expect(project.read("messages/nb.po")).toContain('msgid "Hello"');
      })
  );
});
