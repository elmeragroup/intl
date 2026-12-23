# Contributing

This workspace holds `@elmeragroup/intl`, Elmera Group's source-keyed i18n for React, with its
build-time tools. Before opening a PR, establish where the change
belongs and complete the review and verification below.

These rules apply to every PR, including drafts. A PR into `main` needs no formal approval, but only
a code owner listed in [CODEOWNERS](.github/CODEOWNERS) may merge it; branch protection enforces
this. Meeting this guide makes a PR eligible for merge. The code owner decides whether to merge it.

## Setup and workflow

Follow [Development](README.md#development) to set up the workspace. Read [AGENTS.md](AGENTS.md)
for the package responsibilities, code conventions and checks.

### Effect diagnostics in the editor

Code that uses Effect values is checked by the Effect language service: `pnpm lint:effect`, part of
`pnpm lint` and CI, runs its rules over the whole workspace through the Effect-patched oxlint. The committed editor settings
keep the stock tsrs and oxlint, so they show none of these diagnostics. To see them while editing,
point your editor's TypeScript server at the Effect-patched build:
`pnpm exec effect-tsgo get-exe-path` prints its path, and `pnpm exec effect-tsgo setup` walks through
the editor setup. The path is per machine, so it stays in your user settings. The patched build
reads `tooling/typescript/effect.json`, the same rules as the gate.

<a id="placement"></a>

## Ask first: intl or the consuming app?

Before adding an API, option, format, lint rule or host adapter, ask: "Does this belong in intl, or
in the app that needs it?" Add it here when it is i18n behavior that more than one app needs, or a
general gap a migrating app would otherwise work around: a next-intl behavior with no equivalent, a
host framework with no adapter, an extraction case the deny-by-default contract rejects for no
reason. Keep copy, catalogs and formats that belong to one app in that app.

Then place it in the package that owns it under the
[package responsibilities](AGENTS.md#package-responsibilities). The PR explains both decisions. A new
public export also names the general need it serves, since every export is a semver promise.

<a id="one-problem"></a>

## Solve one problem per PR

Split a PR that solves several independent problems, even when each fix is useful on its own. Count
the underlying problems, not the linked issues.

Include the source, tests, fixtures, ledger rows, documentation and changeset the problem requires.
Put unrelated cleanup and other fixes in separate PRs.

<a id="pr-title"></a>

## Title the PR in Title Case

Write the PR title as a plain-language sentence in Title Case: capitalize every word, and keep code
names and brand names in their own casing, such as "Format `dateTimeRange` In The Configured Time
Zone". Wrap an all-lowercase code or brand name in backticks. Leave out the conventional commit
prefix.

`main` accepts squash merges only. The PR title becomes the squash commit subject and the PR body its
description. The `pr-title` check flags titles that break the rule. Commit messages on the branch
keep the conventional commit format.

<a id="review-before-submitting"></a>

## Review it before you open it

Complete a full review pass before opening a PR, or before marking a draft ready for review. Review
bot-created release and dependency PRs before merging them; the code owner who merges one records
that review in a PR comment.

Use a reviewer other than the code's author: another person, or an agent with a fresh context. When
an agent wrote the change, the person who directed it can review it. The reviewer checks the complete
proposed diff and relevant surrounding code against the agreed scope, this guide and
[AGENTS.md](AGENTS.md), each Test value answer against its test, as the
[test-audit skill](.agents/skills/test-audit/SKILL.md) reviews, and each Verification row against
the gate it claims.

<a id="verification"></a>

## Show that it works

A PR proves its change through a fixed ladder of gates. The PR template lists every gate as a row,
and each row is filled in one of three ways:

- **Run**: the exact command, and the result you saw (counts, not "passes").
- **n/a**: the reason the change cannot reach what the gate guards, such as "docs only" for G4–G9.
- **Not run**: the change reaches the gate but you could not run it, and why. A code owner decides
  whether that blocks the merge.

A row is never deleted or left blank. CI runs G1, G2 and G4–G8 on every PR; the PR still records
them, because the row says what the result means for this change, which CI cannot.

| Gate                        | Required when the change touches                                                                                                         | What it proves                                                                                                                                                                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **G0 Reproduced**           | any behavior fix                                                                                                                         | The problem exists: a failing test or command on the pre-change code, quoted.                                                                                                                                                                                                                                |
| **G1 Static**               | any code                                                                                                                                 | Format, lint (with `--deny-warnings`) and type-check pass. Type-level contracts are `@ts-expect-error` lines in `test/types.tsx`, so a type check that stops failing fails the gate.                                                                                                                         |
| **G2 Behavior vs. oracle**  | any code                                                                                                                                 | Every test asserts against an independent oracle (see [AGENTS.md](AGENTS.md#tests)). Each added or changed test names its unit under test and its oracle.                                                                                                                                                    |
| **G3 Red before green**     | any added or changed test                                                                                                                | The test fails on the pre-change code, or under a deliberate mutation of the owner, for the reason it claims, and passes after. Record the mutation, then restore the source byte for byte.                                                                                                                  |
| **G4 Conformance ledger**   | message formatting, the formatter, `<T>`, `useT`, `useFormat`                                                                            | next-intl's own tests, ported with their expected output verbatim, still pass. In `packages/intl/test/conformance/README.md`, every source case is counted once, and ported + deliberate difference + excluded equals the case count. A new deliberate difference names next-intl's output and ours.         |
| **G5 Extraction ↔ runtime** | the extractor, serializer, catalog compiler, PO handling, lint rule                                                                      | The differential corpus extracts and renders the same source, so the extracted key and the key the runtime looks up cannot drift apart. The serializer fuzz formats every short ICU-syntax text back to itself through `IntlMessageFormat`. RuleTester cases cover the lint rule.                            |
| **G6 Public surface**       | an export, a subpath, `package.json` `exports` or `files`                                                                                | The package's source (lint, `elmera-workspace/public-surface`) and its built package, resolved by Node through its export map (the public-surface test), expose exactly the surface in its `test/public-surface.json`. A change to either changes both, and the Release section states the semver decision.  |
| **G7 Client bundle**        | any runtime module, or a new import in one                                                                                               | The client entry, bundled for the browser, pulls in no tools module (parser, PO, filesystem) through any chain of imports.                                                                                                                                                                                   |
| **G8 Fixture apps (e2e)**   | runtime, tools, a host adapter, a build plugin, packaging                                                                                | The Next.js, TanStack Start, `effect/ui` and tsdown fixture apps build and pass the same gates twice: on the workspace-linked packages, and on the packed archives installed as real copies, as npm users get them. The linked pass also runs the dev servers and proves a missing PO file fails each build. |
| **G9 Cost**                 | the runtime's formatting path, the client formatter, catalog shape, the tools' CLI startup, PO loader compilation and host-entry imports | Per-request translation cost and the client formatter's gzipped size; the tools' CLI cold start, per-file `*.po` compile and entry cold imports. Before and after; explain any regression.                                                                                                                   |

When a change touches the e2e fixtures themselves, G8 also shows the gate going red: break the
behavior the new or changed spec guards, run the pass, and quote the failure.

<a id="test-value"></a>

### Test value

The [authoring gate](.agents/skills/test-audit/SKILL.md#authoring-gate) decides whether a change gets
a test. Every added or changed test answers each gate question in the PR's Test value section. A
behavior change without a new test names the gate's reason instead.

<a id="release-impact"></a>

## Declare the release impact

`@elmeragroup/intl` is the published package, its runtime and its tools under one version. Add a
changeset with `pnpm changeset` for any change that ships in it. Otherwise apply
the `no-changeset` label and give the reason in the PR. CI's changeset-presence check honours the
label.

A change to the public surface (G6) is a semver decision: say in the Release section whether it is
additive, a rename or a removal. `/internal/*` subpaths carry no semver promise.

Edit an existing changeset only to correct what it says shipped, never to move a gate.

## Preview the docs site

Every PR from a branch of this repository deploys the docs site (`apps/docs`) as a preview, and a
comment on the PR, edited in place on each push, links to it. The link opens only on the VPN. A PR
that leaves the site unchanged can carry the `no-preview` label to deploy nothing; a fork PR gets no
preview. Closing the PR removes it ([preview.yml](.github/workflows/preview.yml)).

<a id="peer-ranges"></a>

## Peer ranges

Every peer range the published packages declare is one a run has tested at both ends. Three places
hold that:

- **The ranges** in each package's `peerDependencies` are `^F`, or `>=F <N.0.0` once the top has
  moved past F's major. No other shape: no `>=` without a ceiling, no `||`.
- **The `floors` catalog** in `pnpm-workspace.yaml` names each floor F, and each companion that must
  move with one (`@next/mdx` with `next`, `@tanstack/react-start` with the router, `react-dom` with
  `react`, `@effect/platform-node-shared` and `@effect/vitest` with `effect`), with a line on why. No package takes it. **The `floors` job** in `merge.yml` runs
  `scripts/peer-floors.ts`, which puts each floors version in place of its catalog entry, installs,
  and checks that every package resolved it. The job then runs the package's unit tests, the effect
  example's unit tests, and the fixture gate, G8 (`pnpm turbo run e2e --filter=@elmeragroup/intl-e2e`:
  the linked and packed passes over the Next, Start, `effect/ui` and tsdown fixture apps), on that install. The effect
  example's suite is there because its Vitest config registers `@elmeragroup/intl/vitest`, so
  Vitest itself loads and calls the public global setup on the floor (the setup's own tests call it
  with a hand-built `{ config: { root } }`). It does not run the example apps' specs (`pnpm test:e2e`
  would), which hold the recommended setup on the catalog's versions, not the floors. Locally, run the script in a scratch worktree: it refuses a checkout with changes, since
  it rewrites `pnpm-workspace.yaml` and the lockfile.

  The job installs `pnpm-floors-lock.yaml` frozen, checks nested resolutions and peer compatibility,
  and type-checks the fixtures against the built declarations with matching React types. To refresh
  the floor lock after a dependency change, run `node scripts/peer-floors.ts --refresh` in a clean
  disposable checkout of the change. Bring back only `pnpm-floors-lock.yaml` and verify a frozen run.
  Daily Effect drift resolves its own target independently.

  The Start fixture's `ping` takes no argument, so server-function
  argument serialization is covered only by the Start example's settings and locale saves
  (`.validator(...)` in `apps/start-example/src`), on the catalog's versions, not the floors.

  The top of `effect`'s range is tested daily, since `effect/ui` is unstable: **the effect drift job**
  ([effect-drift.yml](.github/workflows/effect-drift.yml), `scripts/effect-drift.ts`) runs the `/effect` and `/ui`
  source tests, the consumer declaration emit, and the packed package in the Effect consumer and a copy of the
  `effect/ui` fixture, on the newest `effect` the range allows that clears `minimumReleaseAge` (or the pin, when none
  is newer). It is no merge or publish gate: a red run opens or updates one issue labelled `effect-drift`, and the next
  green run closes it.

- **The manifest test** (`tooling/lint/test/workspace.test.ts`) fails when a range has another
  shape, when its floor is not the `floors` entry, or when the version the package tests the peer
  on, the catalog its own dev dependency on the peer takes (`catalog:` or `catalog:react19`), falls
  outside the range's top major, or when the top major is neither the floor's nor the one after it,
  since a major between them is one no job installs. A published package declares no peer it has no such dev
  dependency on, and no manifest takes `catalog:floors`. The test states each published package's
  peers and which are optional, with the subpath that needs each, and fails when a manifest's
  differ: a peer added, dropped or made optional or required changes that list in the same change.

To move a peer's catalog version to a new major, widen the range in the same change. `^F`
becomes `>=F <N+1.0.0`; the floor stays where it is, and the `floors` job keeps testing it. A
range spans only the floor's major and the one after it, so from `>=F <N.0.0` the floor moves too:
raise it into the old top major, measured as below, since no job would install a major left in
between. To raise or lower a floor, first measure it: install the candidate in a scratch worktree,
as the script does, and run the unit tests and the fixture gate as the job does. Then change the range and
the `floors` entry together. A lowered floor needs a version that passes. A raised one is a breaking
change for anyone on the old floor, so the changeset says so.

<a id="releases"></a>

## Releases

`@elmeragroup/intl` is the one published package. The shared release engine,
[`@elmeragroup/internal/release`](https://github.com/elmeragroup/internal), owns eligibility,
version allocation, release records, archive verification and promotion, as it does for
`@elmeragroup/fuse`. This repository owns the integration: the CLI
([`scripts/release.ts`](scripts/release.ts), `pnpm release check-pr | publish <commit>`), the pack adapter
([`scripts/release-pack.ts`](scripts/release-pack.ts)) and the workflows.

A push to `main` runs **Merge**. When its `checks`, `e2e` and `floors` jobs pass, and the repository
variable `RELEASE_ENABLED` is `true`, it calls two workflows for the checked commit, one after the
other. Until that variable is set, a push publishes nothing and opens no Version Packages PR. Pull
requests never publish.

- **Publish Release** (`publish-release.yml`, in the `npm` environment) runs
  `pnpm release publish <commit>`. The engine checks that the checkout is that commit, that it is on
  `origin/main` and that no tracked file is modified, then plans:
  - **stable**: the commit raised the package's version over its parent's. The engine accepts that
    only from a merged `changeset-release/main` PR of this repository, with every changeset consumed
    and the version in the changelog. It targets `latest`.
  - **canary**: the version equals its parent's (a decrease fails the gate). It publishes
    `x.y.z-canary.<n>`, targeting `canary`. A re-run reuses its recorded version. A new one takes
    `x.y.z` from the pending changesets' plan, or the next patch when they plan no bump, and `n`
    counting from `.0`, one past the highest canary of that base on npm or reserved by a release
    record. A new one that is not superseded (below) skips (`regressed-base`) when a canary of a
    higher base is on npm or reserved. A canary is superseded once a canary or stable from a
    descendant commit, or a stable at or past its base, is on npm: it skips, with a log line,
    unless npm already holds its archive (see Recovery).

  The engine records the release as a draft GitHub release (tag `v<version>` or
  `canary-<commit>`) and calls the pack adapter. The adapter stamps `version` and
  `elmeraRelease: { commit, channel }` into `packages/intl/package.json`, builds, runs `pnpm pack`
  once and smoke-checks those exact bytes in a consumer outside the workspace
  ([`scripts/release-smoke.ts`](scripts/release-smoke.ts)) after a full install of the archive.
  Each export subpath has a target outside `elmera-source`; every such target and every bin target
  is a `./` path to a file in the package as Node reads it. Then it checks
  `require("@elmeragroup/intl/next/plugin")`, the installed `elmera-intl` bin, and both `/po`
  import forms through a type-check. A failed check publishes nothing. The adapter puts the
  manifest back byte for byte, and runs with the GitHub token and the OIDC request variables
  removed from its environment. The full packed e2e stays in Merge's `e2e` job.

  The engine then checks the archive carries the planned identity and attaches it to the record.
  It uploads a version npm lacks under the staging dist-tag `pending` and confirms npm holds that
  exact archive, by integrity and commit. Only then, when the tag policy calls for it, does it move
  the channel's tag to the version with `npm dist-tag add` and wait until npm shows it, so a channel
  tag never points at a failed upload. The [`latest` rule](#latest) governs `latest`. npm
  authenticates through trusted publishing (the job's OIDC token, no stored npm token), and
  `NPM_CONFIG_PROVENANCE=true` makes every upload carry provenance or fail.

  <a id="latest"></a>The engine never moves `latest` for a canary. A stable takes `latest` when the
  tag is absent, `0.0.0-stage`, an older stable, or a canary whose base is at or below the stable.
  An equal or newer stable, or a higher-base canary, keeps it. Any other value fails planning.

- **Version Packages** (`version-packages.yml`) runs after Publish Release succeeds, a successful skip
  included, so it waits for the release job but not for a publish. It opens or
  updates the `changeset-release/main` PR with the next stable version, the changelog and the
  lockfile. Before planning, a run checks that its commit is still `main`'s head and skips
  otherwise. When no changeset bumps the package any more (the last pending change was reverted),
  it closes that PR with a comment instead, because the action itself leaves it open. Review the
  PR and squash merge it to release. When `main` moves, wait for this job to regenerate the PR
  rather than using "Update branch": merging `main` into it can bring in changesets the PR's
  version did not count. Merge's `checks` job runs
  `pnpm release check-pr` on the PR, which fails a release PR that does not raise the version,
  leaves a changeset unconsumed or lacks its changelog entry.

**Approve the Version Packages PR's checks.** The PR is created and updated with `GITHUB_TOKEN`, so
GitHub creates its `pull_request` runs (**Merge** and **PR title**) in an approval-required state. A
maintainer with write access selects "Approve workflows to run" on the PR after each update. A
`workflow_dispatch` run would not help: its checks do not appear on the PR and do not satisfy
required checks
([GitHub docs](https://docs.github.com/en/actions/concepts/security/github_token)).

**Recovery.** Re-run the failed `release` job of the Merge run from its Actions page; GitHub allows a
re-run for 30 days. The engine resumes from its record: it never repacks an archive it already
attached, skips an upload npm already has, and finishes the promotion and the record. With a
record, a re-run first finishes preparing its archive. Then a superseded canary skips if npm lacks
it, its draft record still reserved; if npm holds its archive, the engine completes the record
without moving `canary`. There is no retry dispatch.

- **The stable gate fails after a release PR merged.** A stale PR that left changesets behind, or
  a version commit that did not come from the release PR, cannot be fixed by a re-run. A changelog
  or changeset repair alone keeps the version, so it takes the canary path. Land the repair on
  `main`, with a changeset that bumps the package if none is pending, and squash-merge the Version
  Packages PR once the job regenerates it. To undo a release, revert its code in an ordinary PR
  with a changeset, never the version commit: npm never takes a version twice.
- **A re-run fails with a GitHub permission error while completing the draft release.** GitHub
  may refuse that update to `GITHUB_TOKEN` when workflow files changed on `main` since the run.
  Once npm shows the version, a maintainer can publish the draft release by hand with
  `gh release edit <tag> --draft=false --latest=false` (tag `v<version>` or `canary-<commit>`). A
  re-run sends the same update, so it passes only once `GITHUB_TOKEN` may make it again.

Build and publish share a job, so dependency code run by the build can request the job's OIDC token
while it runs. Removing the request pair from the adapter's environment stops code that reads its
own environment, but a same-user process can still read an ancestor's `/proc/<pid>/environ`.
Closing that gap needs a publish job that only publishes archives built in another job.

<a id="repository-setup"></a>

### Repository setup

Done once by an owner. No npm token is stored anywhere.

1. Create the GitHub environment `npm`, with a deployment branch rule that allows only `main`.
2. Allow GitHub Actions to create pull requests (Settings, Actions, General) for the Version Packages
   PR.
3. In `main`'s branch protection (or ruleset), require status checks to pass (`checks`, `e2e`, `floors`
   and the PR title check) and check **Require branches to be up to date before merging**. Then "the
   branch must be up to date with the base branch before merging", and without required status
   checks "collaborators can merge the branch at any time, regardless of whether it is up to date"
   ([about protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)).
   A Version Packages PR made stale by a new commit on `main` cannot merge until it is up to date
   again; regenerate it (see [Releases](#releases)). `pnpm release check-pr` and the engine's stable
   gate catch a changeset file an update left unconsumed.
4. The package name exists: a maintainer reserved it through npm's staged publishing, which set
   `latest` to `0.0.0-stage` (a public placeholder) and left one staged `0.0.0`. Leave that staged
   version alone while it is the package's only version: rejecting it then deletes the name. When
   the engine uploaded the first canary under `pending`, npm pointed `latest` at it; the
   [`latest` rule](#latest) lets the first stable at or past that canary's base take it with no
   manual tag move.
5. Set the package's publishing access to "Require two-factor authentication and disallow bypass
   2fa tokens", which stops every npm token from publishing and leaves trusted publishing working.

Then activate publishing, in this order:

1. On npmjs.com, add a trusted publisher to `@elmeragroup/intl`: repository `elmeragroup/intl`,
   workflow `merge.yml`, environment `npm`, with **Allow npm publish** and **Allow npm dist-tag** both
   checked (dist-tag is off by default; [trusted publishers](https://docs.npmjs.com/trusted-publishers)).
   For a `workflow_call`, npm validates the calling workflow's filename, so the entry names
   `merge.yml`, not `publish-release.yml`. An entry that has not completed a publish within 2 days of
   its creation expires; delete it and create a new one, so add the entry shortly before step 2.
2. Record `npm view @elmeragroup/intl dist-tags`, then set the repository variable
   `RELEASE_ENABLED` to `true` (Settings, Secrets and variables, Actions, Variables).
3. After a push's checks pass, read Publish Release's log. Its `Released … Record:` line names the
   version and its record tag: check that npm has the version and that the record's GitHub release
   is published, not a draft. When the run moved a dist-tag, npm's `dist-tag` output in the log
   names it; check with `npm view @elmeragroup/intl dist-tags` that the tag names that version or a
   later one. A skipped run prints no `Released` line; check the next publication. If
   `npm dist-tag add` failed with E403 after the upload reached `pending`, check
   **Allow npm dist-tag** on the trusted publisher, then re-run the failed `release` job, starting
   with the newest failed run.
4. Once a real version exists on npm, reject the staged `0.0.0` (`npm stage reject <stage-id>`, with
   2FA; `npm stage list` shows the ids). The package now holds real versions, so the reject cannot
   remove it.

Keep publishing enabled while a Version Packages PR is open: merging it while publishing is off
lands its stable bump and consumes its changesets without publishing the version.

## Merging and closing

Before merging, a code owner checks the problem, where the change lives, the scope and every
Verification row.

A code owner may close a PR or request changes when it belongs in a consuming app, solves several
independent problems, lacks a completed review or lacks evidence. The closing comment names the rule
and explains what would change the outcome.

Address the reason and reopen the PR, or open focused replacement PRs and link them to the original.
