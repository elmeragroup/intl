# Elmera intl

Source-keyed i18n for React, from the Elmera Group. Code is written in English, as hooks or JSX; a
build step extracts the messages into PO catalogs and compiles them, and a runtime with no ICU
parser formats the compiled catalogs per locale.

## Packages

| Package                                            | Purpose                                                                                                                                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`@elmeragroup/intl`](packages/intl)               | The runtime: `<T>`, `useT`, `msg()`, `useFormat()`, one adapter per host (Next.js, TanStack Start), and `CurrentIntl` for Effect. Its build-time tools: the extractor, the `elmera-intl` CLI, PO catalogs, the compiler, build plugins and lint. |
| [`packages/intl-e2e`](packages/intl-e2e)           | Private. Fixture apps per host and their Playwright gates, on the linked and on the packed package.                                                                                                                                              |
| [`apps/next-example`](apps/next-example)           | Private. Example: the package in a Next.js App Router app on Fuse, in four languages, with Playwright specs and Vitest tests.                                                                                                                    |
| [`apps/start-example`](apps/start-example)         | Private. Example: the package in a TanStack Start app on Fuse, in four languages, with Playwright specs and Vitest tests.                                                                                                                        |
| [`apps/effect-example`](apps/effect-example)       | Private. Example: `@elmeragroup/intl/effect` in an Effect 4 HTTP API on Node, in four languages, with HTTP and Vitest tests.                                                                                                                     |
| [`apps/effect-ui-example`](apps/effect-ui-example) | Private. Example: `@elmeragroup/intl/ui` on `effect/ui`, a server-rendered page hydrated in the browser, in four languages, with Playwright specs and Vitest tests.                                                                              |
| [`apps/docs`](apps/docs)                           | Private. The documentation site: a Next.js App Router app on Fuse, its pages in MDX, previewed per PR on Azure Container Apps.                                                                                                                   |
| `tooling/typescript`                               | Private. Shared TypeScript configuration.                                                                                                                                                                                                        |
| `tooling/lint`                                     | Private. The workspace's own contracts as lint: the `elmera-workspace` oxlint plugin and manifest checks.                                                                                                                                        |

Apps depend on `@elmeragroup/intl`, one package with the runtime and its build-time tools: a bundled
app, as on Next.js or TanStack Start, uses the tools' build plugin to compile the catalogs, and a
server with no bundler, as the Effect example, imports the tools' `/compile` at runtime to compile
them at start. The tools never reach a browser, and their dependencies are the package's, so an app
installs one name (`@elmeragroup/intl-tools` was folded in before the first release and is never
published). It publishes with provenance from `main`: a canary (`x.y.z-canary.<n>`) for each
checked push, and stable versions through the Version Packages PR
([Releases](CONTRIBUTING.md#releases)).

`merge.yml`'s release jobs run only when the repository variable `RELEASE_ENABLED` is `true`. Until
the first stable release, `latest` is npm's `0.0.0-stage` placeholder: install a canary at its exact
version. Write the entry rather than using `pnpm add`:
over an existing `^0.1.0` entry, `pnpm add` keeps the caret, even with `--save-exact`, so a later
update could move it to another canary.

```sh
V=$(npm view @elmeragroup/intl@canary version) &&
  npm pkg set "dependencies.@elmeragroup/intl=$V" &&
  pnpm install
```

## Development

Requires macOS or glibc-based Linux (the Effect lint pass does not run on musl). Use the Node version in `.node-version` and the pnpm version in
`package.json`; pnpm downloads the pinned Node when it is missing.

```sh
pnpm install
pnpm dev           # rebuild packages on change; serve the example apps (ports 3030, 3031, 3032, 3034) and the docs (3033)
pnpm ci:checks     # format, lint, type-check and tests
pnpm test:e2e      # fixture apps on the linked, then the packed, package, the example apps and the docs site
```

See [AGENTS.md](AGENTS.md#setup-and-checks) for the full list of commands, and read
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request: every PR records the
[verification gates](CONTRIBUTING.md#verification) it ran.

## License

[MIT](LICENSE). `@elmeragroup/intl` ships a [NOTICE](packages/intl/NOTICE) with the licenses of the
third-party code in its build (from next-intl and cyrb53 in the runtime; effect, po-parser
and the inlined lint plugin declarations in the tools), and its next-intl
conformance tests carry next-intl's license beside them
([LICENSE-next-intl](packages/intl/test/conformance/LICENSE-next-intl)).
