---
"@elmeragroup/intl": minor
---

The runtime formats messages from compiled IR with its own evaluator, no longer through `intl-messageformat`, so the
browser bundle ships no FormatJS code. `compileCatalog` emits each structured message as compact executable IR over
deduplicated style pools, and the runtime caches `Intl` formatters, plural categories and integer outputs per locale,
all bounded. Output matches `IntlMessageFormat` and next-intl as before. Catalogs move to version 2: the runtime
rejects a catalog an earlier version compiled, so rebuild them with this one. The internal
`@elmeragroup/intl/internal/formatter` subpath is removed (`/internal/*` carries no semver promise).
