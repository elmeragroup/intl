---
"@elmeragroup/intl": patch
---

`extract`, the watch's sync and `check` now refuse a config whose locales' catalogs are one file, through a symbolic link (a dangling one included) or a hard link, with `CatalogShared`, naming both locales, and write nothing (#120). Before, `extract` and the watch wrote the file once per locale in turn, leaving the last locale's catalog for all of them, and `check` passed it. A write whose path reaches another locale's catalog through a directory an earlier write in the same run created is refused the same way, the writes before it standing.
