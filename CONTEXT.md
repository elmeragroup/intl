# Intl

Source-keyed internationalization for React apps: code is written in English, a build step extracts
and compiles the messages, and a parser-free runtime formats them per locale.

## Language

**Runtime**:
The part of `@elmeragroup/intl` that reaches apps' bundles and browsers (`src/`, built to `dist`): `<T>`, `useT`,
the formatter and the host adapters. It has no ICU parser.

**Tools**:
The build-time part of the same package (`tools/src/`, built to `dist/tools`): the extractor, the `elmera-intl` CLI,
the compiler, the build plugins, lint and the Vitest check. They run in Node and never reach a browser.
_Avoid_: intl-tools (the package they were before they were folded in)

**Source**:
The English text of a message as written in code, after whitespace collapses and elements become
positional tags (`<x0>`). With an optional context, it is the message's identity.
_Avoid_: key, id, message id

**Context**:
A literal string that tells two messages with the same source apart.

**Key**:
The serialized source plus context, as the PO file lists it for translators.
_Avoid_: id

**Wire key**:
The short hash of the key that a compiled catalog is indexed by and the runtime computes per call.
A serializer or hash change bumps `SERIALIZER_VERSION`.
_Avoid_: key, id

**Extraction**:
Reading messages out of source files. Deny-by-default: in a file that imports the runtime, only the
documented forms are allowed, and anything else fails extraction and lint, naming the fix.

**Residual**:
A form the extraction contract knowingly does not catch, listed with the reason it is left.

**Catalog**:
One locale's translations: a PO file, written by `elmera-intl extract` and edited by translators.
_Avoid_: messages file, dictionary

**Compiled catalog**:
A catalog after the compiler has parsed every ICU message into the runtime's IR and keyed it by
wire key. Only a compiled catalog reaches the runtime, which has no ICU parser.
_Avoid_: bundle, JSON messages

**Check**:
`elmera-intl check`: proves the catalogs are in sync with the source and that every message compiles
and dry-formats with the app's formats.

**Catalog preflight**:
What the to-do list (`elmera-intl todo`) and `apply` prove about one locale's catalog before they hand out or write
work: the locale is exactly a configured one and not `en`, and its PO is its own, exists, parses, carries the current
serializer header and holds each message once under a wire key of its own.

**Basis**:
A short hash of an entry's source (its context and msgid), msgstr and flag set that the to-do list hands out with every
item, so `apply` writes a fill or a repair only into the entry the agent saw, even where two sources share a wire key.

**Site**:
Where code declares a message: a file, a 1-based line and a 0-based column, as the to-do list points an agent at it.
_Avoid_: reference (the PO's `#:` file list)

**Host**:
The framework an app runs on (Next.js, TanStack Start). Each host has one subpath adapter in the
runtime and one build plugin in the tools.
_Avoid_: platform, integration

**Request config**:
How the server half of the runtime (`getIntl`, `getT`, `getFormat`, the server `<T>`) reads the current
request's locale, catalog, time zone and formats. On Next it is the app's request module,
`intl/request.ts`, whose default export is `createRequestConfig(adapter)`; `withIntl` aliases the
runtime's `/internal/request-module` to it, which only the `react-server` branch of `/internal/request-config` imports,
so no page, layout, action or route imports setup code and no client chunk holds the adapter.
_Avoid_: configure step, setup import

**CurrentIntl**:
The Effect service `@elmeragroup/intl/effect` exports: its value is the request's or job's `IntlInstance`, read with
`const { t } = yield* CurrentIntl` and provided per request by `CurrentIntl.provide(options)` or once by
`CurrentIntl.layer(options)`.
_Avoid_: Intl (it shadows the global), translator service

**Fixture app**:
A minimal app per host in `packages/intl-e2e`, built and driven by Playwright (or run, where the host
serves no pages) to prove the package works as a consumer gets it.

**Example app**:
An app in `apps/` that shows the recommended setup of the package, for readers to copy: one per
host, and one for `CurrentIntl` in an Effect HTTP API with no host. Its specs prove it works as it
runs (Playwright on a host's production build, HTTP requests to the Effect example's process); the
fixture apps, not the examples, are the package's test corpus.
_Avoid_: demo, sample, playground

**Linked pass / packed pass**:
The two ways a fixture app consumes the package: through a workspace link, or from its `pnpm pack`
archive installed as a real copy, as npm users get it.

**Oracle**:
The independently defined expectation a test reproduces, such as next-intl's expected output or
`IntlMessageFormat` itself.

**Deliberate difference**:
A conformance case where the runtime's output differs from next-intl's on purpose; the ledger names
both outputs.
_Avoid_: deviation, known bug

**Gate**:
One rung of the verification ladder in CONTRIBUTING.md (G0–G9), recorded per PR as run, n/a or not
run.
