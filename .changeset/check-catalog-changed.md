---
"@elmeragroup/intl": patch
---

`check` now reports `CatalogChanged` if a catalog changes between validation and compilation. This prevents two incomplete revisions from passing together. A malformed replacement also reports `CatalogChanged`. Invalid UTF-8 and I/O errors keep their existing diagnostics. Rerun the check after the files stop changing.
