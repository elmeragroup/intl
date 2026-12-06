---
"@elmeragroup/intl": patch
---

A one-shot `extract` no longer writes over a catalog it read as absent when its write's checks find a file there (#187): another writer created it, or a directory an earlier write in the same run made lets the locale's link reach a file, as `sv/catalog.po -> ../da/../stored/catalog.po` does once da's write makes `messages/da/`. Before, `extract` replaced that file's translations with the catalog it had planned from nothing, and exited clean. It now stops there with `CatalogChanged`, exit 1, the catalogs written before it standing (as it does when the link leads elsewhere by the write); run `extract` again, which reads what is there now. The directory case is always caught, as the directory is made before those checks; a file another process creates between the write's last check and its rename is still replaced. A catalog that existed at the read is still written over, as before.
