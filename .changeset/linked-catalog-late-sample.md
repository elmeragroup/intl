---
"@elmeragroup/intl": patch
---

Sync a linked catalog that is saved while `extract --watch` or Vite dev starts, even when a sync failed on an I/O error (a directory at the catalog's path, a source it could not read) and the watch first looks at the catalog only after the save. Before, that save went unseen until another change started a sync.
