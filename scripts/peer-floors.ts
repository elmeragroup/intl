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
 * 3. installs frozen from pnpm-floors-lock.yaml, or regenerates it with --refresh;
 * 4. verifies the direct and transitive resolutions and runs pnpm peers check.
 *
 * It runs no test itself: the workflow runs each gate as its own step, with Playwright set up between them, so a red
 * run names the gate, and the commands stay the ones the other jobs run.
 *
 * Steps 1 to 4's mechanics are `scripts/catalog-swap.ts`, which `scripts/effect-drift.ts` shares; the floors'
 * plan and report are this script's.
 */
import { copyFileSync } from "node:fs";
import process from "node:process";

import type { CatalogsJson, CatalogSwapError, Result, Swap } from "./catalog-swap.ts";
import {
  cleanCheckout,
  err,
  installSwaps,
  ok,
  readCatalogs,
  RELEASE_CATALOG,
  ROOT,
  run,
  SwapNotResolved,
  UnexpectedFile,
  WORKSPACE_FILE,
} from "./catalog-swap.ts";

/** The named catalog that holds the floors; no package takes it. */
const FLOORS = "floors";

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

const FLOOR_LOCK = "pnpm-floors-lock.yaml";
const LOCK = "pnpm-lock.yaml";

function copyLock(from: string, to: string): Result<void, UnexpectedFile> {
  try {
    copyFileSync(from, to);
    return ok(undefined);
  } catch (cause) {
    return err(new UnexpectedFile(from, String(cause)));
  }
}

// pnpm list includes intermediate dependencies on the path to each filtered package.
type Dependency = {
  readonly version?: string;
  readonly from?: string;
  readonly path?: string;
  readonly dependencies?: Readonly<Record<string, Dependency>>;
  readonly devDependencies?: Readonly<Record<string, Dependency>>;
  readonly optionalDependencies?: Readonly<Record<string, Dependency>>;
};

// pnpm can satisfy Vitest and react-dom's types from a newer copy even when every direct dependency is right.
async function checkGraph(swaps: ReadonlyArray<Swap>): Promise<Result<void, CatalogSwapError>> {
  const versions = new Map(swaps.map(({ name, version }) => [name, version]));
  const listing = await run(
    "pnpm",
    ["list", "--recursive", "--depth", "Infinity", "--json", ...versions.keys()],
    "capture"
  );
  if (listing._tag === "err") {
    return listing;
  }
  const misses = new Set<string>();
  try {
    // SAFETY: pnpm's JSON tree is only used to compare versions. Missing floor entries fail closed.
    const projects = JSON.parse(listing.value) as ReadonlyArray<Dependency>;
    const seen = new Set<string>();
    const visit = (parent: Dependency) => {
      for (const group of [parent.dependencies, parent.devDependencies, parent.optionalDependencies]) {
        for (const [key, child] of Object.entries(group ?? {})) {
          const name = child.from ?? key;
          // The root release engine owns a separate Effect version, outside the consumer peer range.
          if (parent.path === ROOT && (name === "effect" || name === "@elmeragroup/internal")) {
            continue;
          }
          const floor = versions.get(name);
          if (floor !== undefined) {
            seen.add(name);
            if (child.version !== floor) {
              misses.add(`${name}: expected ${floor}, found ${child.version ?? "no version"}`);
            }
          }
          visit(child);
        }
      }
    };
    projects.forEach((project) => visit(project));
    for (const name of versions.keys()) {
      if (!seen.has(name)) {
        misses.add(`${name}: missing from pnpm list`);
      }
    }
  } catch (cause) {
    return err(new UnexpectedFile("pnpm list", String(cause)));
  }
  return misses.size > 0 ? err(new SwapNotResolved([...misses])) : run("pnpm", ["peers", "check"], "stream");
}

async function main(installFlags: ReadonlyArray<string>): Promise<Result<void, CatalogSwapError>> {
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

  const refresh = installFlags.includes("--refresh");
  if (!refresh) {
    const staged = copyLock(FLOOR_LOCK, LOCK);
    if (staged._tag === "err") {
      return staged;
    }
  }
  // Vitest takes Vite as a peer. The trailing @ only converges compatible ranges, so pnpm peers check
  // still sees an incompatible requirement. react-dom types instead have a direct wildcard dependency.
  const overrides = Object.fromEntries(
    swaps.value
      .filter(({ name }) => name === "vite" || name === "@types/react")
      .map(({ name, version }) => [name === "vite" ? "vite@" : "@types/react-dom>@types/react", version])
  );
  const pinned = await run(
    "pnpm",
    ["config", "set", "--location=project", "--json", "overrides", JSON.stringify(overrides)],
    "stream"
  );
  if (pinned._tag === "err") {
    return pinned;
  }
  const installed = await installSwaps({
    catalogs: before.value,
    swaps: swaps.value,
    swapped: "floors'",
    noun: "floor",
    frozen: !refresh,
    installFlags: installFlags.filter((flag) => flag !== "--refresh"),
  });

  if (installed._tag === "err") {
    return installed;
  }

  const graph = await checkGraph(swaps.value);
  if (graph._tag === "err") {
    return graph;
  }
  process.stdout.write(
    `peer-floors: every package resolved its floor:\n${installed.value.map((line) => `  ${line}\n`).join("")}`
  );

  return refresh ? copyLock(LOCK, FLOOR_LOCK) : ok(undefined);
}

/** How this script names a failure: its own words for packages that missed a floor, the error's tag otherwise. */
function describe(error: CatalogSwapError): string {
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
