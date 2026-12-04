/**
 * Installs the workspace on the lowest version of each peer the published package declares, for merge.yml's floors
 * job, which then runs the packages' and the effect example's unit tests and the fixture e2e on that install:
 *
 *   node scripts/peer-floors.ts [pnpm install flags]   # e.g. --no-runtime, as CI's installs pass it
 *
 * `pnpm-workspace.yaml`'s `floors` catalog names each version (the peers' floors and the companions that move with
 * them). The script, in order:
 *
 * 1. refuses a checkout with uncommitted changes, since it rewrites `pnpm-workspace.yaml` and `pnpm-lock.yaml` in
 *    place (locally, run it in a scratch worktree; `git checkout -- pnpm-workspace.yaml pnpm-lock.yaml` then
 *    `pnpm install --frozen-lockfile` undoes it, putting `node_modules` back on the catalog);
 * 2. reads the catalogs as pnpm parses them, puts each floors version in place of the same entry in the one other
 *    catalog that has it, the release scripts' own catalog aside (so every package that takes that entry takes the
 *    floor), writes them back with
 *    `pnpm config set --location=project --json`, so pnpm alone reads and writes the YAML, then parses the file again
 *    and refuses to install unless exactly those entries changed (pnpm keeps the file's comments today; one it drops in
 *    CI's throwaway checkout would not matter);
 * 3. runs `pnpm install --no-frozen-lockfile` with the flags given;
 * 4. checks that each workspace package taking a floors entry resolved exactly that version, and prints them. It reads
 *    each package's direct copy (`<package>/node_modules/<name>`) only: a second copy nested deeper in the tree, one a
 *    dependency brought in on another version, is not seen.
 *
 * What it leaves open is #112: no type-check against the floors' declarations (`@types/react` stays at the catalog's),
 * no peer check of the whole tree (`pnpm peers check`) beyond the direct copies above, and an unlocked install.
 *
 * It runs no test itself: the workflow runs each gate as its own step, with Playwright set up between them, so a red
 * run names the gate, and the commands stay the ones the other jobs run.
 *
 * Steps 1 to 4's mechanics are `scripts/catalog-swap.ts`, which `scripts/effect-drift.ts` shares; the floors'
 * plan and report are this script's.
 */
import process from "node:process";

import type { CatalogsJson, DirtyCheckout, Result, RunError, Swap, SwapNotResolved } from "./catalog-swap.ts";
import {
  cleanCheckout,
  err,
  installSwaps,
  ok,
  readCatalogs,
  RELEASE_CATALOG,
  UnexpectedFile,
  WORKSPACE_FILE,
} from "./catalog-swap.ts";

/** The named catalog that holds the floors; no package takes it. */
const FLOORS = "floors";

type FloorsError = RunError | UnexpectedFile | DirtyCheckout | SwapNotResolved;

/** Each floors entry against the one other catalog entry it replaces, the release scripts' own catalog aside. */
function planSwaps(catalogs: CatalogsJson): Result<ReadonlyArray<Swap>, UnexpectedFile> {
  const floors = Object.entries(catalogs[FLOORS] ?? {});

  if (floors.length === 0) {
    return err(new UnexpectedFile(WORKSPACE_FILE, `no \`catalogs.${FLOORS}\` entries`));
  }

  const swaps: Array<Swap> = [];

  for (const [name, floor] of floors) {
    const targets = Object.entries(catalogs).flatMap(([catalog, entries]) => {
      const from = entries[name];

      return catalog === FLOORS || catalog === RELEASE_CATALOG || from === undefined
        ? []
        : [{ name, version: floor, catalog, from }];
    });
    const [target] = targets;

    if (target === undefined || targets.length > 1) {
      return err(
        new UnexpectedFile(
          WORKSPACE_FILE,
          `the floors entry ${name} names ${targets.length} catalog entries; it replaces exactly one`
        )
      );
    }

    swaps.push(target);
  }

  return ok(swaps);
}

async function main(installFlags: ReadonlyArray<string>): Promise<Result<void, FloorsError>> {
  const clean = await cleanCheckout();

  if (clean._tag === "err") {
    return clean;
  }

  const before = await readCatalogs();

  if (before._tag === "err") {
    return before;
  }

  const swaps = planSwaps(before.value);

  if (swaps._tag === "err") {
    return swaps;
  }

  process.stdout.write(`peer-floors: rewriting ${WORKSPACE_FILE} and pnpm-lock.yaml in place:\n`);

  for (const { name, version: floor, catalog, from } of swaps.value) {
    const change = from === floor ? `${floor}, already the floor` : `${from} → ${floor}`;
    process.stdout.write(`  ${name}: ${change} (${catalog} catalog)\n`);
  }

  const installed = await installSwaps({
    catalogs: before.value,
    swaps: swaps.value,
    swapped: "floors'",
    noun: "floor",
    installFlags,
  });

  if (installed._tag === "err") {
    return installed;
  }

  process.stdout.write(
    `peer-floors: every package resolved its floor:\n${installed.value.map((line) => `  ${line}\n`).join("")}`
  );

  return ok(undefined);
}

/** How this script names a failure: its own words for packages that missed a floor, the error's tag otherwise. */
function describe(error: FloorsError): string {
  return error._tag === "SwapNotResolved"
    ? `FloorNotResolved: the install did not resolve every floor:\n${error.misses.join("\n")}`
    : `${error._tag}: ${error.message}`;
}

const outcome = await main(process.argv.slice(2));

if (outcome._tag === "err") {
  // The ::error:: workflow command turns the reason into an annotation on the Actions run; in a terminal it is a
  // harmless prefix.
  process.stdout.write(`::error::peer-floors: ${describe(outcome.error)}\n`);
  process.exitCode = 1;
}
