import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vitest";

import type { Model } from "../../test/replay-model";
import { edgesOf, replay } from "../../test/replay-model";
import { handOff } from "../src/watch";

const CALLERS = 2;

/** The watch ends in a defect; two callers wait for that end, or for an outcome of their own; the scope closes. */
type Step =
  | { readonly does: "the watch ends" | "the scope closes" }
  | {
      readonly caller: number;
      readonly does:
        | "waits"
        | "stops wanting the end"
        | "returns from its wait"
        | "has its own outcome"
        | "is interrupted";
    };

type Caller = {
  /** Inside its `waiting`: before the end is seen, or after it and before `waiting` returns it. */
  readonly is:
    | "waiting"
    | "holding the end"
    | "given the defect"
    | "ended clean"
    | "ended its own way"
    | "interrupted";
  readonly declines: boolean;
  /**
   * Whether it came after the end. The model never reads it: it keeps the two kinds of caller apart, so a close asked for
   * later is replayed after each, since the code could forget just one.
   */
  readonly late: boolean;
  /** The close waits for it: it was waiting when the close saw the end. */
  readonly honoured: boolean;
};

type State = {
  readonly ended: boolean;
  readonly callers: ReadonlyArray<Caller>;
  readonly close: "not asked" | "waiting" | "given the defect" | "ended clean";
};

const isOpen = ({ is }: Caller): boolean => is === "waiting" || is === "holding the end";
const isGiven = ({ callers, close }: State): boolean =>
  close === "given the defect" || callers.some(({ is }) => is === "given the defect");

const put = (state: State, at: number, patch: Partial<Caller>): State => ({
  ...state,
  callers: state.callers.map((caller, index) => (index === at ? { ...caller, ...patch } : caller)),
});

// The close reports the defect nobody took, once every caller it honours is done.
function closing(state: State): State {
  const waits = state.callers.some((caller) => caller.honoured && isOpen(caller));

  return state.close === "waiting" && state.ended && !waits
    ? { ...state, close: isGiven(state) ? "ended clean" : "given the defect" }
    : state;
}

// The close sees the end once it is asked and the watch has ended, and honours whoever waits then.
const seesEnd = (state: State): State =>
  state.close === "waiting" && state.ended
    ? closing({ ...state, callers: state.callers.map((caller) => ({ ...caller, honoured: isOpen(caller) })) })
    : state;

function take(state: State, step: Step): State {
  if (!("caller" in step)) {
    if (step.does === "the scope closes") {
      return seesEnd({ ...state, close: "waiting" });
    }

    const callers = state.callers.map((caller): Caller =>
      caller.is === "waiting" ? { ...caller, is: "holding the end" } : caller
    );

    return seesEnd({ ...state, ended: true, callers });
  }

  const { caller: at, does } = step;

  switch (does) {
    case "waits":
      return {
        ...state,
        callers: [
          ...state.callers,
          {
            is: state.ended ? "holding the end" : "waiting",
            declines: false,
            late: state.ended,
            honoured: false,
          },
        ],
      };
    case "stops wanting the end":
      return put(state, at, { declines: true });
    case "returns from its wait": {
      const clean = isGiven(state) || state.callers[at]?.declines === true;

      return closing(put(state, at, { is: clean ? "ended clean" : "given the defect" }));
    }
    case "has its own outcome":
      return closing(put(state, at, { is: "ended its own way" }));
    case "is interrupted":
      return closing(put(state, at, { is: "interrupted" }));
  }
}

// What `handOff` documents: one recipient for a watch's end, whoever waits, leaves or declines, in every order. A change
// to who owns the end is a change here too.
const model: Model<State, Step> = {
  initial: { ended: false, callers: [], close: "not asked" },
  steps: (state) => [
    ...(state.ended ? [] : [{ does: "the watch ends" } as const]),
    ...(state.close === "not asked" ? [{ does: "the scope closes" } as const] : []),
    ...(state.callers.length < CALLERS ? [{ caller: state.callers.length, does: "waits" } as const] : []),
    ...state.callers.flatMap((caller, at): ReadonlyArray<Step> =>
      isOpen(caller)
        ? [
            ...(caller.declines ? [] : [{ caller: at, does: "stops wanting the end" } as const]),
            ...(caller.is === "holding the end"
              ? [{ caller: at, does: "returns from its wait" } as const]
              : []),
            { caller: at, does: "has its own outcome" },
            { caller: at, does: "is interrupted" },
          ]
        : []
    ),
  ],
  next: take,
};

/** How each caller, and then the close, ended, or that it has not. */
type Shown = {
  readonly callers: ReadonlyArray<string>;
  readonly close: string;
};

const shownIn = ({ callers, close }: State): Shown => ({
  callers: callers.map((caller) => (isOpen(caller) ? "waiting" : caller.is)),
  close,
});

const endingOf = (exit: Exit.Exit<string>): string =>
  Exit.isSuccess(exit) ? exit.value : Exit.hasDies(exit) ? "given the defect" : "interrupted";

type Waiter = {
  readonly fiber: Fiber.Fiber<string>;
  readonly returns: Deferred.Deferred<void>;
  readonly own: Deferred.Deferred<string>;
  readonly given: { declines: boolean; ending: string };
};

function wait(outcome: ReturnType<typeof handOff>): Waiter {
  const returns = Deferred.makeUnsafe<void>();
  const own = Deferred.makeUnsafe<string>();
  const given = { declines: false, ending: "waiting" };
  const fiber = Effect.runFork(
    outcome.claiming(
      () => given.declines,
      // The race a start runs, held once the end won it, so other steps can land before it returns.
      (end) => Effect.raceFirst(Deferred.await(own), end.pipe(Effect.tap(() => Deferred.await(returns)))),
      () => "ended clean"
    )
  );
  fiber.addObserver((exit) => {
    given.ending = endingOf(exit);
  });

  return { fiber, returns, own, given };
}

function takeAt(waiter: Waiter, does: Extract<Step, { caller: number }>["does"]): void {
  switch (does) {
    case "waits":
      break;
    case "stops wanting the end":
      waiter.given.declines = true;
      break;
    case "returns from its wait":
      Deferred.doneUnsafe(waiter.returns, Effect.void);
      break;
    case "has its own outcome":
      Deferred.doneUnsafe(waiter.own, Effect.succeed("ended its own way"));
      break;
    case "is interrupted":
      waiter.fiber.interruptUnsafe();
      break;
  }
}

// Takes `steps` on a hand-off of its own. One event-loop turn after a step runs every fiber it woke.
async function run(steps: ReadonlyArray<Step>): Promise<Shown> {
  const finished = Deferred.makeUnsafe<Exit.Exit<void>>();
  const outcome = handOff(Deferred.await(finished));
  const waiters: Array<Waiter> = [];
  const close = { ending: "not asked" };
  const closeScope = (): void => {
    close.ending = "waiting";
    Effect.runFork(outcome.unclaimed.pipe(Effect.as("ended clean"))).addObserver((exit) => {
      close.ending = endingOf(exit);
    });
  };

  for (const step of steps) {
    if ("caller" in step) {
      const waiter = waiters[step.caller];

      if (waiter === undefined) {
        waiters.push(wait(outcome));
      } else {
        takeAt(waiter, step.does);
      }
    } else if (step.does === "the watch ends") {
      Deferred.doneUnsafe(finished, Effect.succeed(Exit.die(new Error("watcher close failed"))));
    } else {
      closeScope();
    }
    // oxlint-disable-next-line no-await-in-loop -- the steps are a sequence: each is taken once the hand-off is done with the one before
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }

  return { callers: waiters.map(({ given }) => given.ending), close: close.ending };
}

describe("hand-off model", { timeout: 20_000 }, () => {
  const edges = edgesOf(model);

  // Unit under test: the model, so the replay below holds the hand-off to a rule worth holding. Oracle: "The outcome has
  // one recipient", stated apart from the model's steps.
  it("gives the end to one recipient, whatever comes first", () => {
    for (const { steps, to } of edges) {
      const given = [...to.callers.map(({ is }) => is), to.close].filter((is) => is === "given the defect");
      const isOver = to.close === "given the defect" || to.close === "ended clean";
      expect(given.length, JSON.stringify(steps)).toBeLessThanOrEqual(1);
      expect(given.length, JSON.stringify(steps)).toBeGreaterThanOrEqual(isOver ? 1 : 0);
    }
  });

  // Unit under test: `handOff`, over every order of two callers' steps, the watch's end and the scope's close. Oracle:
  // the model above.
  it("is what `handOff` does at every step", async () => {
    const shown = await replay(edges, shownIn, run);

    // Each of the three the end can go to was given it by the real hand-off.
    const given = shown.map(({ callers }) => callers.indexOf("given the defect"));
    expect(new Set(given)).toEqual(new Set([-1, 0, 1]));
    expect(shown.some(({ close }) => close === "given the defect")).toBe(true);
  });
});
