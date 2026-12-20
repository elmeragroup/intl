---
"@elmeragroup/intl": patch
---

The PO reader now accepts tabs and other GNU gettext whitespace after keywords, and `msgctxt` directly followed by a quoted string. Several quoted strings on such a line are joined, as GNU gettext joins them (`msgctxt"status" "verb"` is `statusverb`). Previously a skipped context could make `extract` overwrite a different entry’s translation. A `msgctxt` with no string now reports an error.
