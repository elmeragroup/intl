---
"@elmeragroup/intl": patch
---

`vite build --watch` with `intlCatalogs()` alone now rebuilds when only a PO file changes, for a plain or `?source` import, so the bundle no longer keeps a stale catalog. The watch follows saves at the PO's path, an editor's write-and-rename included, and a `?source` import whose PO failed to compile or could not be read rebuilds once a save repairs it.
