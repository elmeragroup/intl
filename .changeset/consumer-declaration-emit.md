---
"@elmeragroup/intl": patch
---

A package that exports an inferred wrapper keeping this package's types, such as `useIntl()` from `/react` or `yield* CurrentIntl` from `/effect`, now emits its own declarations: each type of this package is named through a public subpath, never a private chunk (TS2883) or an `/internal/*` subpath. A peer's types, such as vite's `Plugin` or effect's `Layer`, still need the consumer's own reference to that peer, as with any library. `/core` now also exports the types `NumberStyle` (what `Formats.number` and `format.number` take), `TranslateFrom` (`t.from`) and `TranslateCall` (the call `Translate` and `/ui`'s `ReadonlyTranslate` share), and `/oxlint` exports `Plugin`, `Rule`, `RuleMeta`, `Context` and `Visitor`, the types of its plugin, its rules and each rule's `meta` and `create`. `IntlInstance` no longer declares the internal hooks `<T>` reads, so a wrapper that spreads an instance emits too; a type-only change, and instances behave as before.
