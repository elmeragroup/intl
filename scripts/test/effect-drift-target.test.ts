// Units under test: selectTarget, the drift job's choice of the `effect` it tests, as scripts/effect-drift.ts calls it
// (the registry's documents through the fetch it is given, the target and the pin through `record`), and
// parsePackument, how it reads the registry. Oracle: hand-written registry documents (full packuments with publish times
// relative to a fixed `now`, or literal times) and, per case, the target, the parsed versions, the failure, what was
// recorded and which documents were fetched, as the rule in scripts/effect-drift-target.ts's comment gives them, stated
// with its reason. Nothing here is computed by the code under test.
import { describe, expect, it } from "vitest";

import { err, ok } from "../catalog-swap.ts";
import type { SelectionInput, TargetIdentity } from "../effect-drift-target.ts";
import { parsePackument, selectTarget } from "../effect-drift-target.ts";

const NOW = new Date("2026-12-04T12:00:00.000Z");
/** The workspace's minimumReleaseAge: three days. */
const AGE = 4320;

/** A time `minutes` before NOW. */
function ago(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

const DAY = 24 * 60;

/**
 * A registry's full packument, as `GET <registry>/<name>` answers: each version in `versions`, published at the time
 * `time` gives it, and the `undated` ones served with no time.
 */
function packument(published: Readonly<Record<string, string>>, undated: ReadonlyArray<string> = []): string {
  return JSON.stringify({
    versions: Object.fromEntries(
      [...Object.keys(published), ...undated].map((version) => [version, { version }])
    ),
    time: { created: "2024-01-01T00:00:00.000Z", modified: NOW.toISOString(), ...published },
  });
}

/** The registry's document for each package by name; a package it lacks answers with a failure. */
type Registry = Readonly<Record<string, string>>;

/** Every package released at the same times, as effect's lockstep releases are. */
function lockstep(published: Readonly<Record<string, string>>) {
  const document = packument(published);

  return { effect: document, "@effect/platform-node-shared": document, "@effect/vitest": document };
}

/** The fetch's own failure, for a package the registry lacks. */
class RegistryDown extends Error {
  readonly _tag = "RegistryDown" as const;
}

const BASE = { range: "^4.2.0", pin: "4.2.0", minimumReleaseAgeMinutes: AGE, now: NOW } as const;

/** selectTarget against a registry: its result, what it recorded, and the documents it fetched, in order. */
async function select(registry: Registry, settings: Partial<SelectionInput> = {}) {
  const recorded: Array<TargetIdentity> = [];
  const fetched: Array<string> = [];
  const result = await selectTarget(
    { ...BASE, ...settings },
    (name) => {
      fetched.push(name);
      const document = registry[name];

      return Promise.resolve(
        document === undefined ? err(new RegistryDown(`HTTP 503 for ${name}`)) : ok(document)
      );
    },
    (candidate) => recorded.push(candidate)
  );

  return { result, recorded, fetched };
}

describe("selectTarget", () => {
  it("takes the pin while nothing newer is out, even before the pin clears the age itself", async () => {
    // 2026-12-04's registry: 4.2.0 is two days old and kept installable by the workspace's own excludes; 4.1.7 is below
    // the range. The pin is the baseline, so target = pin, and the companions' documents are not needed.
    const selected = await select(lockstep({ "4.1.7": ago(7 * DAY), "4.2.0": ago(2 * DAY) }));

    expect(selected).toEqual({
      result: { _tag: "ok", value: { version: "4.2.0", pin: "4.2.0", tooYoung: [] } },
      recorded: [{ version: "4.2.0", pin: "4.2.0" }],
      fetched: ["effect"],
    });
  });

  it("runs the baseline when the companions' documents cannot be fetched: target = pin needs none", async () => {
    // The registry answers effect but not the companions (an HTTP 503). The pin is the target, which the workspace
    // already installs, companions included, so nothing blocks it.
    const selected = await select({ effect: packument({ "4.2.0": ago(9 * DAY), "4.2.1": ago(DAY) }) });

    expect(selected).toEqual({
      result: { _tag: "ok", value: { version: "4.2.0", pin: "4.2.0", tooYoung: ["4.2.1"] } },
      recorded: [{ version: "4.2.0", pin: "4.2.0" }],
      fetched: ["effect"],
    });
  });

  it("takes the newest aged release in range, past prereleases, younger releases and the next major", async () => {
    // Listed out of order, as the registry lists rc.115 before rc.114. 4.3.0 is the newest that is aged, a release and
    // under 5.0.0; 4.3.1 is a day old; 4.4.0-beta.1 is a prerelease; 5.0.0 is outside ^4.2.0.
    const selected = await select(
      lockstep({
        "4.3.0": ago(4 * DAY),
        "5.0.0": ago(10 * DAY),
        "4.2.1": ago(5 * DAY),
        "4.4.0-beta.1": ago(6 * DAY),
        "4.2.0": ago(9 * DAY),
        "4.3.1": ago(DAY),
      })
    );

    expect(selected).toEqual({
      result: { _tag: "ok", value: { version: "4.3.0", pin: "4.2.0", tooYoung: ["4.3.1"] } },
      recorded: [{ version: "4.3.0", pin: "4.2.0" }],
      fetched: ["effect", "@effect/platform-node-shared", "@effect/vitest"],
    });
  });

  it("never goes below the pin, even when the pin is younger than an older release", async () => {
    // The catalog took 4.2.1 the day it came out (under an exact exclude); 4.2.0 is aged but older, so the pin stays
    // the target: an older effect is the floors job's, not the drift's.
    const { result } = await select(lockstep({ "4.2.0": ago(9 * DAY), "4.2.1": ago(DAY) }), { pin: "4.2.1" });

    expect(result).toEqual({ _tag: "ok", value: { version: "4.2.1", pin: "4.2.1", tooYoung: [] } });
  });

  it("counts a release exactly minimumReleaseAge old, and not one a minute younger", async () => {
    const atAge = await select(lockstep({ "4.2.0": ago(9 * DAY), "4.2.1": ago(AGE) }));
    const younger = await select(lockstep({ "4.2.0": ago(9 * DAY), "4.2.1": ago(AGE - 1) }));

    expect(atAge.result).toEqual({ _tag: "ok", value: { version: "4.2.1", pin: "4.2.0", tooYoung: [] } });
    expect(younger.result).toEqual({
      _tag: "ok",
      value: { version: "4.2.0", pin: "4.2.0", tooYoung: ["4.2.1"] },
    });
  });

  it("admits the next major under a >=F <N.0.0 range, and nothing from N", async () => {
    // The workspace after a catalog bump to effect 5: >=4.2.0 <6.0.0 with the catalog on 5.0.1. 5.2.0 is the newest aged
    // release under 6.0.0; 6.0.0 is the ceiling itself; 4.9.0 is in range but below the pin.
    const { result } = await select(
      lockstep({
        "4.9.0": ago(20 * DAY),
        "5.0.1": ago(9 * DAY),
        "5.2.0": ago(5 * DAY),
        "6.0.0": ago(5 * DAY),
      }),
      { range: ">=4.2.0 <6.0.0", pin: "5.0.1" }
    );

    expect(result).toEqual({ _tag: "ok", value: { version: "5.2.0", pin: "5.0.1", tooYoung: [] } });
  });

  it("orders versions by number, not as text: 4.10 is newer than 4.9", async () => {
    // As text, "4.9.3" sorts after "4.10.0" and "4.11.0". 4.10.0 is the newest aged; 4.10.1 and 4.11.0 are a day old.
    const { result } = await select(
      lockstep({
        "4.11.0": ago(DAY),
        "4.9.3": ago(8 * DAY),
        "4.10.1": ago(DAY),
        "4.10.0": ago(5 * DAY),
        "4.2.0": ago(30 * DAY),
      })
    );

    expect(result).toEqual({
      _tag: "ok",
      value: { version: "4.10.0", pin: "4.2.0", tooYoung: ["4.10.1", "4.11.0"] },
    });
  });

  it("fails naming an undated release in range above the target, the target and the pin recorded", async () => {
    // 4.3.0 is aged; 4.4.0 is served with no readable time, so it may be aged too and the newest: leaving it out would
    // report 4.3.0 as current.
    const selected = await select({
      ...lockstep({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }),
      effect: packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }, ["4.4.0"]),
    });

    expect(selected).toMatchObject({
      result: {
        _tag: "err",
        error: { _tag: "UndatedRelease", name: "effect", releases: ["4.4.0"], version: "4.3.0" },
      },
      recorded: [{ version: "4.3.0", pin: "4.2.0" }],
    });
  });

  it("fails on an undated release above the pin even when nothing newer is aged", async () => {
    // The pin would be the target, but 4.2.1 may be aged: target = pin would be green on a guess.
    const selected = await select({ effect: packument({ "4.2.0": ago(9 * DAY) }, ["4.2.1"]) });

    expect(selected).toMatchObject({
      result: { _tag: "err", error: { _tag: "UndatedRelease", releases: ["4.2.1"], version: "4.2.0" } },
      recorded: [{ version: "4.2.0", pin: "4.2.0" }],
      fetched: ["effect"],
    });
  });

  it("ignores an undated release that cannot change the target: below it, outside the range or a prerelease", async () => {
    // 4.2.5 is below the aged 4.3.0, 5.0.0 is past ^4.2.0, 4.4.0-rc.1 is no release: none could be the target.
    const { result } = await select({
      ...lockstep({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }),
      effect: packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }, ["4.2.5", "5.0.0", "4.4.0-rc.1"]),
    });

    expect(result).toEqual({ _tag: "ok", value: { version: "4.3.0", pin: "4.2.0", tooYoung: [] } });
  });

  it("fails naming a companion whose release at the target is undated", async () => {
    const { result } = await select({
      effect: packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }),
      "@effect/platform-node-shared": packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }),
      "@effect/vitest": packument({ "4.2.0": ago(9 * DAY) }, ["4.3.0"]),
    });

    expect(result).toMatchObject({
      _tag: "err",
      error: { _tag: "UndatedRelease", name: "@effect/vitest", releases: ["4.3.0"], version: "4.3.0" },
    });
  });

  it("fails naming a companion with no release at the target, the target and the pin recorded", async () => {
    // effect 4.3.0 is aged, but @effect/vitest never published 4.3.0: the job would install a mismatched pair.
    const selected = await select({
      effect: packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }),
      "@effect/platform-node-shared": packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }),
      "@effect/vitest": packument({ "4.2.0": ago(9 * DAY) }),
    });

    expect(selected).toMatchObject({
      result: {
        _tag: "err",
        error: { _tag: "CompanionMissing", companion: "@effect/vitest", version: "4.3.0" },
      },
      recorded: [{ version: "4.3.0", pin: "4.2.0" }],
    });
  });

  it("fails naming a companion whose release at the target is younger than the age", async () => {
    // effect 4.3.0 is five days old; @effect/platform-node-shared 4.3.0 was republished a day ago.
    const { result } = await select({
      effect: packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }),
      "@effect/platform-node-shared": packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(DAY) }),
      "@effect/vitest": packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }),
    });

    expect(result).toMatchObject({
      _tag: "err",
      error: {
        _tag: "CompanionTooYoung",
        companion: "@effect/platform-node-shared",
        version: "4.3.0",
        publishedAt: ago(DAY),
      },
    });
  });

  it("does not fall back to the pin when a newer target's companion document cannot be fetched", async () => {
    // effect 4.3.0 is aged, and the registry fails for the companions: 4.3.0 cannot be checked, and reporting the pin
    // as the target would call an older effect current. The failure is the run's, against the recorded 4.3.0.
    const selected = await select({ effect: packument({ "4.2.0": ago(9 * DAY), "4.3.0": ago(5 * DAY) }) });

    expect(selected).toMatchObject({
      result: { _tag: "err", error: { _tag: "RegistryDown" } },
      recorded: [{ version: "4.3.0", pin: "4.2.0" }],
    });
  });

  it.each([
    ">=4.2.0",
    "^4.2.0 || ^5.0.0",
    "~4.2.0",
    ">=4.2.0 <5.1.0",
    ">=4.2.0 <5.0.1",
    ">=4.2.0 <4.0.0",
    "^0.5.0",
    ">=0.5.0 <1.0.0",
    "^4.2",
    "^4.2.0-rc.1",
    "4.2.0",
  ])(
    "refuses the range %s, a shape the manifest test does not allow, and records no target",
    async (range) => {
      const selected = await select(lockstep({ "4.2.0": ago(9 * DAY) }), { range });

      expect(selected).toMatchObject({
        result: { _tag: "err", error: { _tag: "UnsupportedPeerRange", range } },
        recorded: [],
      });
    }
  );

  it("fails when the catalog pins effect below the range", async () => {
    // ^4.2.0 starts at 4.2.0, so a 4.1.7 pin is a catalog the manifest test would refuse.
    const selected = await select(lockstep({ "4.1.7": ago(9 * DAY) }), { pin: "4.1.7" });

    expect(selected).toMatchObject({
      result: { _tag: "err", error: { _tag: "PinOutsideRange", pin: "4.1.7" } },
      recorded: [],
    });
  });
});

describe("parsePackument", () => {
  it("reads each served version with its time, leaving out one only `time` lists", () => {
    // The registry's shape: `created` and `modified` beside the versions in `time`; 4.1.0 was unpublished, so only
    // `time` keeps it. The times are the literal instants the strings name.
    const body = JSON.stringify({
      versions: { "4.2.0": { version: "4.2.0" }, "4.2.1": { version: "4.2.1" } },
      time: {
        created: "2025-01-01T00:00:00.000Z",
        modified: "2026-12-01T00:00:00.000Z",
        "4.1.0": "2026-11-01T00:00:00.000Z",
        "4.2.0": "2026-11-25T12:00:00.000Z",
        "4.2.1": "2026-11-29T08:30:00.000Z",
      },
    });

    expect(parsePackument("effect", body)).toEqual({
      _tag: "ok",
      value: {
        published: new Map([
          ["4.2.0", 1_795_608_000_000],
          ["4.2.1", 1_795_941_000_000],
        ]),
        undated: new Set(),
      },
    });
  });

  it("keeps a served version whose time is missing, no string or no date as undated", () => {
    // 4.3.0 has no time, 4.3.1's is a number, 4.3.2's is no date: none can be aged, and none may vanish.
    const body = JSON.stringify({
      versions: { "4.2.0": {}, "4.3.0": {}, "4.3.1": {}, "4.3.2": {} },
      time: { "4.2.0": "2026-11-25T12:00:00.000Z", "4.3.1": 1_795_941_000_000, "4.3.2": "soon" },
    });

    expect(parsePackument("effect", body)).toEqual({
      _tag: "ok",
      value: {
        published: new Map([["4.2.0", 1_795_608_000_000]]),
        undated: new Set(["4.3.0", "4.3.1", "4.3.2"]),
      },
    });
  });

  it("reads no packument from the abbreviated install document, which has no publish times", () => {
    // `Accept: application/vnd.npm.install-v1+json` answers `versions` without `time`.
    expect(parsePackument("effect", JSON.stringify({ versions: { "4.2.0": {} } }))).toMatchObject({
      _tag: "err",
      error: { _tag: "UnreadablePackument", name: "effect" },
    });
  });

  it.each([
    ["a null body", "null"],
    ["an array body", "[]"],
    [
      "array-valued versions",
      JSON.stringify({ versions: ["4.2.0"], time: { "0": "2026-11-25T12:00:00.000Z" } }),
    ],
    ["array-valued time", JSON.stringify({ versions: { "4.2.0": {} }, time: ["2026-11-25T12:00:00.000Z"] })],
    ["null versions", JSON.stringify({ versions: null, time: {} })],
    ["no JSON", "<html>"],
  ])("reads no packument from %s", (_, body) => {
    // Each is no registry document: read as one, an array's indices would pass for versions, or a null would throw.
    expect(parsePackument("effect", body)).toMatchObject({
      _tag: "err",
      error: { _tag: "UnreadablePackument", name: "effect" },
    });
  });
});
