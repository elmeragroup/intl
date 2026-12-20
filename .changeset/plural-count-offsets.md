---
"@elmeragroup/intl": patch
---

`apply` and `check` now report `PluralCountDropped` when a plural offset makes two counts the source distinguishes render the same text. For example, under `offset:1`, `=1 {{n, number} treff}` and `other {# treff}` both render “1 treff” for 1 and 2. Use `{n, number}` in both arms to display the original count. Each number is compared as the runtime formats it, so a source that renders such counts alike, as `=1 {1 hit}` beside `other {# hit}` does, still lets its translation do so.
