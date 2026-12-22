import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vitest";

import type { Model } from "../../test/replay-model";
import { edgesOf, replay } from "../../test/replay-model";
import type { Change, ChangeEvent } from "../src/watch-trees";
import { followCatalogPath, SampleCatalog } from "../src/watch-trees";

/** What a sample finds at the path: nothing, or a revision's stamp and whether a link leads to it. */
type Sampled = { readonly stamp: number; readonly link: boolean } | "absent";

/** How the watch's first sync settles the first sample, and whether it took another meanwhile. */
type Baseline = "sampled" | "sampled, refreshed" | "missing" | "compare" | "refreshed";

/**
 * What the sample after a save finds: the path as saved, or, the save having landed inside it, the old stamp with the new
 * link state, or nothing.
 */
type NextSample = "whole" | "torn" | "missed";

type Step =
  | {
      readonly saves: "link" | "plain" | "absent";
      readonly stamp: "new" | "same";
      readonly nextSample: NextSample;
    }
  | { readonly baseline: Baseline }
  | { readonly tree: ChangeEvent }
  | { readonly passes: "the interval" };

type Path = {
  readonly disk: Sampled;
  /** What the next sample finds instead of `disk`. */
  readonly torn: Sampled | "no";
};

// The path after its `nth` save: the platform both the model's states and the real follower's sampler stand on.
function savedOver(old: Sampled, step: Extract<Step, { saves: unknown }>, nth: number): Path {
  if (step.saves === "absent") {
    return { disk: "absent", torn: "no" };
  }

  const link = step.saves === "link";
  const stamp = step.stamp === "same" && old !== "absent" ? old.stamp : nth + 1;

  switch (step.nextSample) {
    case "whole":
      return { disk: { stamp, link }, torn: "no" };
    case "torn":
      return { disk: { stamp, link }, torn: old === "absent" ? "no" : { ...old, link } };
    case "missed":
      return { disk: { stamp, link }, torn: "absent" };
  }
}

type State = Path & {
  readonly started: boolean;
  /** The revision the follower last settled on. */
  readonly previous: Sampled;
  /**
   * `previous` was admitted by the first sync's comparison or as a change to, from or behind a link, so a tree event for
   * it is late or repeated, a native `change` aside, which may be an edit of the same stamp. A plain revision admitted
   * by its own tree event stays undelivered.
   */
  readonly delivered: boolean;
  readonly admitted: ReadonlyArray<ChangeEvent>;
  readonly saves: number;
  readonly events: number;
  /**
   * How `previous` was settled. The model never reads it: it keeps apart the ways into one state, so each is followed
   * further, since a wrong revision kept shows only in what the next sample admits.
   */
  readonly settledBy: { readonly baseline: Baseline | "none"; readonly torn: boolean };
};

const SAVES = 2;
const EVENTS = 2;

const isLink = (sampled: Sampled): boolean => sampled !== "absent" && sampled.link;
const linkState = (sampled: Sampled): string => (sampled === "absent" ? "absent" : String(sampled.link));
const same = (one: Sampled, other: Sampled): boolean => JSON.stringify(one) === JSON.stringify(other);

// A sample whose link state changed is taken again before it counts.
const settledSample = ({ disk, torn, previous }: State): Sampled =>
  torn !== "no" && linkState(torn) === linkState(previous) ? torn : disk;

// The follower samples, woken by `event` or by the interval.
function wake(state: State, event: ChangeEvent | undefined, delivery: "native" | "poll"): State {
  const current = settledSample(state);
  const settled: State = {
    ...state,
    torn: "no",
    previous: current,
    settledBy: { baseline: "none", torn: state.torn !== "no" },
  };
  const admit = (admitted: ChangeEvent, delivered: boolean): State => ({
    ...settled,
    delivered,
    admitted: [...state.admitted, admitted],
  });
  const changed = !same(state.previous, current);
  const delivered = state.delivered && !changed;

  // Tree events miss what happens behind a link, so its samples alone decide.
  if (isLink(state.previous) || isLink(current)) {
    return changed ? admit(event ?? "change", true) : { ...settled, delivered };
  }

  const repeats = delivered && (delivery === "poll" || event === "rename");

  return event === undefined || repeats ? { ...settled, delivered } : admit(event, delivered);
}

function start(state: State, baseline: Baseline): State {
  const first = state.previous;
  const started: State = { ...state, started: true, settledBy: { baseline, torn: state.torn !== "no" } };

  if (baseline === "sampled") {
    return started;
  }

  const refreshed: State = { ...started, torn: "no", previous: settledSample(state) };

  switch (baseline) {
    case "sampled, refreshed":
      return { ...refreshed, previous: first };
    case "missing":
      return { ...refreshed, previous: "absent" };
    case "refreshed":
      return refreshed;
    case "compare":
      return { ...refreshed, delivered: true, admitted: ["change"] };
  }
}

function savesIn({ disk }: State): ReadonlyArray<Step> {
  if (disk === "absent") {
    return (["link", "plain"] as const).map((saves) => ({ saves, stamp: "new", nextSample: "whole" }));
  }

  const kept = disk.link ? "link" : "plain";
  const other = disk.link ? "plain" : "link";

  return [
    { saves: "absent", stamp: "new", nextSample: "whole" },
    { saves: kept, stamp: "new", nextSample: "whole" },
    { saves: kept, stamp: "new", nextSample: "missed" },
    { saves: other, stamp: "new", nextSample: "whole" },
    { saves: other, stamp: "same", nextSample: "whole" },
    { saves: other, stamp: "new", nextSample: "torn" },
  ];
}

// What the comments on `followCatalogPath` promise, over every save, tree event and interval in every order. A change
// to what it admits is a change here too.
const modelOf = (first: Sampled, delivery: "native" | "poll"): Model<State, Step> => ({
  initial: {
    started: false,
    disk: first,
    torn: "no",
    previous: first,
    delivered: false,
    admitted: [],
    saves: 0,
    events: 0,
    settledBy: { baseline: "none", torn: false },
  },
  steps: (state) => [
    ...(state.saves < SAVES ? savesIn(state) : []),
    ...(state.started
      ? [
          { passes: "the interval" } as const,
          ...(state.events < EVENTS ? [{ tree: "change" } as const, { tree: "rename" } as const] : []),
        ]
      : (["sampled", "sampled, refreshed", "missing", "compare", "refreshed"] as const).map((baseline) => ({
          baseline,
        }))),
  ],
  next: (state, step) => {
    if ("saves" in step) {
      const saves = state.saves + 1;

      return { ...state, ...savedOver(state.disk, step, saves), saves };
    }

    if ("baseline" in step) {
      return start(state, step.baseline);
    }

    return "tree" in step
      ? wake({ ...state, events: state.events + 1 }, step.tree, delivery)
      : wake(state, undefined, delivery);
  },
});

const PATH = "/virtual/nb.po";
const INTERVAL_MS = 1000;

// One event-loop turn after a step runs every fiber it woke.
const turn = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    })
);

// Takes `steps` on a follower of its own, on the test clock, and resolves to what it admitted.
const runOn = (first: Sampled, delivery: "native" | "poll") => (steps: ReadonlyArray<Step>) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<Change>();
    const baseline = yield* Queue.unbounded<Baseline>();
    const admitted: Array<ChangeEvent> = [];
    let saves = 0;
    let path: Path = { disk: first, torn: "no" };
    yield* followCatalogPath(
      PATH,
      INTERVAL_MS,
      delivery,
      events,
      ({ event }) => {
        admitted.push(event);
      },
      Effect.fnUntraced(function* (_alias, refresh) {
        const settled = yield* Queue.take(baseline);
        if (settled !== "sampled") {
          yield* refresh;
        }

        return settled === "sampled, refreshed" ? "sampled" : settled;
      })
    ).pipe(
      Effect.provideService(SampleCatalog, () =>
        Effect.sync(() => {
          const sampled = path.torn === "no" ? path.disk : path.torn;
          path = { ...path, torn: "no" };

          return sampled === "absent" ? undefined : { stamp: String(sampled.stamp), alias: sampled.link };
        })
      ),
      Effect.forkScoped
    );
    yield* turn;

    for (const step of steps) {
      if ("saves" in step) {
        saves += 1;
        path = savedOver(path.disk, step, saves);
      } else if ("baseline" in step) {
        yield* Queue.offer(baseline, step.baseline);
      } else if ("tree" in step) {
        yield* Queue.offer(events, { event: step.tree, path: PATH });
      } else {
        yield* TestClock.adjust(INTERVAL_MS);
      }
      yield* turn;
    }

    return admitted;
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

describe.for(
  (["native", "poll"] as const).flatMap((delivery) =>
    (
      [
        { stamp: 1, link: true },
        { stamp: 1, link: false },
      ] as const
    ).map((first) => ({
      delivery,
      first,
    }))
  )
)("catalog follower model: $delivery, $first at first", { timeout: 20_000 }, ({ delivery, first }) => {
  const edges = edgesOf(modelOf(first, delivery));

  // Unit under test: the model, so the replay below holds the follower to rules worth holding. Oracle: what its comments
  // promise, stated apart from the model's steps.
  it("loses no edit it sees, and repeats none it marks delivered", () => {
    for (const { steps, from, to } of edges) {
      const step = steps.at(-1);
      const admits = to.admitted.length - from.admitted.length;
      const after = JSON.stringify(steps);

      if (step === undefined || "saves" in step) {
        continue;
      }

      if ("baseline" in step) {
        expect(
          [admits, to.delivered],
          `${after} breaks that \`compare\`, and no other baseline, admits a revision and marks it delivered`
        ).toEqual(step.baseline === "compare" ? [1, true] : [0, false]);
        continue;
      }

      const kept = from.delivered && same(from.previous, to.previous);
      const crossed = (isLink(from.previous) || isLink(to.previous)) && !same(from.previous, to.previous);
      expect(to.delivered, `${after} marks delivered other than a transition it admitted`).toBe(
        kept || crossed
      );

      if (crossed) {
        expect(admits, `${after} hides a link's replacement or a new revision behind it`).toBe(1);
      } else if (isLink(to.previous)) {
        expect(admits, `${after} admits a link's unchanged revision`).toBe(0);
      } else if (delivery === "native" && "tree" in step && step.tree === "change") {
        expect(admits, `${after} drops an edit whose stamp matches`).toBe(1);
      } else if ("tree" in step && !kept) {
        expect(admits, `${after} drops an undelivered revision's event`).toBe(1);
      } else {
        expect(
          admits,
          `${after} admits a delivered revision again, or a plain one before its tree event`
        ).toBe(0);
      }
    }
  });

  // Unit under test: `followCatalogPath` with a sampler and tree events the steps drive, on the test clock. Oracle: the
  // model above.
  it("is what `followCatalogPath` admits at every step", async () => {
    await replay(edges, ({ admitted }) => admitted, runOn(first, delivery));

    // Five baselines, each followed by either tree event.
    const pairs = edges.flatMap(({ steps }) => {
      const [baseline] = steps.flatMap((step) => ("baseline" in step ? [step.baseline] : []));

      return steps.flatMap((step) => ("tree" in step ? [`${baseline}, then ${step.tree}`] : []));
    });
    expect(new Set(pairs).size).toBe(10);
  });
});
