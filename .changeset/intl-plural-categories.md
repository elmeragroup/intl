---
"@elmeragroup/intl": minor
---

`<Plural>` takes only the forms English selects: `zero`, `two`, `few` and `many` are type errors, and the extractor and lint fail them naming the fix (`_0` for exactly zero). `elmera-intl check` fails a plural or selectordinal arm, in a source or a translation, keyed by a category its locale never selects, as `PluralCategoryUnreachable` (Norwegian `few`, English `zero`); the build loaders compile such an arm as before.
