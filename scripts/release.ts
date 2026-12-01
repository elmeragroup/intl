/**
 * Releases `@elmeragroup/intl` through the shared engine, `@elmeragroup/internal/release`, which owns eligibility,
 * version allocation, records, archive verification and promotion (CONTRIBUTING.md, Releases):
 *
 *   pnpm release check-pr            # Merge, on the Version Packages PR: is it a complete stable release PR?
 *   pnpm release publish <commit>    # Publish Release, on a checked push to main: canary or stable, or nothing
 *
 * The pack adapter (release-pack.ts) is loaded only by `publish`, so `check-pr` builds nothing.
 */
import * as Effect from "effect/Effect";
import { resolve } from "node:path";

import {
  checkReleasePr,
  ReleaseError,
  releaseCheckedCommit,
  resolveReleasePackage,
} from "@elmeragroup/internal/release";
import type { PackAndVerify, ReleasePackage } from "@elmeragroup/internal/release";

/** A parsed command line. */
export type ReleaseCommand =
  | { readonly mode: "check-pr" }
  | { readonly mode: "publish"; readonly commit: string };

/** What the CLI prints for a command line it does not take. */
export const USAGE = "Usage: pnpm release check-pr | publish <commit>";

/**
 * Parses the CLI's arguments.
 *
 * @param argv - The arguments after the script.
 * @returns The command.
 * @throws Error - with {@link USAGE} for any other command line.
 */
export function parseReleaseCommand(argv: ReadonlyArray<string>): ReleaseCommand {
  const [mode, commit] = argv;

  if (mode === "check-pr" && argv.length === 1) {
    return { mode };
  }

  if (mode === "publish" && argv.length === 2 && commit !== undefined && commit.length > 0) {
    return { mode, commit };
  }

  throw new Error(USAGE);
}

/** The one published package, resolved by the engine. */
function releasePackage(): ReleasePackage {
  const checkoutRoot = resolve(import.meta.dirname, "..");

  return resolveReleasePackage(checkoutRoot, resolve(checkoutRoot, "packages/intl"), "@elmeragroup/intl");
}

/** The pack adapter, loaded only by `publish`. */
function loadPackAdapter(): Effect.Effect<PackAndVerify, ReleaseError> {
  return Effect.tryPromise({
    try: () => import("./release-pack.ts").then(({ pack }) => ({ pack })),
    catch: (cause) => new ReleaseError({ message: "Could not load the release-pack adapter", cause }),
  });
}

function run(command: ReleaseCommand, pkg: ReleasePackage): Effect.Effect<void, ReleaseError> {
  switch (command.mode) {
    case "check-pr":
      return checkReleasePr(pkg);
    case "publish":
      return Effect.gen(function* () {
        const adapter = yield* loadPackAdapter();

        return yield* releaseCheckedCommit(pkg, adapter, command.commit);
      });
  }
}

if (import.meta.main) {
  await Effect.runPromise(run(parseReleaseCommand(process.argv.slice(2)), releasePackage()));
}
