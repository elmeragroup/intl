---
"@elmeragroup/intl": patch
---

`vite build --watch` with `intlCatalogs()` alone now rebuilds when only a PO file changes, for a plain or `?source` import, so the bundle no longer keeps a stale catalog. The watch follows the PO file the import resolves to: an in-place save, and an editor's write-and-rename of that file. A `?source` import whose PO failed to compile or could not be read rebuilds once a save repairs it.
