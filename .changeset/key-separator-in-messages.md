---
"@elmeragroup/intl": minor
---

U+0004 separates context and source in catalog keys. Extraction now rejects this character in either field with `ExtractFailed`. The CLI reports `CatalogUnreadable` for a PO `msgid` or `msgctxt` containing it, and the compiler refuses the catalog. This prevents two messages from silently sharing a translation. Remove U+0004 from affected declarations and PO keys. It remains valid in translations. Existing valid keys are unchanged.
