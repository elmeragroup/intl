import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import { statSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Edge, Model } from "../../test/replay-model";
import { edgesOf, replay } from "../../test/replay-model";
import { catalogSample, SampleCatalog } from "../src/watch-trees";

/** What the catalog's path is: a revision of the file, reached through a link or not; nothing once removed. */
type Disk = { readonly revision: number; readonly link: boolean } | "absent";

/** Between two of a read's lookups the path may change, and a watch may stop. */
type Step =
  | { readonly disk: "link" | "plain" | "absent" }
  | { readonly reader: number; readonly does: "starts" | "stops" | "hears back" };

/** A stamp with the link state looked up after it, and whether that was another revision's. */
type Pair = { readonly revision: number; readonly link: boolean; readonly torn: boolean };

type Reader = {
  /** The lookup it waits on, a slot, or nothing more. */
  readonly waits: "slot" | "stat" | "realpath" | "confirming stat" | "nothing";
  readonly stopped: boolean;
  /** The revision its latest stat saw. */
  readonly seen: Disk;
  readonly last: Pair | "nothing";
  readonly retries: number;
};

type State = {
  readonly disk: Disk;
  readonly edits: number;
  readonly readers: ReadonlyArray<Reader>;
};

const SLOTS = 2;
const MAX_EDITS = 4;
const NEW_READER = { stopped: false, seen: "absent", last: "nothing", retries: 2 } as const;

const isReading = ({ waits }: Reader): boolean => waits !== "slot" && waits !== "nothing";

const put = (state: State, at: number, patch: Partial<Reader>): State => ({
  ...state,
  readers: state.readers.map((reader, index) => (index === at ? { ...reader, ...patch } : reader)),
});

// A read is over, whoever still waits for it: its slot goes to the reader waiting for one, at most one of
// three. With none waiting `next` is -1, which changes none.
function finish(state: State, at: number, last: Reader["last"]): State {
  const next = state.readers.findIndex(({ waits }) => waits === "slot");

  return put(put(state, at, { waits: "nothing", last }), next, { waits: "stat" });
}

// The lookup reader `at` waits on settles against the disk as it is.
function hearBack(state: State, at: number, reader: Reader): State {
  const { disk } = state;

  // A stopped watch starts no further lookup. A failed one keeps the last pair.
  if (reader.stopped || disk === "absent") {
    return finish(state, at, reader.last);
  }

  if (reader.waits === "realpath") {
    const last =
      reader.seen === "absent"
        ? reader.last
        : { revision: reader.seen.revision, link: disk.link, torn: disk.link !== reader.seen.link };

    return reader.retries === 0
      ? finish(state, at, last)
      : put(state, at, { waits: "confirming stat", last });
  }

  if (reader.waits === "stat") {
    return put(state, at, { waits: "realpath", seen: disk });
  }

  // The confirming stat: the last pair is whole when the revision still stands, else it is taken again.
  return reader.last !== "nothing" && reader.last.revision === disk.revision
    ? finish(state, at, reader.last)
    : put(state, at, { waits: "realpath", seen: disk, retries: reader.retries - 1 });
}

function take(state: State, step: Step): State {
  if ("disk" in step) {
    const edits = state.edits + 1;
    // Every edit leaves a revision no earlier one had.
    const disk: Disk =
      step.disk === "absent" ? "absent" : { revision: edits + 1, link: step.disk === "link" };

    return { ...state, edits, disk };
  }

  const { reader: at, does } = step;
  const reader = state.readers[at];

  if (reader === undefined) {
    const waits = state.readers.filter(isReading).length < SLOTS ? "stat" : "slot";

    return { ...state, readers: [...state.readers, { ...NEW_READER, waits }] };
  }

  if (does === "hears back") {
    return hearBack(state, at, reader);
  }

  return put(state, at, { stopped: true, waits: reader.waits === "slot" ? "nothing" : reader.waits });
}

// What the comments in and above `nodeSampler` promise, with the path changing, and watches stopping, between any two
// lookups. A change to how it samples is a change here too.
const modelOf = (readers: number, edits: number): Model<State, Step> => ({
  initial: { disk: { revision: 1, link: true }, edits: 0, readers: [] },
  steps: (state) => [
    ...(state.readers.length < readers ? [{ reader: state.readers.length, does: "starts" } as const] : []),
    // An edit no read can tell from the state before it is no step.
    ...(state.edits < edits && state.readers.some(({ waits }) => waits !== "nothing")
      ? (["link", "plain", "absent"] as const).map((disk) => ({ disk }))
      : []),
    ...state.readers.flatMap((reader, at): ReadonlyArray<Step> => [
      ...(isReading(reader) ? [{ reader: at, does: "hears back" } as const] : []),
      ...(reader.stopped || reader.waits === "nothing" ? [] : [{ reader: at, does: "stops" } as const]),
    ]),
  ],
  next: take,
});

/** What each reader waits on or was given, in the order they started. */
type Shown = ReadonlyArray<{
  readonly asks: "stat" | "realpath" | "nothing";
  readonly sampled: { readonly revision: number; readonly link: boolean } | "nothing" | "waiting" | "stopped";
}>;

function sampledBy({ stopped, waits, last }: Reader): Shown[number]["sampled"] {
  if (stopped) {
    return "stopped";
  }

  if (waits !== "nothing") {
    return "waiting";
  }

  return last === "nothing" ? "nothing" : { revision: last.revision, link: last.link };
}

const shownIn = ({ readers }: State): Shown =>
  readers.map((reader) => ({
    asks: reader.waits === "slot" ? "nothing" : reader.waits === "confirming stat" ? "stat" : reader.waits,
    sampled: sampledBy(reader),
  }));

const infoOf = (revision: number): BigIntStats =>
  Object.assign(statSync(import.meta.filename, { bigint: true }), { ino: BigInt(revision) });

type Lookup = { readonly asks: "stat" | "realpath"; readonly settle: () => void };

/** One replay's disk, and the lookup each of its paths waits on. */
type Platform = { readonly lookups: Map<string, Lookup>; disk: Disk };

// Each replay's platform by the directory its paths are in, since the replays run side by side on one `node:fs/promises`.
const platforms = new Map<string, Platform>();

function lookUp<A>(
  asks: Lookup["asks"],
  path: string,
  found: (disk: Exclude<Disk, "absent">) => A
): Promise<A> {
  const { promise, resolve, reject } = Promise.withResolvers<A>();
  const platform = platforms.get(dirname(path));

  if (platform === undefined || platform.lookups.has(path)) {
    throw new Error(`${path} is looked up twice at once, or outside a replay`);
  }

  platform.lookups.set(path, {
    asks,
    settle: () => {
      platform.lookups.delete(path);

      if (platform.disk === "absent") {
        reject(new Error("ENOENT"));
      } else {
        resolve(found(platform.disk));
      }
    },
  });

  return promise;
}

type Started = {
  readonly path: string;
  readonly fiber: Fiber.Fiber<unknown>;
  sampled: Shown[number]["sampled"];
};

// A revision for the path at first, and one for each edit.
const STAMPS = new Map(
  Array.from(
    { length: MAX_EDITS + 1 },
    (_, at) => [catalogSample(infoOf(at + 1), false).stamp, at + 1] as const
  )
);

function startReader(sample: typeof SampleCatalog.Service, path: string): Started {
  const fiber = Effect.runFork(sample(path));
  const reader: Started = { path, fiber, sampled: "waiting" };
  fiber.addObserver((exit) => {
    if (Exit.isFailure(exit)) {
      reader.sampled = "stopped";
    } else if (exit.value === undefined) {
      reader.sampled = "nothing";
    } else {
      reader.sampled = { revision: STAMPS.get(exit.value.stamp) ?? Number.NaN, link: exit.value.alias };
    }
  });

  return reader;
}

// Takes `steps` on a sampler of its own. One event-loop turn after a step runs every fiber and promise it woke.
async function run(steps: ReadonlyArray<Step>): Promise<Shown> {
  const sample = SampleCatalog.defaultValue();
  const readers: Array<Started> = [];
  let revision = 1;
  const directory = `/virtual/${platforms.size}`;
  const platform: Platform = { lookups: new Map(), disk: { revision, link: true } };
  platforms.set(directory, platform);

  for (const step of steps) {
    if ("disk" in step) {
      revision += 1;
      platform.disk = step.disk === "absent" ? "absent" : { revision, link: step.disk === "link" };
    } else if (step.does === "starts") {
      readers.push(startReader(sample, `${directory}/${step.reader}.po`));
    } else if (step.does === "stops") {
      readers[step.reader]?.fiber.interruptUnsafe();
    } else {
      platform.lookups.get(readers[step.reader]?.path ?? "")?.settle();
    }
    // oxlint-disable-next-line no-await-in-loop -- the steps are a sequence: each is taken once the sampler is done with the one before
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }

  return readers.map(({ path, sampled }) => ({
    asks: platform.lookups.get(path)?.asks ?? "nothing",
    sampled,
  }));
}

const lookupsOfFirst = ({ steps }: Edge<State, Step>): number =>
  steps.filter((step) => "reader" in step && step.reader === 0 && step.does === "hears back").length;

describe.for([
  { when: `one read, its path changing up to ${MAX_EDITS} times`, readers: 1, edits: MAX_EDITS },
  { when: "three reads for two slots", readers: 3, edits: 0 },
])("catalog sampler model: $when", { timeout: 20_000 }, ({ readers, edits }) => {
  const edges = edgesOf(modelOf(readers, edits));

  beforeEach(() => {
    vi.spyOn(fs, "stat").mockImplementation((path) =>
      lookUp("stat", String(path), ({ revision }) => infoOf(revision))
    );
    vi.spyOn(fs, "realpath").mockImplementation((path) =>
      lookUp("realpath", String(path), ({ link }) => (link ? "/elsewhere.po" : String(path)))
    );
    syncBuiltinESMExports();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  // Unit under test: the model, so the replay below holds the sampler to rules worth holding. Oracle: what the comments
  // on the sampler promise, stated apart from the model's steps.
  it("tears no sample for one edit, and leaves no slot free while a read waits", () => {
    for (const { steps, to } of edges) {
      const after = JSON.stringify(steps);
      const reading = to.readers.filter(isReading).length;
      expect(reading, after).toBeLessThanOrEqual(SLOTS);
      expect(reading === SLOTS || to.readers.every(({ waits }) => waits !== "slot"), after).toBe(true);

      for (const { stopped, waits, last } of to.readers) {
        const torn = !stopped && waits === "nothing" && last !== "nothing" && last.torn;
        expect(torn && to.edits <= 1, after).toBe(false);
      }
    }
  });

  // Unit under test: `nodeSampler`, the default of `SampleCatalog`, over `node:fs/promises` with every lookup held.
  // Oracle: the model above.
  it("is what the Node sampler does at every step", async () => {
    await replay(edges, shownIn, run);

    // A stat and a lookup, then a confirming stat and at most one lookup for each of two retries: six, which only a path
    // that changes twice takes.
    expect(Math.max(...edges.map((edge) => lookupsOfFirst(edge)))).toBe(edits === 0 ? 3 : 6);
  });
});
