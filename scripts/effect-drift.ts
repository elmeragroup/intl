/**
 * The effect drift probe, for `.github/workflows/effect-drift.yml`: `/effect` and `/ui` on the newest `effect` the
 * published package's peer range allows, which an app can install the day it clears the release age, while the
 * workspace pins one (#170).
 *
 *   node scripts/effect-drift.ts [--step-summary=<file>] [--outputs=<file>] [pnpm install flags]
 *
 * The install flags are CI's (`--no-runtime`); Actions passes `$GITHUB_STEP_SUMMARY` and `$GITHUB_OUTPUT` as the two
 * files.
 *
 * In order, each a step of the summary:
 *
 * 1. **Target.** Refuses a checkout with changes (it rewrites `pnpm-workspace.yaml` and `pnpm-lock.yaml` in place, as
 *    `scripts/peer-floors.ts` does; locally, run it in a scratch worktree), then selects the target from the registry's
 *    packuments (`scripts/effect-drift-target.ts` holds the rule), the peer range in `packages/intl/package.json`, the
 *    default catalog's pin and `minimumReleaseAge`. The target can equal the pin: the run is then the baseline, and the
 *    summary says "target = pin".
 * 2. **Build and pack.** Checks packages/intl's install holds the pinned effect and companions (a stale node_modules
 *    would bundle another), then builds `@elmeragroup/intl` and packs it once, on the frozen catalog, outside the
 *    checkout: the tools bundle effect, and the bundle must stay the pinned one, as it ships.
 * 3. **Swap and install.** Puts the target in place of `effect`, `@effect/platform-node-shared` and `@effect/vitest` in
 *    the default catalog (`catalog:release` untouched), installs with the lockfile unfrozen, and checks every workspace package
 *    that takes one resolved the target (`scripts/catalog-swap.ts`, the floors' mechanics).
 * 4. **Source tests.** `test/effect.test.ts` and `test/ui.test.ts` in packages/intl, by Vitest directly: no turbo, which
 *    would rebuild `dist` on the target.
 * 5. **Consumer declaration emit.** `test/public-surface.test.ts`'s consumer declaration-emit tests (by name, `a
 *    consumer's …`), against the frozen `dist`, with the target linked; the /ui case must be among them. Steps 4 and 5
 *    count only when Vitest's JSON report shows every selected test passed, none skipped or pending.
 * 6. **Effect consumer.** The packed package and `effect@<target>` installed from the registry in a directory of their
 *    own, with wrappers over `/effect` whose declarations must emit through public subpaths
 *    (`packages/intl-e2e/scripts/effect-drift-probe.ts effect-consumer`).
 * 7. **effect/ui fixture.** A copy of the fixture on the packed package, its `effect` linked to the target, built and
 *    served for `tests/ui.spec.ts` (`… effect-drift-probe.ts ui`).
 * 8. **Frozen build.** `dist` is still, byte for byte, the build of step 2 (also checked before each Vitest run).
 *
 * Every step runs through one runner: a thrown error is recorded as that step's failure, and every child process has a
 * bound (`TIMEOUTS`), past which it and every process it started are killed (`scripts/catalog-swap.ts`'s `run`), so a
 * hang fails its own step and leaves nothing running. After a timeout no further step runs. The scratch directories
 * (the tarball, Vitest's reports, the probes' consumers and fixture copy) are this process's, created before the first
 * step and removed after the last, so a probe killed at its bound leaks none.
 *
 * A step whose prerequisite failed does not run, and a step that did not run fails the run as surely as one that
 * failed: the job passes only when every step ran and passed. The summary goes to stdout and, in Actions, to the job
 * summary. The outputs file gets each value as soon as it is known, so a run cancelled mid-step still names it:
 * `target` and `pin` once selected (also when a companion or an undated release blocks the target), `active-step` as
 * each step starts, `failing-step` at the first failure, and at the end the first step that failed or did not run.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import type { CatalogSwapError, Result, RunError, Swap } from "./catalog-swap.ts";
import {
  cleanCheckout,
  DEFAULT_CATALOG,
  err,
  installSwaps,
  ok,
  readCatalogs,
  readManifest,
  QUICK_TIMEOUT_MS,
  ROOT,
  run,
  UnexpectedFile,
} from "./catalog-swap.ts";
import type { Packument, Target, TargetError, UnreadablePackument } from "./effect-drift-target.ts";
import { checkCandidate, COMPANIONS, parsePackument, selectCandidate } from "./effect-drift-target.ts";
import type { VitestReport, VitestSelection } from "./effect-drift-vitest.ts";
import { checkVitestReport, UI_EMIT_TEST } from "./effect-drift-vitest.ts";

const PACKAGE = join(ROOT, "packages/intl");
const E2E = join(ROOT, "packages/intl-e2e");
const SWAPPED = ["effect", ...COMPANIONS] as const;

const MINUTE = 60_000;

/**
 * Each child's bound, the registry's per request, each several times what it takes in a local run. In all at most 44
 * minutes: three registry requests (3), the build (6), the pack (1), the install (6), two Vitest runs (6), the Effect
 * consumer (5), the effect/ui fixture (8), and a minute for each of the nine settings and state commands
 * (`QUICK_TIMEOUT_MS`, 9). The workflow's step bound (47 minutes) sits above that, and its job bound above the step's
 * and setup's (.github/workflows/effect-drift.yml), so a hang fails the step that hung, by name, before either cancels.
 */
const TIMEOUTS = {
  registry: MINUTE,
  build: 6 * MINUTE,
  pack: MINUTE,
  install: 6 * MINUTE,
  vitest: 3 * MINUTE,
  effectConsumer: 5 * MINUTE,
  ui: 8 * MINUTE,
} as const;

/** The registry could not be reached, or answered with an error. */
class RegistryUnavailable extends Error {
  readonly _tag = "RegistryUnavailable" as const;
  readonly url: string;

  constructor(url: string, detail: string, cause?: unknown) {
    super(`GET ${url}: ${detail}`, { cause });
    this.url = url;
  }
}

/** The install, a test run or a probe did not show what the step requires. */
class ProbeFailed extends Error {
  readonly _tag = "ProbeFailed" as const;
}

/** A step threw instead of returning its result: a defect, still reported as that step's failure. */
class StepThrew extends Error {
  readonly _tag = "StepThrew" as const;

  constructor(cause: unknown) {
    super(`threw ${cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)}`, { cause });
  }
}

type DriftError =
  | CatalogSwapError
  | TargetError
  | UnreadablePackument
  | RegistryUnavailable
  | ProbeFailed
  | StepThrew;

/** The steps, in the order they run and the summary lists them. */
const STEPS = {
  target: "Select the target",
  pack: "Build and pack on the frozen catalog",
  install: "Swap the effect entries and install",
  source: "Source tests: effect.test.ts, ui.test.ts",
  emit: "Consumer declaration emit (public-surface.test.ts)",
  effectConsumer: "Effect consumer of the packed package",
  ui: "effect/ui fixture copy on the packed package",
  frozen: "The frozen build is unchanged",
} as const;

type StepId = keyof typeof STEPS;

/** A step's outcome once it ran; a step with none did not run. */
type Outcome =
  | { readonly _tag: "passed"; readonly detail: string }
  | { readonly _tag: "failed"; readonly error: DriftError };

/** A setting as pnpm reads it in the workspace. */
async function pnpmSetting(key: string): Promise<Result<string, RunError>> {
  const output = await run("pnpm", ["config", "get", key], "capture", QUICK_TIMEOUT_MS);

  return output._tag === "ok" ? ok(output.value.trim()) : output;
}

/** The registry's full packument for a package (`time` is only in the full document). */
async function fetchPackument(registry: string, name: string): Promise<Result<Packument, DriftError>> {
  const url = new URL(name.replace("/", "%2f"), registry.endsWith("/") ? registry : `${registry}/`).href;
  let text: string;

  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUTS.registry),
    });

    if (!response.ok) {
      return err(new RegistryUnavailable(url, `HTTP ${String(response.status)}`));
    }

    text = await response.text();
  } catch (cause) {
    return err(new RegistryUnavailable(url, String(cause), cause));
  }

  return parsePackument(name, text);
}

/** The target and the pin a report names. */
type TargetIdentity = Pick<Target, "version" | "pin">;

/**
 * Step 1: the target, from the peer range, the catalog's pins and the release age, and effect's registry metadata;
 * `record` gets it as soon as effect's own metadata gives it, before the companions' are fetched and checked, so a
 * companion's fetch error or blocker is reported against it.
 */
async function selectDriftTarget(
  record: (candidate: TargetIdentity) => void
): Promise<Result<Target, DriftError>> {
  const clean = await cleanCheckout();

  if (clean._tag === "err") {
    return clean;
  }

  const manifest = readManifest(join(PACKAGE, "package.json"));
  const catalogs = await readCatalogs();
  const age = await pnpmSetting("minimumReleaseAge");
  const registry = await pnpmSetting("registry");

  if (manifest._tag === "err") {
    return manifest;
  }
  if (catalogs._tag === "err") {
    return catalogs;
  }
  if (age._tag === "err") {
    return age;
  }
  if (registry._tag === "err") {
    return registry;
  }

  const range = manifest.value.peerDependencies?.effect;
  const catalog = catalogs.value[DEFAULT_CATALOG] ?? {};
  const pin = catalog.effect;

  if (range === undefined) {
    return err(new UnexpectedFile("packages/intl/package.json", "no `peerDependencies.effect`"));
  }
  if (pin === undefined) {
    return err(new UnexpectedFile("pnpm-workspace.yaml", "no `catalog.effect`"));
  }

  const offPin = COMPANIONS.filter((companion) => catalog[companion] !== pin);

  if (offPin.length > 0) {
    return err(
      new UnexpectedFile(
        "pnpm-workspace.yaml",
        `the catalog pins ${offPin.map((companion) => `${companion} ${String(catalog[companion])}`).join(", ")}, not effect's ${pin}: they move in lockstep`
      )
    );
  }
  if (!/^\d+$/u.test(age.value)) {
    return err(
      new UnexpectedFile("pnpm config get minimumReleaseAge", `not minutes: ${JSON.stringify(age.value)}`)
    );
  }

  const effect = await fetchPackument(registry.value, "effect");

  if (effect._tag === "err") {
    return effect;
  }

  const input = {
    range,
    pin,
    effect: effect.value,
    minimumReleaseAgeMinutes: Number(age.value),
    now: new Date(),
  };
  const candidate = selectCandidate(input);

  if (candidate._tag === "err") {
    return candidate;
  }

  // From here on, every failure is reported against this target and pin.
  record(candidate.value);
  const [platform, vitest] = await Promise.all([
    fetchPackument(registry.value, "@effect/platform-node-shared"),
    fetchPackument(registry.value, "@effect/vitest"),
  ]);

  if (platform._tag === "err") {
    return platform;
  }
  if (vitest._tag === "err") {
    return vitest;
  }

  return checkCandidate(
    candidate.value,
    { "@effect/platform-node-shared": platform.value, "@effect/vitest": vitest.value },
    input
  );
}

/**
 * A digest of every file under `dist`, by path and content, to prove no step rebuilt it. Directories are skipped by
 * their entries; a file that cannot be read fails it, naming the path.
 */
function distDigest(): Result<string, ProbeFailed> {
  const dist = join(PACKAGE, "dist");
  const hash = createHash("sha256");
  const files = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted();

  for (const path of files) {
    try {
      hash.update(`${path.slice(dist.length + 1)}\0`).update(readFileSync(path));
    } catch (cause) {
      return err(new ProbeFailed(`packages/intl/dist: ${path} cannot be read (${String(cause)})`));
    }
  }

  return ok(hash.digest("hex"));
}

/** The frozen build: the tarball, and the digest of the `dist` it was packed from. */
type FrozenBuild = { readonly tarball: string; readonly digest: string };

/**
 * Step 2: packages/intl's own install checked to hold the pinned effect and companions (the tools bundle what it holds;
 * a stale node_modules would bundle another), then the package built and packed on the frozen catalog, into a directory
 * outside the checkout.
 */
async function buildAndPack(packDir: string, pin: string): Promise<Result<FrozenBuild, DriftError>> {
  const offPin = SWAPPED.flatMap((name) => {
    const installed = readManifest(join(PACKAGE, "node_modules", name, "package.json"));
    const version = installed._tag === "ok" ? installed.value.version : undefined;

    return version === pin ? [] : [`${name} ${version ?? "missing"}`];
  });

  if (offPin.length > 0) {
    return err(
      new ProbeFailed(
        `packages/intl's install holds ${offPin.join(", ")}, not the pin ${pin}: install with the frozen lockfile first`
      )
    );
  }

  const built = await run(
    "pnpm",
    ["turbo", "run", "build", "--filter=@elmeragroup/intl"],
    "stream",
    TIMEOUTS.build
  );

  if (built._tag === "err") {
    return built;
  }

  const digest = distDigest();

  if (digest._tag === "err") {
    return digest;
  }
  const tarball = join(packDir, "intl.tgz");
  const packed = await run("pnpm", ["--dir", PACKAGE, "pack", "--out", tarball], "stream", TIMEOUTS.pack);

  return packed._tag === "err" ? packed : ok({ tarball, digest: digest.value });
}

/** Step 3: the target in place of the three default-catalog entries, installed unlocked, and resolved everywhere. */
async function swapAndInstall(
  target: string,
  installFlags: ReadonlyArray<string>
): Promise<Result<string, DriftError>> {
  const before = await readCatalogs();

  if (before._tag === "err") {
    return before;
  }

  const catalog = before.value[DEFAULT_CATALOG] ?? {};
  const swaps: Array<Swap> = [];

  for (const name of SWAPPED) {
    const from = catalog[name];

    if (from === undefined) {
      return err(new UnexpectedFile("pnpm-workspace.yaml", `no \`catalog.${name}\` to swap`));
    }

    swaps.push({ name, version: target, catalog: DEFAULT_CATALOG, from });
  }

  for (const { name, from } of swaps) {
    const change = from === target ? `${target}, already the target` : `${from} → ${target}`;
    process.stdout.write(`effect-drift: ${name}: ${change} (${DEFAULT_CATALOG} catalog)\n`);
  }

  const installed = await installSwaps({
    catalogs: before.value,
    swaps,
    swapped: "effect",
    noun: "target",
    installFlags,
    installTimeoutMs: TIMEOUTS.install,
  });

  return installed._tag === "err" ? installed : ok(installed.value.join("; "));
}

/**
 * Vitest run directly in packages/intl on the given files, its JSON report read back: every test the selection names
 * (`checkVitestReport`). `dist` must still be step 2's.
 */
async function runVitest(
  files: ReadonlyArray<string>,
  selection: VitestSelection,
  digest: string,
  scratch: string
): Promise<Result<string, DriftError>> {
  const frozen = frozenBuild(digest);

  if (frozen._tag === "err") {
    return frozen;
  }

  const report = join(mkdtempSync(join(scratch, "vitest-")), "report.json");
  const tested = await run(
    "pnpm",
    [
      "--dir",
      PACKAGE,
      "exec",
      "vitest",
      "run",
      "--project",
      "runtime",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${report}`,
      ...(selection.pattern === undefined ? [] : ["--testNamePattern", selection.pattern.source]),
      ...files,
    ],
    "stream",
    TIMEOUTS.vitest
  );

  if (tested._tag === "err") {
    return tested;
  }

  let json: VitestReport;

  try {
    // SAFETY: Vitest's JSON reporter's output; a field it lacks reads as absent and fails the checks below.
    json = JSON.parse(readFileSync(report, "utf8")) as VitestReport;
  } catch (cause) {
    return err(new ProbeFailed(`Vitest wrote no readable report (${String(cause)})`));
  }

  const { passed, problems } = checkVitestReport(files, selection, json);

  return problems.length > 0
    ? err(new ProbeFailed(problems.join("\n")))
    : ok(`${String(passed)} tests passed`);
}

/** Where a probe makes its directories: one outside the workspace, one in packages/intl-e2e's .cache (gitignored). */
type ProbeScratch = { readonly outside: string; readonly cache: string };

/**
 * A consumer probe, `packages/intl-e2e/scripts/effect-drift-probe.ts <probe>`, as its own process, its directories
 * made in this process's scratch directories so that a probe killed at its bound leaks none.
 */
async function consumerProbe(
  probe: "effect-consumer" | "ui",
  tarball: string,
  target: string,
  scratch: ProbeScratch,
  timeoutMs: number
): Promise<Result<string, DriftError>> {
  const probed = await run(
    process.execPath,
    [join(E2E, "scripts/effect-drift-probe.ts"), probe, tarball, target, scratch.outside, scratch.cache],
    "stream",
    timeoutMs
  );

  return probed._tag === "err" ? probed : ok(`ran on effect ${target}`);
}

/** Step 8 (and before each Vitest run): `dist` is still the build step 2 packed, every file readable. */
function frozenBuild(digest: string): Result<string, ProbeFailed> {
  const now = distDigest();

  if (now._tag === "err") {
    return now;
  }

  return now.value === digest
    ? ok("dist is byte for byte the packed build")
    : err(new ProbeFailed("packages/intl/dist changed after step 2: a step rebuilt it on the target"));
}

/** A step's line in the summary: a step that never ran is reported as such, with why, and fails the run. */
function summaryLine(name: string, outcome: Outcome | undefined, notRun: string): string {
  if (outcome === undefined) {
    return `| ${name} | **not run** | ${notRun} |`;
  }

  return outcome._tag === "passed"
    ? `| ${name} | passed | ${outcome.detail} |`
    : `| ${name} | **failed** | ${outcome.error._tag}: ${outcome.error.message.split("\n")[0] ?? ""} |`;
}

/** The target as the summary heads it. */
function describeTarget({ version, pin }: TargetIdentity): string {
  return version === pin ? `effect ${version} (target = pin)` : `effect ${version} (pin ${pin})`;
}

/** Where Actions reads a job summary and step outputs (`$GITHUB_STEP_SUMMARY`, `$GITHUB_OUTPUT`), when given. */
type Reports = { readonly stepSummary: string | undefined; readonly outputs: string | undefined };

/** The command line, parsed. */
type Arguments = { readonly reports: Reports; readonly installFlags: ReadonlyArray<string> };

/** The command line: `--step-summary=<file>` and `--outputs=<file>`, then the install flags. */
function parseArguments(args: ReadonlyArray<string>): Arguments {
  const value = (option: string) =>
    args.find((arg) => arg.startsWith(`--${option}=`))?.slice(option.length + 3);

  return {
    reports: { stepSummary: value("step-summary"), outputs: value("outputs") },
    installFlags: args.filter((arg) => !arg.startsWith("--step-summary=") && !arg.startsWith("--outputs=")),
  };
}

async function main({ reports, installFlags }: Arguments): Promise<boolean> {
  const outcomes = new Map<StepId, Outcome>();
  const output = (lines: string) => {
    if (reports.outputs !== undefined) {
      appendFileSync(reports.outputs, lines);
    }
  };
  let timedOut: StepId | undefined;
  // The one runner every step goes through: it names the step in the outputs as it starts, records a returned failure
  // or a thrown error as the step's failure (the first one in the outputs at once), and hands the step's value on to the
  // steps that need it. After a timeout it runs nothing more.
  const step = async <T>(
    id: StepId,
    body: () => Result<T, DriftError> | Promise<Result<T, DriftError>>,
    detail: (value: T) => string
  ): Promise<T | undefined> => {
    if (timedOut !== undefined) {
      return undefined;
    }

    output(`active-step=${STEPS[id]}\n`);
    let result: Result<T, DriftError>;

    try {
      result = await body();
    } catch (cause) {
      result = err(new StepThrew(cause));
    }

    if (result._tag === "err") {
      if (![...outcomes.values()].some(({ _tag }) => _tag === "failed")) {
        output(`failing-step=${STEPS[id]}\n`);
      }

      outcomes.set(id, { _tag: "failed", error: result.error });
      timedOut = result.error._tag === "CommandTimedOut" ? id : undefined;
      process.stdout.write(
        `::error::effect-drift: ${STEPS[id]}: ${result.error._tag}: ${result.error.message}\n`
      );

      return undefined;
    }

    outcomes.set(id, { _tag: "passed", detail: detail(result.value) });

    return result.value;
  };
  const cacheParent = join(E2E, ".cache");
  mkdirSync(cacheParent, { recursive: true });
  const scratch: ProbeScratch = {
    outside: mkdtempSync(join(tmpdir(), "intl-drift-")),
    cache: mkdtempSync(join(cacheParent, "drift-")),
  };
  const removeScratch = () => {
    rmSync(scratch.outside, { recursive: true, force: true });
    rmSync(scratch.cache, { recursive: true, force: true });
  };
  // A signal ends this process through process.exit (catalog-swap.ts), which skips the finally below.
  process.once("exit", removeScratch);
  let target: TargetIdentity | undefined;

  try {
    const selected = await step(
      "target",
      () =>
        selectDriftTarget((candidate) => {
          target = candidate;
          output(`target=${candidate.version}\npin=${candidate.pin}\n`);
        }),
      (chosen) =>
        [
          describeTarget(chosen),
          ...(chosen.tooYoung.length > 0
            ? [`younger than the release age: ${chosen.tooYoung.join(", ")}`]
            : []),
        ].join("; ")
    );
    if (selected !== undefined) {
      const { version, pin } = selected;
      const frozen = await step(
        "pack",
        () => buildAndPack(scratch.outside, pin),
        () => "built and packed once"
      );
      const installed =
        frozen === undefined
          ? undefined
          : await step(
              "install",
              () => swapAndInstall(version, installFlags),
              (resolved) => resolved
            );

      if (frozen !== undefined && installed !== undefined) {
        await step(
          "source",
          () =>
            runVitest(
              ["test/effect.test.ts", "test/ui.test.ts"],
              { required: [] },
              frozen.digest,
              scratch.outside
            ),
          (detail) => detail
        );
        await step(
          "emit",
          () =>
            runVitest(
              ["test/public-surface.test.ts"],
              { pattern: /^a consumer's /u, required: [UI_EMIT_TEST] },
              frozen.digest,
              scratch.outside
            ),
          (detail) => detail
        );
      }
      if (frozen !== undefined) {
        await step(
          "effectConsumer",
          () => consumerProbe("effect-consumer", frozen.tarball, version, scratch, TIMEOUTS.effectConsumer),
          (detail) => detail
        );
      }
      if (frozen !== undefined && installed !== undefined) {
        await step(
          "ui",
          () => consumerProbe("ui", frozen.tarball, version, scratch, TIMEOUTS.ui),
          (detail) => detail
        );
      }
      if (frozen !== undefined) {
        await step(
          "frozen",
          () => frozenBuild(frozen.digest),
          (detail) => detail
        );
      }
    }
  } finally {
    removeScratch();
  }

  const ids = Object.keys(STEPS).filter((id): id is StepId => Object.hasOwn(STEPS, id));
  const failing = ids.filter((id) => outcomes.get(id)?._tag !== "passed").map((id) => STEPS[id]);
  const notRun = timedOut === undefined ? "a step it needs failed" : `${STEPS[timedOut]} timed out`;
  const heading =
    target === undefined ? "no target" : `${describeTarget(target)}${selectedTag(outcomes.get("target"))}`;
  const summary = [
    `## Effect drift: ${heading}`,
    "",
    failing.length === 0 ? "Every step ran and passed." : `Failing or not run: ${failing.join("; ")}.`,
    "",
    "| Step | Outcome | Detail |",
    "| --- | --- | --- |",
    ...ids.map((id) => summaryLine(STEPS[id], outcomes.get(id), notRun)),
    "",
  ].join("\n");

  process.stdout.write(`\n${summary}`);

  if (reports.stepSummary !== undefined) {
    appendFileSync(reports.stepSummary, summary);
  }

  output(`failing-step=${failing[0] ?? ""}\n`);

  return failing.length === 0;
}

/** How the heading marks a target the selection found but could not test. */
function selectedTag(outcome: Outcome | undefined): string {
  return outcome?._tag === "failed" ? `, blocked: ${outcome.error._tag}` : "";
}

if (!(await main(parseArguments(process.argv.slice(2))))) {
  process.exitCode = 1;
}
