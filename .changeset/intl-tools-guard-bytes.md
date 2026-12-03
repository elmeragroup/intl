---
"@elmeragroup/intl": patch
---

The watch's sync compares a catalog's bytes, not its decoded text, before it writes, so a save that changes only bytes decoding alike (a Windows-1252 `é` where a U+FFFD stood) is no longer written over.
