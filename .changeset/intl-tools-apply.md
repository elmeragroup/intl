---
"@elmeragroup/intl": minor
---

`elmera-intl apply [<patch file> | -] [--json]` writes a coding agent's translations into one locale's catalog from a JSON patch keyed by wire key: `{ text, basis }` fills or repairs the entry `todo` listed under that `basis` (its source, msgstr and flags), a plain string fills an empty entry, and `{ same: true }` marks the English as correct (`ignore-same`). Each entry is judged as `check` judges it and gets one result (`applied`, `unchanged`, or `rejected` with its problems, such as `EntryUnknown`, `EntryChanged` or `EntryAlreadyTranslated`), and what passes lands in one guarded write (`CatalogChanged` when another writer keeps saving). `elmera-intl explain agents` prints the new agent guide, `docs/agents.md`.
