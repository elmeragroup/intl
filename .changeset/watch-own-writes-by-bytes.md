---
"@elmeragroup/intl": patch
---

`extract --watch` now recognises a translator's copy of one catalog over another during a sync as an edit: it keeps
the copy and syncs that catalog again. Before, a copy of a catalog the sync had just written could be taken for the
sync's own write, so the sync wrote over it, or never synced that catalog again. That happened when the copied catalog
was new (nb.po created by the sync and copied over an existing sv.po), or when both catalogs held the same content as
the sync began. A sync now compares each catalog only with the bytes it left at that catalog's path: the bytes it wrote
there, or, for a catalog it did not need to write, the bytes it read there. As before, a save that lands between a
write's last check of the catalog and its rename can still be overwritten.
