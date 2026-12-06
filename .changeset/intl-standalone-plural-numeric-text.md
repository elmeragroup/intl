---
"@elmeragroup/intl": patch
---

A standalone `<Plural>` (outside `<T>`, or rendered by `<T>`'s fallback) now renders its English form for a count given as numeric text, as `<T>` does, where it rendered nothing: `<Plural n="3" _3="three" other="# items" />` renders `three`, and `<Plural n="2" one="# item" other="# items" />` renders `2 items`. The exact form matches the text as given (`"3.0"` is no `_3`), and the category and `#` take its number. Other text, blank text included, still renders nothing.
