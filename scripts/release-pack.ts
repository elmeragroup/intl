/**
 * The release engine's pack seam for `@elmeragroup/intl` (`PackAndVerify` in `@elmeragroup/internal/release`): stamps
 * the release identity into the package's manifest, builds, packs once, smoke-checks those exact bytes
 * (release-smoke.ts) and returns them. The engine has checked for a clean tree before it calls `pack`; the manifest goes
 * back to its committed bytes whatever happens.
 */
import * as Schema from "effect/Schema";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { smokeCheckArchive } from "./release-smoke.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PACKAGE_DIRECTORY = join(ROOT, "packages/intl");
const MANIFEST = join(PACKAGE_DIRECTORY, "package.json");
/** The committed manifest, every field kept as it is. */
const Manifest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

/** Ignored by git (`.cache/`), so the engine's clean-tree check and a rerun never see it. */
const PACK_DIRECTORY = join(PACKAGE_DIRECTORY, ".cache/release");

/**
 * Environment variables that hold publish credentials in the publish step: the GitHub token the engine uses, and the
 * OIDC request pair that the job's `id-token: write` grant adds. npm exchanges that pair for its publish token, so the
 * step holds no npm token.
 */
const RELEASE_CREDENTIAL_ENV = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
] as const;

/**
 * The release identity the engine passes: structurally its `ReleaseIntent`, which this module does not import so it
 * stays free of the engine's Effect types.
 */
export type PackIntent = {
  /** The version to publish, `x.y.z` or `x.y.z-canary.<n>`. */
  readonly version: string;
  /** The full SHA of the checked commit. */
  readonly commit: string;
  /** The channel the engine promotes the version to. */
  readonly channel: "canary" | "stable";
};

/**
 * Runs `work` with the publish credentials removed from `process.env`, then restores them, also when `work` throws.
 * Child processes spawned inside inherit the reduced environment.
 *
 * Defense in depth, not isolation: on Linux a same-user child can still read the initial environment of any ancestor
 * process from `/proc/<pid>/environ`. Full isolation needs a publish job that never builds (CONTRIBUTING.md, Releases).
 */
function withoutReleaseCredentials<T>(work: () => T): T {
  const saved = new Map<string, string>();

  for (const name of RELEASE_CREDENTIAL_ENV) {
    const value = process.env[name];

    if (value !== undefined) {
      saved.set(name, value);
      Reflect.deleteProperty(process.env, name);
    }
  }

  try {
    return work();
  } finally {
    for (const [name, value] of saved) {
      process.env[name] = value;
    }
  }
}

/** Runs a command with its output in the log; a non-zero exit throws, which fails the release before any upload. */
function run(command: string, args: ReadonlyArray<string>, cwd: string): void {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

/** The manifest with the release identity: the engine reads `version` and `elmeraRelease` back from the archive. */
function stampedManifest(committed: string, intent: PackIntent): string {
  const manifest = Schema.decodeSync(Manifest)(committed);
  const elmeraRelease = { commit: intent.commit, channel: intent.channel };

  return `${JSON.stringify({ ...manifest, version: intent.version, elmeraRelease }, null, 2)}\n`;
}

/**
 * Stamps, builds, packs and smoke-checks the package, and returns the archive's bytes. The build, pack and checks run
 * dependency code, so they run without the publish credentials; the engine captured its GitHub token before calling
 * this, and npm requests its OIDC token only after it returns.
 *
 * @param intent - The release the engine planned.
 * @returns The bytes of the checked archive.
 * @throws Error - when a step fails: the engine's pack seam is synchronous and records nothing it did not get bytes for.
 */
export function pack(intent: PackIntent): Uint8Array {
  const committed = readFileSync(MANIFEST);

  return withoutReleaseCredentials(() => {
    try {
      writeFileSync(MANIFEST, stampedManifest(committed.toString("utf8"), intent));
      run("pnpm", ["--filter", "@elmeragroup/intl", "run", "build"], ROOT);
      rmSync(PACK_DIRECTORY, { recursive: true, force: true });
      mkdirSync(PACK_DIRECTORY, { recursive: true });
      const tarball = join(PACK_DIRECTORY, "intl.tgz");
      run("pnpm", ["pack", "--out", tarball], PACKAGE_DIRECTORY);
      smokeCheckArchive(tarball, { root: ROOT });

      return readFileSync(tarball);
    } finally {
      writeFileSync(MANIFEST, committed);
    }
  });
}
