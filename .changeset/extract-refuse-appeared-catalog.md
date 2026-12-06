---
"@elmeragroup/intl": patch
---

A one-shot `extract` no longer writes over a catalog that did not exist when it read the catalogs and exists by the time it writes it (#187): another writer created it, or a directory an earlier write in the same run made lets the locale's link reach a file, as `sv/catalog.po -> ../da/../stored/catalog.po` does once da's write makes `messages/da/`. Before, `extract` replaced that file's translations with the catalog it had planned from nothing, and exited clean. It now stops there with `CatalogChanged`, exit 1, the catalogs written before it standing; run `extract` again, which reads what is there now. A catalog that existed at the read is still written over, as before.
