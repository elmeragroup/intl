---
"@elmeragroup/intl": minor
---

`elmera-intl check` dry-formats every source and translation beside its other rules, so a translation that throws is reported in the same run as the catalog's other problems, not only once they are fixed. `#, ignore-same` now answers only `TranslationIdenticalToSource`: a flagged msgstr identical to its source is still parsed and dry-formatted in its locale.
