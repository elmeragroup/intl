---
"@elmeragroup/intl": patch
---

`elmera-intl check` fails on a message a catalog holds twice (`CatalogDuplicateEntry`), and compiles each configured catalog from its own PO: a configured `en` from `en.po`, wherever the config lists it, where it used to compile from the first locale's.
