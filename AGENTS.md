# Working in this repository

This pnpm workspace holds `@elmeragroup/intl`, a source-keyed i18n runtime for React together with its
build-time tools, with example apps in `apps/`: one per host, and one for
`/effect` on its own, beside the docs site. Read the root [README](README.md),
[CONTEXT.md](CONTEXT.md) for the domain language, and the affected package's README before changing
behavior.

## Package responsibilities

- `packages/intl` is the one published package, in two source trees built apart. Public.
  - `src` is the runtime: `<T>`, `useT`, `msg()`, `useFormat()` and the parser-free formatter that reads
    compiled catalogs, with one subpath per host (`/core`, `/react`, `/server`, `/next`, `/next/server`,
    `/start`), `/effect`, the `CurrentIntl` service for Effect programs, and `/ui`, the package on Effect's UI
    framework `effect/ui` (`IntlProvider`, `IntlKey`, `IntlConfigSchema`, `intlOf`; experimental while `effect/ui` is
    unstable). Their optional peer `effect` reaches no other subpath, and only `/ui` imports `effect/ui`. Built to
    `dist` for any ES2022 engine.
  - `tools/src` is everything that runs at build time: the deny-by-default extractor, the `elmera-intl`
    CLI (`extract`, `check`, `todo` and `apply`, whose shared catalog preflight is `catalog-preflight.ts`, `init --agent`, which writes the agent block into a project's `AGENTS.md`, and `explain`), PO catalogs and their compiler and loaders, the Vite and Next build plugins, the
    `elmera-intl/extractable` lint rule and the Vitest catalog check (`/vite`, `/next/plugin`, `/compile`,
    `/po`, `/oxlint`, `/vitest` and the bin). Built to `dist/tools` for Node, with `effect` bundled.
  - `docs/problems` holds one page per problem code (`ProblemCode` in `tools/src/problem.ts`), shipped through
    `files` and printed by `elmera-intl explain <code>`, beside `docs/agents.md`, the agent guide `elmera-intl explain agents`
    prints.
- `packages/intl-e2e` holds the Next.js, TanStack Start, `effect/ui` and tsdown fixture apps and their gates: Playwright
  specs, and for tsdown the built program's output. Private; nothing depends on it, so its framework dependencies stay
  out of consumers' installs.
- `apps/next-example` (Next.js App Router) and `apps/start-example` (TanStack Start) are the example
  apps: the recommended setup of the package on each host, each with its own Playwright specs
  against its production build and its own Vitest unit tests. Both are the same customer portal on
  Elmera's Fuse design system, in English, Norwegian Bokmål, Swedish and Finnish. Neither uses Effect.
- `apps/effect-example` is the example app for `/effect` on its own: an Effect 4 HTTP API on Node, with
  no React and no bundler, in the same four languages, with HTTP tests against its process and Vitest
  unit tests.
- `apps/effect-ui-example` is the example app for `/ui` on `effect/ui`: the same customer portal on Fuse's
  `effect/ui` components (`@elmeragroup/fuse-effect`), with no React, pages Node renders and the browser hydrates,
  in the same four languages, with Playwright specs against its production build and Vitest unit tests. The
  example apps are private and never published; nothing depends on or imports an app.
- `apps/docs` is the documentation site: Next.js App Router on Fuse, docs pages as MDX routes listed in
  `src/lib/pages.ts`, Open Graph images on `DOCS_ORIGIN`, served as a standalone container (its `Dockerfile`)
  and deployed per PR to Azure Container Apps by `.github/workflows/preview.yml`. English only; it uses
  the package not yet. Private, with Playwright specs against its standalone build and Vitest unit tests.
- `tooling/typescript` contains the shared TypeScript configuration.
- `tooling/lint` holds this workspace's own contracts as lint: the `elmera-workspace` oxlint plugin
  and the manifest test for what lives in JSON and YAML. Private.
- `scripts` contains workspace scripts: the PR title check, the release CLI over the shared
  `@elmeragroup/internal/release` engine (`scripts/release.ts`, `pnpm release check-pr | publish <commit>`,
  run by `.github/workflows/merge.yml` and `publish-release.yml`) with its pack adapter and smoke check
  (`scripts/release-pack.ts`, `scripts/release-smoke.ts`, tested in `scripts/test`), the peer floors install
  (`scripts/peer-floors.ts`, run by `merge.yml`'s `floors` job), and the effect drift probe (`scripts/effect-drift.ts`,
  run daily by `effect-drift.yml`), which share the catalog swap in `scripts/catalog-swap.ts`.

Keep the dependency direction `intl-e2e` → `intl`, and inside `intl` the tools → the runtime: the runtime's
`src` never imports `tools/` or a tools subpath, and `tools/src` reaches the runtime only by the package's own
specifiers, never a relative path (`elmera-workspace/import-boundaries`). The example apps consume `intl` from the
workspace as any app does, and they and the docs site are leaves: no package declares one (the manifest test), and no file
outside an app imports one (`elmera-workspace/import-boundaries`). The tools reach the runtime's serializer, catalog codec and
formatter through its `/internal/*` subpaths, and the Next build plugin aliases `/internal/request-module`, which
`/server` reaches only through `/internal/request-config`'s `react-server` condition, to the app's request module. The published package is self-contained: it imports
no other `@elmeragroup` package, so a consumer installs nothing else of ours.

## Setup and checks

Use the Node version in `.node-version` (also `devEngines.runtime` in `package.json`, which pnpm
downloads when it is missing) and the pnpm version in `packageManager`. Shared dependency versions
belong in the catalog in `pnpm-workspace.yaml`, pinned exactly; use `catalog:`, `catalog:react19` and
`workspace:*` references.

The workspace type-checks with `tsrs`, a Rust port of the TypeScript 7 compiler that follows
TypeScript 7.1. `typescript` stays installed for tsdown and the frameworks' own type generation.
Type-aware Oxlint runs on tsrs too. Lint and type-check read source, never `dist`: every
workspace export map has an `elmera-source` condition pointing at `src`, which `tooling/typescript`
enables for TypeScript and the lint script passes to Node (`--conditions=elmera-source`) for the
plugins Oxlint loads from source. Run Oxlint through `pnpm lint`, which sets that and
`OXLINT_TSGOLINT_PATH=node_modules/.bin/tsrs-lint`; neither needs a build. `pnpm lint` also runs `pnpm lint:effect`,
the Effect diagnostics over the whole workspace (they fire only on Effect values), through the Effect-patched oxlint (`.oxlintrc.effect.json`;
tooling/typescript/effect.json holds the same rules for the editor). The e2e fixtures'
`type-check` drops the condition (`--customConditions null`) to read the built declarations, as
consumers do. Development needs macOS or glibc-based Linux: the Effect-patched binaries `lint:effect` runs do not support musl.

Run commands from the repository root unless stated otherwise.

```sh
pnpm install --frozen-lockfile
pnpm ci:checks     # format, lint, type-check and every package's tests (CI's checks job)
pnpm test:e2e      # fixture apps on the linked, then the packed, package, the example apps and the docs (CI's e2e job)
```

While iterating:

```sh
pnpm dev                                    # rebuild packages on change (turbo watch); serve the apps
pnpm tcw                                    # type-check in watch mode
pnpm --filter @elmeragroup/intl test        # one package's tests in watch mode
pnpm turbo run test:run --filter=@elmeragroup/intl -- conformance   # one package, one file filter
pnpm bench                                  # runtime cost, client formatter size, and the tools' cost to their hosts
```

Tests that read `dist` (public surface, the client bundle boundary) depend on `build` in the
package's `turbo.json`. Run them through turbo, as above, which builds first; `pnpm --filter`
skips the build and reads a stale `dist`. For documentation-only changes, check formatting with
`pnpm exec oxfmt --check <changed-files>`.

Report the checks run and any failures or checks you could not complete, as the gates in
[CONTRIBUTING.md](CONTRIBUTING.md#verification).

## Code conventions

Follow `.oxlintrc.json`, `.oxfmtrc.json` and the shared TypeScript configuration. Use strict types,
separate type imports and kebab-case filenames. Every configured rule is an error, never `warn`, and
every rule turned off carries a comment naming the contract it conflicts with (the manifest test
checks both). Use the formatter for layout and import ordering; lint enables no layout rule.

Fix the underlying issue before adding a lint exception. Every disable carries a `--` reason that
names the contract it guards (`elmera/require-disable-reason`), and lint reports unused disables as
errors. Use a `SAFETY:` comment where the assertion rule requires it. A file-scoped override in
`.oxlintrc.json` carries a comment that says why the file is the boundary that needs it.

There are no ADRs. A contract is enforced by a lint rule where lint can see it, because that is
the fastest feedback, and otherwise by a test; its rationale lives beside its owner in code. The
`elmera-workspace/*` rules in `tooling/lint` hold naming, the public surface, import boundaries,
global names, side-effect-free modules and committed file copies equal to their original, each
failing with its fix, and `tooling/lint/test/workspace.test.ts` holds the manifests, the catalog and
`.oxlintrc.json`. A new contract gets a rule or a test there, not a paragraph here. Track unresolved
work as GitHub issues, never in a backlog file, and cite the issue where code points at open work.

## Tests

Every new or changed test passes the authoring gate in
[the test-audit skill](.agents/skills/test-audit/SKILL.md#authoring-gate), and its answers go in the
PR's Test value section. A fix gets a test only when one passes the gate.

Assert behavior against an independently defined oracle: next-intl's hand-written expected output,
`IntlMessageFormat` itself, a package's committed `test/public-surface.json`, a committed fixture,
or a value the test states for a reason it gives. A test that computes its expectation with the
code under test, or asserts what its own mock returns, is a tautology. A cross-check between two representations that
must agree names both: the unit under test and the oracle its output must reproduce.

A test that flakes is made deterministic or deleted in the same change, never rerun or retried;
Playwright runs with `retries: 0`. Wait on a condition or drive a fake clock; a timeout is only a
hang guard. Date tests run under a host time zone that differs from the configured one, so the
configured zone is proven to win.

Each kind of test lives with its owner:

- Runtime behavior: `packages/intl/test/*.test.{ts,tsx}`.
- State machines: a model in a `*-model.test.ts`, which replays every step of it on the real code through
  `packages/intl/test/replay-model.ts`. Before changing a state machine, search the `*-model.test.ts` files for its
  function's name (`createSwitchQueue`): a change to what one does changes its model in the same PR.
- next-intl conformance: `packages/intl/test/conformance/`, with its ledger in that directory's
  README. Port a case with its expected output verbatim; count every source case once.
- Type-level contracts: `packages/intl/test/types.tsx` and `packages/intl/tools/test/types.ts`,
  `@ts-expect-error` lines that the type-check runs and never executes.
- Tools behavior, the extraction ↔ runtime differential corpus, the serializer fuzz and the lint
  rule's RuleTester cases: `packages/intl/tools/test/`.
- The workspace's own lint rules (RuleTester cases) and manifest checks: `tooling/lint/test/`.
- The workspace scripts' behavior (the release smoke check refusing a broken archive): `scripts/test/`, run by
  `pnpm test:scripts` (turbo's `//#test:scripts`, part of `ci:checks`).
- Public surface and client bundle boundary: `packages/intl/test/public-surface.test.ts` and
  `packages/intl/test/bundle-boundary.test.ts`, against the built package.
- Host integration as consumers get it: `packages/intl-e2e`, whose script builds each fixture app on
  the linked package, then on its `pnpm pack` archive installed as a real copy, and runs the
  Playwright specs in `tests/` against each build (the tsdown fixture serves no page, so its built program
  runs and its output is compared). A new host adapter or build plugin adds a fixture app there.
- The recommended setup on each host: `apps/<name>/tests`, Playwright specs against the example
  app's production build, run by its `e2e` script, and `apps/<name>/test`, its Vitest unit tests
  (pure logic and the compiled catalog, behind the catalog check). The Effect example's `tests` are
  HTTP tests against `node src/main.ts`, also its `e2e`. A change to an API an example uses updates
  the example and its specs with it.

## Public behavior and releases

The public package publishes to npm from `main` through trusted publishing, once the `RELEASE_ENABLED`
repository variable is `true`: a canary (`x.y.z-canary.<n>`) for every eligible checked push, and stable
versions through the Version Packages PR ([CONTRIBUTING.md](CONTRIBUTING.md#releases)). It ships
its `LICENSE` and a `NOTICE` with the licenses of the third-party code in its `dist`, declarations
included: for the runtime, next-intl's relative-time rules, intl-messageformat's default ICU styles and bigint
scale check, and cyrb53; for the tools, `effect` and `@effect/platform-node-shared`
bundled into `dist/tools`, the `@oxlint/plugins`, `type-fest` and `@types/json-schema` declarations inlined into
`dist/tools/oxlint.d.ts`, and po-parser, whose PO reader and writer its codec ports
(`tools/test/po-conformance/LICENSE-po-parser` beside the ported tests). Code copied or
bundled from another project gets an entry there (check the `//#region` paths in `dist` after a
dependency or bundling change), or beside the files when only tests carry it
(`test/conformance/LICENSE-next-intl`). Every runtime export, the tools' included, is listed in
`test/public-surface.json`, which lint checks against `src` and `tools/src` and the public-surface test against the
built package; change both together. `/internal/*` exists for the tools and the build plugins, and
carries no semver promise.

Bundle with tsdown and emit each tree's declarations from that tree only (`tsconfig.build.json`, `tsconfig.tools.json`). Keep runtime dependencies pinned and few:
the browser-facing runtime ships no ICU parser, and G7 proves it.

## Adding a package

The workspace grows by package, not by folders inside one, with one exception: what ships to the same
consumers in one install (the runtime and its build-time tools) is one published package, its parts in source trees
of their own that lint holds apart (`src` and `tools/src`). A new workspace package:

1. Lives in `packages/<name>` (a library or test harness), `tooling/<name>` (workspace tooling) or
   `apps/<name>` (a private app, an example or the docs site, which nothing depends on), with a kebab-case directory and
   an `@elmeragroup/<name>` name.
2. Extends a preset from `tooling/typescript` (`base.json`, `react-library.json`, `nextjs.json`,
   `internal-package.json`) and declares `tsrs` and `typescript` as `catalog:` dev dependencies.
3. Defines the scripts turbo runs, as applicable: `build`, `dev`, `type-check`, `tcw`, `test`,
   `test:run`, `ci:checks` (its type-check and tests), `e2e`, `bench`, `clean`. A task that needs
   different inputs or dependencies overrides it in the package's own `turbo.json`, which extends
   the root's and lists `^build` again.
4. Takes every dependency from the catalog. A new catalog entry is an exact version past
   `minimumReleaseAge`.
5. Maps every `exports` subpath to its source under the `elmera-source` condition, listed first.
6. If published: has `"sideEffects": false`, `types` first after the source condition, a `files`
   allowlist, a README, a `test/public-surface.json` and the test that reads it, and coverage in the e2e packed
   pass. The manifest test checks these.
7. Gets a line under [Package responsibilities](#package-responsibilities) and in the README.

## Task references

Before opening a PR, read [CONTRIBUTING.md](CONTRIBUTING.md) in full. Write the PR body from
[the PR template](.github/pull_request_template.md), filling each section and every Verification
row, in place of any generic summary format. Apply the `no-changeset` label when CONTRIBUTING.md's
release rule calls for it.

Change these instructions when durable working conventions change.
