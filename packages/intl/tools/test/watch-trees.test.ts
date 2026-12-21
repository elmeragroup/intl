import { describe, expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import type { Change } from "../src/watch-trees";
import { followCatalogPath, SampleCatalog, startPolling } from "../src/watch-trees";
import type { Project } from "./project-fixture";
import { it, woken } from "./watch-project";

// The poll's cadence on the test clock, where a walk takes as long as the test says (#82). Unit under test:
// `startPolling`. Oracle: its contract, by hand: no walk after the first until one interval after the first sync has
// run, however long it ran; a round starting no sooner than one interval after the previous one ended, the trees
// walked one after another within it; a change delivered by a round that starts at most one interval after the
// round in progress at the change ends.
describe("startPolling on the test clock", () => {
  const INTERVAL_MS = 50;

  // Trees to poll, each (`tree` unless the test names others) holding one directory, read by a clock whose monotonic
  // time each walk moves by the time the test gives it, and whose sleeps end by that time: a real walk takes no
  // test-clock time, and the test clock cannot be stepped from inside a walk, which is synchronous. Every walk asks
  // `prune` about its tree's `sub` once, as it lists the tree's root: that is where a walk's start is recorded, its time added and `during` called (a file written
  // to the root then is not seen by that walk, which has listed the root already). Walks are counted across the trees,
  // from 1. `starts` holds each walk's start, `walked` its tree, and `deliveries` each walk's changes with the time
  // they were handed over, in milliseconds on that clock.
  const polledTree = Effect.fnUntraced(function* (
    project: Project,
    walkMs: (walk: number) => number,
    during: (walk: number) => void = () => undefined,
    names: ReadonlyArray<string> = ["tree"]
  ) {
    const testClock = yield* Clock.Clock;
    let taken = 0n;
    const monotonic = () => testClock.monotonicTimeNanosUnsafe() + taken;
    const ms = () => Number(monotonic() / 1_000_000n);
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: () => testClock.currentTimeMillisUnsafe(),
      currentTimeMillis: testClock.currentTimeMillis,
      currentTimeNanosUnsafe: () => testClock.currentTimeNanosUnsafe(),
      currentTimeNanos: testClock.currentTimeNanos,
      monotonicTimeNanosUnsafe: monotonic,
      monotonicTimeNanos: Effect.sync(monotonic),
      // Due by this clock, as the event loop's timers are by real time: a sleep that falls due during a walk ends as
      // soon as the walk does. The test clock moves it a millisecond at a time.
      sleep: Effect.fnUntraced(function* (duration: Duration.Duration) {
        const due = monotonic() + Duration.toNanosUnsafe(duration);

        while (monotonic() < due) {
          yield* testClock.sleep(Duration.millis(1));
        }
      }),
    };
    const starts: Array<number> = [];
    const walked: Array<string> = [];
    const deliveries: Array<{ readonly at: number; readonly changes: ReadonlyArray<Change> }> = [];
    const waiting: Array<{ readonly walks: number; readonly reached: Deferred.Deferred<void> }> = [];
    const subs = new Map(
      names.map((name) => {
        project.write(`${name}/sub/a.txt`, "a");

        return [project.path(`${name}/sub`), name] as const;
      })
    );
    const prune = (directory: string): boolean => {
      const tree = subs.get(directory);

      if (tree !== undefined) {
        starts.push(ms());
        walked.push(tree);
        during(starts.length);
        taken += BigInt(walkMs(starts.length)) * 1_000_000n;

        for (const { walks, reached } of waiting) {
          if (walks <= starts.length) {
            Deferred.doneUnsafe(reached, Effect.void);
          }
        }
      }

      return false;
    };
    const poll = (firstSynced: Effect.Effect<void>) =>
      startPolling(
        names.map((name) => project.path(name)),
        INTERVAL_MS,
        prune,
        (item) => {
          if (item.changes.length > 0) {
            deliveries.push({ at: ms(), changes: item.changes });
          }
        },
        (walking) => walking,
        firstSynced
      ).pipe(Effect.provideService(Clock.Clock, clock));

    // Until the `walks`th walk has started: a round's walk after its first follows a turn of the real event loop, which
    // the test clock does not wait for.
    const untilWalks = (walks: number) =>
      Effect.suspend(() => {
        if (starts.length >= walks) {
          return Effect.void;
        }

        const reached = Deferred.makeUnsafe<void>();
        waiting.push({ walks, reached });

        return Deferred.await(reached);
      });

    return { poll, starts, walked, deliveries, untilWalks };
  });

  it.effect(
    "walks no tree after its first walk until one interval after the first sync has run",
    ({ project }) =>
      Effect.gen(function* () {
        const synced = yield* Deferred.make<void>();
        // Every later walk takes 120 ms, longer than the interval (the first three of them, so a cadence that ran them
        // back to back still ends).
        const tree = yield* polledTree(project, (walk) => (walk >= 2 && walk <= 4 ? 120 : 0));
        yield* tree.poll(Deferred.await(synced));
        // The first sync holds across four intervals.
        yield* TestClock.adjust("200 millis");
        expect(tree.starts).toEqual([0]);

        // It completes at 201 ms, long past the 50 ms an interval after the first walk: the next walk starts an interval
        // after the sync, at 251 ms, not at once.
        yield* woken(Deferred.succeed(synced, undefined));
        yield* TestClock.adjust("49 millis");
        expect(tree.starts).toEqual([0]);

        yield* TestClock.adjust("1 millis");
        expect(tree.starts).toEqual([0, 251]);
      })
  );

  it.effect(
    "starts a round one interval after the previous round ends, however many trees it walks",
    ({ project }) =>
      Effect.gen(function* () {
        // Two trees, each walk of the second round taking 30 ms: together 60 ms, longer than the interval. A callback
        // the host queues during `a`'s walk in it runs before `b`'s walk starts: the poll gives the event loop a turn.
        let queuedRan = false;
        let ranBeforeB: boolean | undefined;
        const tree = yield* polledTree(
          project,
          (walk) => (walk === 3 || walk === 4 ? 30 : 0),
          (walk) => {
            if (walk === 3) {
              setImmediate(() => {
                queuedRan = true;
              });
            } else if (walk === 4) {
              ranBeforeB = queuedRan;
            }
          },
          ["a", "b"]
        );
        yield* tree.poll(Effect.void);
        // The second round walks `a` from 50 ms to 80 ms, then `b` from 80 ms to 110 ms.
        yield* TestClock.adjust("50 millis");
        yield* tree.untilWalks(4);
        expect({ starts: tree.starts, walked: tree.walked, ranBeforeB }).toEqual({
          starts: [0, 0, 50, 80],
          walked: ["a", "b", "a", "b"],
          ranBeforeB: true,
        });

        // The third starts at 160 ms, one interval after the second ended, whatever either tree's own last walk.
        yield* TestClock.adjust("49 millis");
        expect(tree.starts).toEqual([0, 0, 50, 80]);

        yield* TestClock.adjust("1 millis");
        yield* tree.untilWalks(6);
        expect({ starts: tree.starts, walked: tree.walked }).toEqual({
          starts: [0, 0, 50, 80, 160, 160],
          walked: ["a", "b", "a", "b", "a", "b"],
        });
      })
  );

  it.effect(
    "delivers a change made as a round starts within one interval plus two rounds of it",
    ({ project }) =>
      Effect.gen(function* () {
        const WALK_MS = 80;
        // The second and third walks take 80 ms; a file is added to the tree's root as the second starts, at 50 ms.
        const tree = yield* polledTree(
          project,
          (walk) => (walk === 2 || walk === 3 ? WALK_MS : 0),
          (walk) => {
            if (walk === 2) {
              project.write("tree/new.txt", "new");
            }
          }
        );
        yield* tree.poll(Effect.void);
        yield* TestClock.adjust("100 millis");
        // The second walk, in progress at the change, ends at 130 ms without it; the third starts one interval later and
        // delivers it as it ends, at 260 ms: the bound, one interval plus two rounds (of one tree, 50 + 2 × WALK_MS)
        // after 50 ms.
        expect({ starts: tree.starts, deliveries: tree.deliveries }).toEqual({
          starts: [0, 50, 180],
          deliveries: [{ at: 260, changes: [{ event: "rename", path: project.path("tree/new.txt") }] }],
        });
      })
  );
});

// Unit under test: `followCatalogPath` (watch-trees.ts). Oracle: the contract by hand: replacing a symlinked catalog
// with a plain file of the same stat stamp must be recognized as a transition (alias changed), and once the
// transition's own OS event has been delivered, a subsequent native `change` with the same stamp is never swallowed.
describe("followCatalogPath transitions", () => {
  it.effect(
    "admits a link-to-plain transition event and a subsequent plain-file event with the same stamp",
    () =>
      Effect.gen(function* () {
        const path = "/virtual/messages/nb.po";
        let current = { alias: true, stamp: "same-stamp" };
        const events = yield* Queue.unbounded<Change>();
        const admitted: Array<Change> = [];
        const established = yield* Deferred.make<void>();
        const firstAdmitted = yield* Deferred.make<void>();
        const secondAdmitted = yield* Deferred.make<void>();

        const fiber = yield* followCatalogPath(
          path,
          1_000,
          "native",
          events,
          (change) => {
            admitted.push(change);
            if (admitted.length === 1) {
              Deferred.doneUnsafe(firstAdmitted, Effect.void);
            } else if (admitted.length === 2) {
              Deferred.doneUnsafe(secondAdmitted, Effect.void);
            }
          },
          () => Deferred.succeed(established, undefined).pipe(Effect.as("sampled"))
        ).pipe(
          Effect.provideService(SampleCatalog, () => Effect.sync(() => current)),
          Effect.forkChild
        );

        yield* Deferred.await(established);

        // Step 1: symlink replaced by a plain file whose stat stamp matches the previous target, with an OS event.
        current = { alias: false, stamp: "same-stamp" };
        yield* Queue.offer(events, { event: "rename", path });
        yield* Deferred.await(firstAdmitted);

        // Step 2: a subsequent plain-file save arrives with the same stat stamp (e.g. coarse mtime granularity).
        yield* Queue.offer(events, { event: "change", path });
        yield* Deferred.await(secondAdmitted);

        yield* Fiber.interrupt(fiber);

        expect(admitted).toEqual([
          { event: "rename", path },
          { event: "change", path },
        ]);
      })
  );

  // Oracle: the contract by hand (watch-catalog-links.test.ts): after a poll discovers a link replaced by a plain
  // file, any number of delayed duplicate `rename` notifications for that same unchanged revision stay suppressed,
  // while a genuine same-stamp `change` edit still passes.
  it.effect(
    "suppresses multiple delayed renames for an unchanged poll-detected link replacement while admitting change edits",
    () =>
      Effect.gen(function* () {
        const path = "/virtual/messages/nb.po";
        let current = { alias: true, stamp: "v1" };
        const events = yield* Queue.unbounded<Change>();
        const admitted: Array<Change> = [];
        const established = yield* Deferred.make<void>();
        const pollAdmitted = yield* Deferred.make<void>();
        const changeAdmitted = yield* Deferred.make<void>();

        const fiber = yield* followCatalogPath(
          path,
          250,
          "native",
          events,
          (change) => {
            admitted.push(change);
            if (admitted.length === 1) {
              Deferred.doneUnsafe(pollAdmitted, Effect.void);
            } else if (admitted.length === 2) {
              Deferred.doneUnsafe(changeAdmitted, Effect.void);
            }
          },
          () => Deferred.succeed(established, undefined).pipe(Effect.as("sampled"))
        ).pipe(
          Effect.provideService(SampleCatalog, () => Effect.sync(() => current)),
          Effect.forkChild
        );

        yield* Deferred.await(established);

        // Poll observes replacement first (no tree event yet).
        current = { alias: false, stamp: "v2" };
        yield* TestClock.adjust("250 millis");
        yield* Deferred.await(pollAdmitted);

        // Two delayed duplicate `rename` events arrive while the file's revision is unchanged.
        yield* Queue.offer(events, { event: "rename", path });
        yield* TestClock.adjust("250 millis");
        yield* Queue.offer(events, { event: "rename", path });
        yield* TestClock.adjust("250 millis");

        // A genuine `change` edit with the same coarse stat stamp still gets through.
        yield* Queue.offer(events, { event: "change", path });
        yield* Deferred.await(changeAdmitted);

        yield* Fiber.interrupt(fiber);

        expect(admitted).toEqual([
          { event: "change", path },
          { event: "change", path },
        ]);
      })
  );
  // Oracle: the contract by hand: a poll walk reports each revision once, so once a link's replacement by a plain file
  // is delivered, a later walk's event for that same unchanged revision is a duplicate, whether the sample that found
  // the replacement ran on its interval or was woken by an earlier walk's event.
  it.effect(
    "suppresses a walk's event for a link replacement delivered by a sample an earlier walk woke",
    () =>
      Effect.gen(function* () {
        const path = "/virtual/messages/nb.po";
        let current = { alias: true, stamp: "v1" };
        // Set before the duplicate is delivered: the next sample signals it reached the duplicate.
        let awaitingDuplicate = false;
        const events = yield* Queue.unbounded<Change>();
        const admitted: Array<Change> = [];
        const established = yield* Deferred.make<void>();
        const firstAdmitted = yield* Deferred.make<void>();
        const duplicateSampled = yield* Deferred.make<void>();
        const secondAdmitted = yield* Deferred.make<void>();

        const fiber = yield* followCatalogPath(
          path,
          1_000,
          "poll",
          events,
          (change) => {
            admitted.push(change);
            Deferred.doneUnsafe(admitted.length === 1 ? firstAdmitted : secondAdmitted, Effect.void);
          },
          () => Deferred.succeed(established, undefined).pipe(Effect.as("sampled"))
        ).pipe(
          Effect.provideService(SampleCatalog, () =>
            Effect.sync(() => {
              // Read before the signal, which may resume the test at once.
              const sampled = current;
              if (awaitingDuplicate) {
                Deferred.doneUnsafe(duplicateSampled, Effect.void);
              }
              return sampled;
            })
          ),
          Effect.forkChild
        );

        yield* Deferred.await(established);

        // A walk reports an earlier write through the link, which a plain file has replaced by the time the woken
        // sampler reads its metadata: the sample (the second) delivers the replacement with the walk's event.
        current = { alias: false, stamp: "v2" };
        yield* Queue.offer(events, { event: "change", path });
        yield* Deferred.await(firstAdmitted);

        // The next walk reports the replacement, the same revision, sampled before an edit changes it, which a later
        // walk reports as a `rename`.
        awaitingDuplicate = true;
        yield* Queue.offer(events, { event: "change", path });
        yield* Deferred.await(duplicateSampled);
        current = { alias: false, stamp: "v3" };
        yield* Queue.offer(events, { event: "rename", path });
        yield* Deferred.await(secondAdmitted);

        yield* Fiber.interrupt(fiber);

        expect(admitted).toEqual([
          { event: "change", path },
          { event: "rename", path },
        ]);
      })
  );

  // Unit under test: `followCatalogPath` with a sampler whose metadata and link lookup straddle a replacement. Oracle:
  // the contract by hand: a sample that pairs the old revision's stamp with the new path's link state is torn, not a
  // revision of its own, so the replacement it caught is admitted once, and a later event or sample of the settled
  // revision duplicates it, whether the torn sample is the startup refresh or a later one, and whether or not the old
  // revision's stamp had changed before the replacement. Each test then makes a genuine edit (a new stamp), its event
  // the last admission.
  type Sampled = { readonly alias: boolean; readonly stamp: string };
  type Sampler = {
    current: Sampled;
    // Answered once, by the next sample, in place of `current`.
    torn: Sampled | undefined;
    // Set before the duplicate is delivered: the next sample signals it reached the duplicate.
    awaitingDuplicate: boolean;
  };
  const follow = Effect.fnUntraced(function* (
    delivery: "native" | "poll",
    initial: Sampled,
    // When given, the startup baseline refreshes after this changes the sampler, and compares against the record.
    refreshing?: (state: Sampler) => void
  ) {
    const path = "/virtual/messages/nb.po";
    const state: Sampler = { current: initial, torn: undefined, awaitingDuplicate: false };
    const events = yield* Queue.unbounded<Change>();
    const admitted: Array<Change> = [];
    const established = yield* Deferred.make<void>();
    const firstAdmitted = yield* Deferred.make<void>();
    const duplicateSampled = yield* Deferred.make<void>();
    const sentinel: Change = { event: delivery === "native" ? "change" : "rename", path };
    const sentinelAdmitted = yield* Deferred.make<void>();
    const fiber = yield* followCatalogPath(
      path,
      1_000,
      delivery,
      events,
      (change) => {
        admitted.push(change);
        Deferred.doneUnsafe(firstAdmitted, Effect.void);
        if (change === sentinel) {
          Deferred.doneUnsafe(sentinelAdmitted, Effect.void);
        }
      },
      (_alias, refresh) =>
        refreshing === undefined
          ? Deferred.succeed(established, undefined).pipe(Effect.as("sampled"))
          : Effect.sync(() => {
              refreshing(state);
            }).pipe(
              Effect.andThen(refresh),
              Effect.andThen(Deferred.succeed(established, undefined)),
              Effect.as("compare")
            )
    ).pipe(
      Effect.provideService(SampleCatalog, () =>
        Effect.sync(() => {
          // Read before the signal, which may resume the test at once.
          const sampled = state.torn ?? state.current;
          state.torn = undefined;
          if (state.awaitingDuplicate) {
            Deferred.doneUnsafe(duplicateSampled, Effect.void);
          }
          return sampled;
        })
      ),
      Effect.forkChild
    );
    yield* Deferred.await(established);
    return {
      path,
      state,
      events,
      admitted,
      firstAdmitted,
      duplicateSampled,
      sentinel,
      sentinelAdmitted,
      fiber,
    };
  });

  const LINK_TO_PLAIN = (["native", "poll"] as const).flatMap((delivery) => [
    { delivery, target: "unchanged" },
    { delivery, target: "edited" },
  ]);
  it.effect.each(LINK_TO_PLAIN)(
    "admits a link's replacement by a plain file once after a torn $delivery sample (target $target)",
    ({ delivery, target }) =>
      Effect.gen(function* () {
        const run = yield* follow(delivery, { alias: true, stamp: "v1" });

        // The interval's sample stats the link's target (edited just before, a stamp of its own), then resolves the
        // plain file that replaced it.
        run.state.current = { alias: false, stamp: "v2" };
        run.state.torn = { alias: false, stamp: target === "edited" ? "v1 edited" : "v1" };
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(run.firstAdmitted);

        // The replacement's own tree event arrives late: a native `rename`, or the next walk's `change`.
        run.state.awaitingDuplicate = true;
        yield* Queue.offer(run.events, {
          event: delivery === "native" ? "rename" : "change",
          path: run.path,
        });
        yield* Deferred.await(run.duplicateSampled);

        run.state.current = { alias: false, stamp: "v3" };
        yield* Queue.offer(run.events, run.sentinel);
        yield* Deferred.await(run.sentinelAdmitted);
        yield* Fiber.interrupt(run.fiber);

        expect(run.admitted).toEqual([{ event: "change", path: run.path }, run.sentinel]);
      })
  );

  it.effect.each(["native", "poll"] as const)(
    "admits a link's replacement by a plain file once after a torn startup refresh (%s)",
    (delivery) =>
      Effect.gen(function* () {
        // The startup refresh stats the link's target, then resolves the plain file that replaced it; the baseline
        // then delivers the replacement.
        const run = yield* follow(delivery, { alias: true, stamp: "v1" }, (state) => {
          state.current = { alias: false, stamp: "v2" };
          state.torn = { alias: false, stamp: "v1" };
        });
        yield* Deferred.await(run.firstAdmitted);

        // The replacement's own tree event arrives late: a native `rename`, or the next walk's `change`.
        run.state.awaitingDuplicate = true;
        yield* Queue.offer(run.events, {
          event: delivery === "native" ? "rename" : "change",
          path: run.path,
        });
        yield* Deferred.await(run.duplicateSampled);

        run.state.current = { alias: false, stamp: "v3" };
        yield* Queue.offer(run.events, run.sentinel);
        yield* Deferred.await(run.sentinelAdmitted);
        yield* Fiber.interrupt(run.fiber);

        expect(run.admitted).toEqual([{ event: "change", path: run.path }, run.sentinel]);
      })
  );

  it.effect.each(["unchanged", "edited"])(
    "admits a plain file's replacement by a link once after a torn sample with no tree event (file %s)",
    (file) =>
      Effect.gen(function* () {
        const run = yield* follow("native", { alias: false, stamp: "v1" });

        // The interval's sample stats the plain file (edited just before, a stamp of its own), then resolves the link
        // that replaced it.
        run.state.current = { alias: true, stamp: "v2" };
        run.state.torn = { alias: true, stamp: file === "edited" ? "v1 edited" : "v1" };
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(run.firstAdmitted);

        // The next interval samples the settled link, the same revision.
        run.state.awaitingDuplicate = true;
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(run.duplicateSampled);

        run.state.current = { alias: true, stamp: "v3" };
        yield* Queue.offer(run.events, run.sentinel);
        yield* Deferred.await(run.sentinelAdmitted);
        yield* Fiber.interrupt(run.fiber);

        expect(run.admitted).toEqual([{ event: "change", path: run.path }, run.sentinel]);
      })
  );
});
