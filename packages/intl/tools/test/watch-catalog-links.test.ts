import { describe, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";

import type { WatchMode } from "../src/watch";
import { deliveredEvents, it, startWatch } from "./watch-project";

describe("extract --watch on linked catalogs", () => {
  const NATIVE: WatchMode = { _tag: "native" };
  // The initial failed read predates the first sample. Only a repair should start a second
  // sync. The next malformed edit must still surface, even when its bytes match the first.
  it.effect.each(["repair", "unchanged"])(
    "checks a late first sample after CatalogUnreadable (%s)",
    (edit, { project }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const malformed = 'msgid "unterminated';
        project.write("shared/nb.po", malformed);
        mkdirSync(project.path("messages"));
        symlinkSync("../shared/nb.po", project.path("messages/nb.po"));
        const { reports, results } = yield* startWatch(project, {
          mode: NATIVE,
          events: deliveredEvents().layer,
          beforeSample: Deferred.await(gate),
        });
        const first = results[0];
        expect(first).toEqual({
          _tag: "Failed",
          problems: [expect.objectContaining({ code: "CatalogUnreadable", file: "messages/nb.po" })],
        });
        expect(project.read("shared/nb.po")).toBe(malformed);
        if (edit === "repair") {
          project.write("shared/nb.po", "");
        }
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust("1 second");
        if (edit === "repair") {
          expect(reports).toEqual(["Failed", "Written"]);
          expect(project.read("shared/nb.po")).toContain('msgid "Hello"');
        } else {
          expect(reports).toEqual(["Failed"]);
          project.write("shared/nb.po", "");
          yield* TestClock.adjust("1 second");
          expect(reports).toEqual(["Failed", "Written"]);
        }
        project.write("shared/nb.po", malformed);
        yield* TestClock.adjust("1 second");
        expect(reports).toEqual(["Failed", "Written", "Failed"]);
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
        const malformed = 'msgid "unterminated';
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
