// Replays a model of a state machine against the real one. A model lists every state the machine can reach, one step at
// a time; each edge (a state and one step from it) is a sequence of steps the real machine must answer as the model does.
import { expect } from "vitest";

/**
 * A state machine, written apart from the code it describes. States with equal JSON are one state, explored once, along
 * the first steps that reach it. So put in the state whatever the code might wrongly remember, even if no step of the
 * model reads it.
 *
 * @template State - Everything a later step can depend on.
 * @template Step - One thing the machine's host or caller does.
 */
export type Model<State, Step> = {
  /** The state before any step. */
  readonly initial: State;
  /** The steps possible in a state; none ends the exploration there. */
  readonly steps: (state: State) => ReadonlyArray<Step>;
  /** The state one step leads to. */
  readonly next: (state: State, step: Step) => State;
};

/**
 * One step from a reachable state.
 *
 * @template State - The model's states.
 * @template Step - The model's steps.
 */
export type Edge<State, Step> = {
  /** A shortest sequence of steps from the initial state that ends with this one. */
  readonly steps: ReadonlyArray<Step>;
  readonly from: State;
  readonly to: State;
};

/**
 * Every edge of a model, breadth first: an edge comes after every edge its steps start with, and none before it is
 * longer.
 *
 * @param model - The model; its reachable states must be finite.
 * @returns The edges, each once.
 */
export function edgesOf<State, Step>(model: Model<State, Step>): ReadonlyArray<Edge<State, Step>> {
  const edges: Array<Edge<State, Step>> = [];
  const seen = new Set([JSON.stringify(model.initial)]);
  const reached: Array<{ readonly state: State; readonly steps: ReadonlyArray<Step> }> = [
    { state: model.initial, steps: [] },
  ];

  // The loop reaches the states it appends.
  for (const { state, steps } of reached) {
    for (const step of model.steps(state)) {
      const edge = { steps: [...steps, step], from: state, to: model.next(state, step) };
      const key = JSON.stringify(edge.to);
      edges.push(edge);

      if (!seen.has(key)) {
        seen.add(key);
        reached.push({ state: edge.to, steps: edge.steps });
      }
    }
  }

  return edges;
}

// How many machines run side by side, sharing the event loop's turns: one at a time, the turns are most of a replay.
const SIDE_BY_SIDE = 256;

/**
 * Run every edge's steps on a fresh real machine and compare what it shows with the model. The edges come shortest first
 * and are compared in that order, so the first that differs is a shortest failing sequence, and fails the test with its
 * steps.
 *
 * @param edges - The model's edges (`edgesOf`).
 * @param expected - What the machine shows in a state.
 * @param run - Takes the steps on a new machine, which shares nothing with the others, and resolves to what it then shows.
 * @returns What the real machine showed after each edge, in order.
 */
export async function replay<State, Step, Shown>(
  edges: ReadonlyArray<Edge<State, Step>>,
  expected: (state: State) => Shown,
  run: (steps: ReadonlyArray<Step>) => Promise<Shown>
): Promise<ReadonlyArray<Shown>> {
  const shown: Array<Shown> = [];

  for (let at = 0; at < edges.length; at += SIDE_BY_SIDE) {
    const batch = edges.slice(at, at + SIDE_BY_SIDE);
    // oxlint-disable-next-line no-await-in-loop -- a batch at a time, so a failing replay stops at the shortest sequences
    const actual = await Promise.all(batch.map(({ steps }) => run(steps)));

    for (const [index, { steps, to }] of batch.entries()) {
      const sequence = steps.map((step, nth) => `\n  ${nth + 1}. ${JSON.stringify(step)}`).join("");
      expect(actual[index], `the code differs from its model after${sequence}\n`).toEqual(expected(to));
    }

    shown.push(...actual);
  }

  return shown;
}
