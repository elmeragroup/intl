---
"@elmeragroup/intl": patch
---

`extract` and the watch's sync write each PO atomically: the text goes to a hidden `.elmera-intl.<pid>.<random>.tmp` file beside the catalog, flushed and renamed onto it, so an interrupted process leaves the old catalog or the new one, never part of one. A symbolic link stays a link to the rewritten file, a catalog keeps its mode, and a read-only catalog is still refused with `EACCES`. The watch and the source scan ignore those temporary files, so a catalog under an include root no longer starts a second, empty sync.
