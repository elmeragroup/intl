---
"@elmeragroup/intl": minor
---

A locale can inherit from another: `"inherits": { "nb-x-guen": "nb" }` in `elmera-intl.json` gives `nb-x-guen` the translations of `nb` wherever its own catalog has none. A `*.po` import compiles both and depends on both, so a save of either reaches it. `check` reports a message missing from both once, against `nb`, and `todo` lists none of them for `nb-x-guen`. To word one differently there, send it through `apply` while `nb`'s `todo` still lists it, or write its msgstr in `nb-x-guen.po`. `loadCatalog` takes the inherited PO's path as `inherits`, and `compileCatalog` its text as `inheritedPo`. Without an entry nothing changes, also for an app that lists both `pt` and `pt-BR`.
