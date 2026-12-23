import { describe, expect, it } from "vitest";

import type { SwitchOutcome } from "@elmeragroup/intl/core";

import { createSwitchQueue } from "../src/locale-switch";
import type { Model } from "./replay-model";
import { edgesOf, replay } from "./replay-model";

const SWITCHES = 3;

type Locale = "en" | "nb" | "sv";

/** A caller's switch: `start` throws, or returns a persist that carries the render or leaves it to a refresh. */
type Call = { readonly call: "nb" | "sv"; readonly start: "throws" | "renders" | "refreshes" };

/** The host answers the one request the queue waits on. */
type Answer = { readonly answer: "succeeds" | "fails" };

/**
 * The queue between two steps, once it has nothing left to do but wait: every switch before the running one has
 * settled, and the running one waits on `waits`; a queued switch starts the moment the one before it settles.
 */
type State = {
  readonly calls: ReadonlyArray<Call>;
  /** How each settled switch ended, in call order; the switch after them is the running one. */
  readonly outcomes: ReadonlyArray<SwitchOutcome["_tag"]>;
  readonly waits: "nothing" | "persist" | "refresh" | "recovery";
  readonly stored: Locale;
  readonly shown: Locale;
  /** A persist stored a locale no refresh has rendered. */
  readonly unrendered: boolean;
  readonly refreshFailed: boolean;
  readonly refreshes: number;
};

const CALLS = (["nb", "sv"] as const).flatMap((call) =>
  (["throws", "renders", "refreshes"] as const).map((start): Call => ({ call, start }))
);

const isLatest = (state: State): boolean => state.outcomes.length + 1 === state.calls.length;

// The running switch ends, superseded if a later one was called by now, and the next one starts.
function settle(state: State, ended: SwitchOutcome["_tag"]): State {
  const outcomes = [...state.outcomes, isLatest(state) ? ended : "Superseded"];

  return begin({ ...state, outcomes, waits: "nothing" });
}

const askRefresh = (state: State, waits: "refresh" | "recovery"): State => ({
  ...state,
  waits,
  refreshes: state.refreshes + 1,
});

// A switch that stored nothing leaves the page on the stored locale: the latest one renders what an earlier one left.
function failToPersist(state: State): State {
  return isLatest(state) && state.unrendered ? askRefresh(state, "recovery") : settle(state, "PersistFailed");
}

function begin(state: State): State {
  const running = state.calls[state.outcomes.length];

  if (running === undefined) {
    return state;
  }

  if (!isLatest(state)) {
    return settle(state, "Superseded");
  }

  return running.start === "throws" ? failToPersist(state) : { ...state, waits: "persist" };
}

function answerPersist(state: State, running: Call, succeeds: boolean): State {
  if (!succeeds) {
    return failToPersist(state);
  }

  const stored: State = { ...state, stored: running.call, unrendered: running.start === "refreshes" };

  if (running.start === "renders") {
    return settle({ ...stored, shown: running.call, refreshFailed: false }, "Switched");
  }

  return isLatest(stored) ? askRefresh(stored, "refresh") : settle(stored, "Superseded");
}

function answerRefresh(state: State, succeeds: boolean): State {
  const refreshed: State = succeeds
    ? { ...state, shown: state.stored, unrendered: false, refreshFailed: false }
    : { ...state, refreshFailed: true };

  if (state.waits === "recovery") {
    return settle(refreshed, "PersistFailed");
  }

  return settle(refreshed, succeeds ? "Switched" : "RefreshFailed");
}

// What `createSwitchQueue`, `SwitchOutcome` and `createLocaleSwitcher` document, with every call, `start` and answer in
// every order. A change to how the queue works is a change here too.
const model: Model<State, Call | Answer> = {
  initial: {
    calls: [],
    outcomes: [],
    waits: "nothing",
    stored: "en",
    shown: "en",
    unrendered: false,
    refreshFailed: false,
    refreshes: 0,
  },
  steps: (state) => [
    ...(state.calls.length < SWITCHES ? CALLS : []),
    ...(state.waits === "nothing" ? [] : [{ answer: "succeeds" } as const, { answer: "fails" } as const]),
  ],
  next: (state, step) => {
    if ("call" in step) {
      const called = { ...state, calls: [...state.calls, step] };

      return state.waits === "nothing" ? begin(called) : called;
    }

    const running = state.calls[state.outcomes.length];
    const succeeds = step.answer === "succeeds";

    return state.waits === "persist" && running !== undefined
      ? answerPersist(state, running, succeeds)
      : answerRefresh(state, succeeds);
  },
};

/** What a caller and the host can see. */
type Shown = {
  /** Each settled switch, by its place in call order, in the order they settled. */
  readonly settled: ReadonlyArray<string>;
  readonly pending: boolean;
  /** Every request the queue waits on. */
  readonly waits: ReadonlyArray<"persist" | "refresh">;
  readonly stored: string;
  readonly shown: string;
  readonly refreshes: number;
};

const shownIn = (state: State): Shown => ({
  settled: state.outcomes.map((tag, at) => `${at} ${tag} ${state.calls[at]?.call}`),
  pending: state.outcomes.length < state.calls.length,
  waits: state.waits === "nothing" ? [] : [state.waits === "persist" ? "persist" : "refresh"],
  stored: state.stored,
  shown: state.shown,
  refreshes: state.refreshes,
});

// Takes `steps` on a real queue whose host stores and renders only what the queue asks it to. The queue only chains
// promises, so one event-loop turn after a step runs everything the step led to.
async function run(steps: ReadonlyArray<Call | Answer>): Promise<Shown> {
  const queue = createSwitchQueue();
  const settled: Array<string> = [];
  const waiting: Array<{
    readonly request: "persist" | "refresh";
    readonly answer: (succeeds: boolean) => void;
  }> = [];
  const page = { stored: "en", shown: "en", refreshes: 0 };
  let calls = 0;
  const hold = (request: "persist" | "refresh", succeed: () => void): Promise<void> => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    waiting.push({
      request,
      answer: (succeeds) => {
        if (succeeds) {
          succeed();
          resolve();
        } else {
          reject(new Error(`${request} failed`));
        }
      },
    });

    return promise;
  };
  const call = ({ call: locale, start }: Call): void => {
    const at = calls;
    calls += 1;
    const outcome = queue.switch(locale, () => {
      if (start === "throws") {
        throw new Error("start failed");
      }

      return {
        persist: (asked) =>
          hold("persist", () => {
            page.stored = asked;
            page.shown = start === "renders" ? asked : page.shown;
          }),
        refreshServer: () => {
          page.refreshes += 1;

          return hold("refresh", () => {
            page.shown = page.stored;
          });
        },
        rendersOnPersist: start === "renders",
      };
    });
    void outcome.then(
      (ended) => settled.push(`${at} ${ended._tag} ${ended.locale}`),
      () => settled.push(`${at} rejected`)
    );
  };

  for (const step of steps) {
    if ("call" in step) {
      call(step);
    } else {
      waiting.shift()?.answer(step.answer === "succeeds");
    }
    // oxlint-disable-next-line no-await-in-loop -- the steps are a sequence: each is taken once the queue is done with the one before
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }

  return { settled, pending: queue.isPending(), waits: waiting.map(({ request }) => request), ...page };
}

const edges = edgesOf(model);

// The requests the called switches can still make: a persist and one refresh each, the running one's persist made.
const requestsLeft = ({ calls, outcomes, waits }: State): number =>
  2 * (calls.length - outcomes.length) - (waits === "refresh" || waits === "recovery" ? 1 : 0);

describe("switch queue model", { timeout: 20_000 }, () => {
  // Unit under test: the model, so the replay below holds the queue to rules worth holding. Oracle: what
  // `createLocaleSwitcher` promises its caller, stated apart from the model's steps.
  it("keeps the queue's promises in every state", () => {
    for (const { steps, from, to } of edges) {
      const after = JSON.stringify(steps);
      const last = steps.at(-1);

      if (last !== undefined && "answer" in last) {
        // Each answer uses up a request, so every switch settles after finitely many.
        expect(requestsLeft(to), after).toBeLessThan(requestsLeft(from));
      }

      if (to.waits === "nothing") {
        expect(to.outcomes, after).toHaveLength(to.calls.length);
        expect(to.refreshFailed || to.shown === to.stored, `${after} rests on a stale page`).toBe(true);
        expect(to.outcomes.at(-1), after).not.toBe("Superseded");
      }
    }
  });

  // Unit under test: `createSwitchQueue`, over every order of three switches' calls, starts and answers. Oracle: the
  // model above.
  it("is what the switch queue does at every step", async () => {
    const shown = await replay(edges, shownIn, run);

    // Six ways to call a switch, so 6 * 6 * 6 ways to call three, each of which the real queue saw through to rest.
    const finished = edges.filter(
      ({ to }, at) => to.calls.length === SWITCHES && shown[at]?.pending === false
    );
    expect(new Set(finished.map(({ to }) => JSON.stringify(to.calls))).size).toBe(216);
    // Every way the queue's contract lets a switch end.
    const tags = shown.flatMap(({ settled }) => settled.map((outcome) => outcome.split(" ")[1]));
    expect(new Set(tags)).toEqual(new Set(["Switched", "Superseded", "PersistFailed", "RefreshFailed"]));
  });
});
