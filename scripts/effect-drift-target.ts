/**
 * Which `effect` the drift job (`scripts/effect-drift.ts`) tests: the newest release the published package's peer
 * range allows that an app installing under the workspace's `minimumReleaseAge` would get, with its two companions
 * (`@effect/platform-node-shared`, `@effect/vitest`) released at the same version and as old. It does no I/O of its
 * own: the registry's documents come from the fetch it is given, and the clock and the settings as arguments.
 *
 * The rule, in order:
 *
 * - The peer range is `^F` or `>=F <N.0.0`, read exactly as the manifest test reads it (CONTRIBUTING.md, Peer ranges);
 *   any other shape is refused, not guessed at.
 * - A candidate is an exact release (no prerelease, no build metadata) the packument publishes, inside the range,
 *   newer than the catalog's pin, and published at least `minimumReleaseAge` minutes before `now`.
 * - The target is the newest candidate, or the pin when there is none. The pin is always eligible: the workspace
 *   installs it already (under the exact `minimumReleaseAgeExclude` entries a fresh pin carries for its first three
 *   days), so the run on it is the baseline, reported as "target = pin".
 * - A published release in range and newer than that target whose publish time is missing or no date fails the
 *   selection, naming it: its age cannot be told, and leaving it out could report an older target as current.
 * - A target newer than the pin needs both companions published at that version, dated, and as old as the age
 *   requires; otherwise the selection fails naming which one, rather than falling back to an older effect the job would
 *   then report as current. The companions' documents are fetched only then: the baseline installs the pins the
 *   workspace already holds, so a companion the registry cannot serve does not block it.
 * - The target and the pin go to the caller's `record` as soon as effect's own document gives them, before anything
 *   can block the target (`TargetBlocked`), so the job's report names both however the selection ends.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Result } from "./catalog-swap.ts";

/** The companions released with `effect`, which move with it. */
export const COMPANIONS = ["@effect/platform-node-shared", "@effect/vitest"] as const;

/** A companion's package name. */
export type Companion = (typeof COMPANIONS)[number];

/** An exact release version, `major.minor.patch`, without prerelease or build metadata. */
export type Release = {
  /** The major version. */
  readonly major: number;
  /** The minor version. */
  readonly minor: number;
  /** The patch version. */
  readonly patch: number;
  /** The version as written, `4.2.0`. */
  readonly text: string;
};

/** A peer range of one of the two allowed shapes, as the versions it admits. */
export type PeerRange = {
  /** The lowest version admitted. */
  readonly floor: Release;
  /** The first version above the range (exclusive). */
  readonly ceiling: Release;
  /** The range as written. */
  readonly text: string;
};

/** A package's releases as the registry publishes them: each version it still serves, by whether its time is known. */
export type Packument = {
  /** Version → publish time, in milliseconds since the epoch, for each version whose time is a date. */
  readonly published: ReadonlyMap<string, number>;
  /** Each version the registry serves whose time is missing or no date. */
  readonly undated: ReadonlySet<string>;
};

/** A registry response that is no full packument (the abbreviated install document has no `time`). */
export class UnreadablePackument extends Error {
  /** The error's tag. */
  readonly _tag = "UnreadablePackument" as const;
  /** The package whose document it is. */
  readonly name: string;

  constructor(name: string, detail: string) {
    super(`the registry's document for ${name} is no full packument: ${detail}`);
    this.name = name;
  }
}

/** The peer range has a shape the drift job does not read. */
export class UnsupportedPeerRange extends Error {
  /** The error's tag. */
  readonly _tag = "UnsupportedPeerRange" as const;
  /** The range as written. */
  readonly range: string;

  constructor(range: string) {
    super(
      `the peer range ${JSON.stringify(range)} is neither ^F nor >=F <N.0.0 (CONTRIBUTING.md, Peer ranges)`
    );
    this.range = range;
  }
}

/** The catalog's pin is no exact release, or lies outside the peer range. */
export class PinOutsideRange extends Error {
  /** The error's tag. */
  readonly _tag = "PinOutsideRange" as const;
  /** The pin as the catalog writes it. */
  readonly pin: string;

  constructor(pin: string, range: string) {
    super(`the catalog's effect ${pin} is not an exact release inside the peer range ${range}`);
    this.pin = pin;
  }
}

/** A companion has no release at the target version. */
export class CompanionMissing extends Error {
  /** The error's tag. */
  readonly _tag = "CompanionMissing" as const;
  /** The companion. */
  readonly companion: Companion;
  /** The target version it lacks. */
  readonly version: string;

  constructor(companion: Companion, version: string) {
    super(`effect ${version} is the newest the range allows, but ${companion} has no ${version} release`);
    this.companion = companion;
    this.version = version;
  }
}

/** A companion's release at the target version is younger than the release age. */
export class CompanionTooYoung extends Error {
  /** The error's tag. */
  readonly _tag = "CompanionTooYoung" as const;
  /** The companion. */
  readonly companion: Companion;
  /** The target version. */
  readonly version: string;
  /** When the companion's release was published. */
  readonly publishedAt: string;

  constructor(companion: Companion, version: string, publishedAt: string) {
    super(
      `effect ${version} is the newest the range allows, but ${companion}@${version}, published ${publishedAt}, has not cleared minimumReleaseAge`
    );
    this.companion = companion;
    this.version = version;
    this.publishedAt = publishedAt;
  }
}

/** A published release that could change the target has no publish time the selection can read. */
export class UndatedRelease extends Error {
  /** The error's tag. */
  readonly _tag = "UndatedRelease" as const;
  /** The package whose releases they are. */
  readonly name: string;
  /** The undated releases. */
  readonly releases: ReadonlyArray<string>;
  /** The target the dated releases give. */
  readonly version: string;

  constructor(name: string, releases: ReadonlyArray<string>, version: string) {
    super(
      `${name} ${releases.join(", ")}: no readable publish time, so its release age cannot be told against the target ${version}`
    );
    this.name = name;
    this.releases = releases;
    this.version = version;
  }
}

/** A failure once the target is known (and recorded with the pin): why it cannot be tested. */
export type TargetBlocked = CompanionMissing | CompanionTooYoung | UndatedRelease;

/** Why no target could be selected. */
export type TargetError = UnsupportedPeerRange | PinOutsideRange | TargetBlocked;

/** The selected target. */
export type Target = {
  /** The `effect` version to test, and the companions' with it. */
  readonly version: string;
  /** The catalog's pin. */
  readonly pin: string;
  /** Newer releases in range that have not cleared the release age yet, oldest first. */
  readonly tooYoung: ReadonlyArray<string>;
};

/** The target and the pin a report names. */
export type TargetIdentity = Pick<Target, "version" | "pin">;

const EXACT_RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

/**
 * Parses an exact release version.
 *
 * @param text - A version, such as `4.2.0`.
 * @returns The release, or `undefined` for anything else (a prerelease, build metadata, a range).
 */
export function parseRelease(text: string): Release | undefined {
  const match = EXACT_RELEASE.exec(text);

  if (match === null) {
    return undefined;
  }

  const [, major = "", minor = "", patch = ""] = match;

  return { major: Number(major), minor: Number(minor), patch: Number(patch), text };
}

/**
 * The fields of a full packument the selection reads: `versions` and `time`, each a JSON object (an array's indices
 * would otherwise pass for versions, and a `null` for none). Each time is read on its own (`decodeTime`).
 */
const PackumentDocument = Schema.fromJsonString(
  Schema.Struct({
    versions: Schema.Record(Schema.String, Schema.Unknown),
    time: Schema.Record(Schema.String, Schema.Unknown),
  })
);

const decodePackument = Schema.decodeUnknownOption(PackumentDocument);
const decodeTime = Schema.decodeUnknownOption(Schema.String);

/**
 * Parses the registry's full packument (`GET <registry>/<name>`, not the abbreviated install document): each version in
 * `versions` with its time in `time`. Anything else (unreadable JSON, a `null` or an array body, a `versions` or `time`
 * that is no JSON object) is refused. A version `time` lists but `versions` does not was unpublished, and is left out;
 * one `versions` lists whose time is missing, no string or no date is kept as undated, for the selection to refuse when
 * it could change the target.
 *
 * @param name - The package, for the error.
 * @param text - The response body.
 * @returns The published versions and their times, or `UnreadablePackument`.
 */
export function parsePackument(name: string, text: string): Result<Packument, UnreadablePackument> {
  const document = decodePackument(text);

  if (Option.isNone(document)) {
    return {
      _tag: "err",
      error: new UnreadablePackument(name, "no JSON object with a `versions` object and a `time` object"),
    };
  }

  const { versions, time } = document.value;
  const published = new Map<string, number>();
  const undated = new Set<string>();

  for (const version of Object.keys(versions)) {
    const stamp = decodeTime(time[version]);
    const at = Option.isSome(stamp) ? Date.parse(stamp.value) : Number.NaN;

    if (Number.isNaN(at)) {
      undated.add(version);
    } else {
      published.set(version, at);
    }
  }

  return { _tag: "ok", value: { published, undated } };
}

/** Orders two releases by precedence. */
function compareReleases(left: Release, right: Release): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

/**
 * Parses a peer range of the two shapes the manifest test allows, exactly as that test's own `parsePeerRange`
 * (tooling/lint/test/workspace.test.ts, the rule's owner) reads one, mirrored rather than imported across the tooling
 * boundary: `^F` with F's major at least 1, admitting up to the next major; or `>=F <N.0.0` with N above F's major. A
 * range that test refuses (`^0.x`, a ceiling with a minor or patch, a prerelease floor) is refused here too; change
 * both together.
 *
 * @param text - The range from `peerDependencies`.
 * @returns The versions it admits, or `UnsupportedPeerRange`.
 */
export function parsePeerRange(text: string): Result<PeerRange, UnsupportedPeerRange> {
  const bounded = /^>=(\d+)\.(\d+)\.(\d+) <(\d+)\.0\.0$/u.exec(text);
  const caret = /^\^(\d+)\.(\d+)\.(\d+)$/u.exec(text);
  const [, major = "", minor = "", patch = ""] = caret ?? bounded ?? [];
  const floor: Release = {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    text: `${major}.${minor}.${patch}`,
  };
  const ceilingMajor = bounded === null ? floor.major + 1 : Number(bounded[4]);

  return (caret !== null || bounded !== null) && floor.major >= 1 && ceilingMajor > floor.major
    ? {
        _tag: "ok",
        value: {
          floor,
          ceiling: { major: ceilingMajor, minor: 0, patch: 0, text: `${ceilingMajor}.0.0` },
          text,
        },
      }
    : { _tag: "err", error: new UnsupportedPeerRange(text) };
}

/** Whether a version is inside a range. */
function inRange(version: Release, range: PeerRange): boolean {
  return compareReleases(version, range.floor) >= 0 && compareReleases(version, range.ceiling) < 0;
}

/** What the selection reads besides the registry. */
export type SelectionInput = {
  /** The published package's `peerDependencies.effect`. */
  readonly range: string;
  /** The default catalog's `effect`. */
  readonly pin: string;
  /** The workspace's `minimumReleaseAge`, in minutes. */
  readonly minimumReleaseAgeMinutes: number;
  /** The time the selection is made at. */
  readonly now: Date;
};

/** The registry's full packument for a package (`GET <registry>/<name>`): the response body, or why there is none. */
export type FetchDocument<E extends Error> = (name: string) => Promise<Result<string, E>>;

/** The target effect's own metadata gives, before the companions are read. */
type Candidate = Target & {
  /** Published releases in range above the target whose time is missing or no date, oldest first. */
  readonly undated: ReadonlyArray<string>;
};

/** Whether a package published a version at least the release age before `now`. */
function aged(packument: Packument, version: string, input: SelectionInput): boolean {
  const at = packument.published.get(version);

  return at !== undefined && at <= input.now.getTime() - input.minimumReleaseAgeMinutes * 60_000;
}

/**
 * The first half of the selection, from effect's own metadata: the newest aged release in range above the pin, or the
 * pin, with the newer releases too young or undated to count.
 */
function selectCandidate(
  input: SelectionInput,
  effect: Packument
): Result<Candidate, UnsupportedPeerRange | PinOutsideRange> {
  const range = parsePeerRange(input.range);

  if (range._tag === "err") {
    return range;
  }

  const pin = parseRelease(input.pin);

  if (pin === undefined || !inRange(pin, range.value)) {
    return { _tag: "err", error: new PinOutsideRange(input.pin, range.value.text) };
  }

  // The releases in range above the pin, oldest first.
  const above = (versions: Iterable<string>): ReadonlyArray<Release> =>
    [...versions]
      .flatMap((text) => {
        const version = parseRelease(text);

        return version !== undefined && inRange(version, range.value) && compareReleases(version, pin) > 0
          ? [version]
          : [];
      })
      .toSorted(compareReleases);
  const newer = above(effect.published.keys());
  const target = newer.findLast((version) => aged(effect, version.text, input)) ?? pin;
  const beyond = (versions: ReadonlyArray<Release>) =>
    versions.filter((version) => compareReleases(version, target) > 0).map((version) => version.text);

  return {
    _tag: "ok",
    value: {
      version: target.text,
      pin: pin.text,
      tooYoung: beyond(newer),
      undated: beyond(above(effect.undated)),
    },
  };
}

/** A package's packument, fetched and parsed. */
async function fetchPackument<E extends Error>(
  name: string,
  fetchDocument: FetchDocument<E>
): Promise<Result<Packument, E | UnreadablePackument>> {
  const document = await fetchDocument(name);

  return document._tag === "err" ? document : parsePackument(name, document.value);
}

/**
 * Selects the `effect` version the drift job tests (see the module's comment for the rule). The candidate comes from
 * effect's own document and goes to `record` at once; it is testable when no undated effect release could replace it
 * and, when it is newer than the pin, both companions published it, dated and aged. Only then are the companions'
 * documents fetched.
 *
 * @param input - The range, the pin, the release age and the time.
 * @param fetchDocument - The registry's full packument for a package.
 * @param record - Gets the target and the pin as soon as they are known.
 * @returns The target, or why none can be tested (a fetch's own failure included).
 */
export async function selectTarget<E extends Error>(
  input: SelectionInput,
  fetchDocument: FetchDocument<E>,
  record: (candidate: TargetIdentity) => void
): Promise<Result<Target, TargetError | UnreadablePackument | E>> {
  const effect = await fetchPackument("effect", fetchDocument);

  if (effect._tag === "err") {
    return effect;
  }

  const candidate = selectCandidate(input, effect.value);

  if (candidate._tag === "err") {
    return candidate;
  }

  const { version, pin, tooYoung, undated } = candidate.value;
  record({ version, pin });

  if (undated.length > 0) {
    return { _tag: "err", error: new UndatedRelease("effect", undated, version) };
  }
  if (version === pin) {
    return { _tag: "ok", value: { version, pin, tooYoung } };
  }

  const companions = await Promise.all(
    COMPANIONS.map(async (companion) => ({
      companion,
      packument: await fetchPackument(companion, fetchDocument),
    }))
  );

  for (const { companion, packument } of companions) {
    if (packument._tag === "err") {
      return packument;
    }

    const at = packument.value.published.get(version);

    if (packument.value.undated.has(version)) {
      return { _tag: "err", error: new UndatedRelease(companion, [version], version) };
    }
    if (at === undefined) {
      return { _tag: "err", error: new CompanionMissing(companion, version) };
    }
    if (!aged(packument.value, version, input)) {
      return { _tag: "err", error: new CompanionTooYoung(companion, version, new Date(at).toISOString()) };
    }
  }

  return { _tag: "ok", value: { version, pin, tooYoung } };
}
