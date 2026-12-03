---
"@elmeragroup/intl": patch
---

`elmera-intl check` no longer judges translations in `en.po` when the config lists `en`: the compiler renders `en` from its msgids, so an untranslated `en.po` passes once it is in sync with the sources, and the loop `todo` reports done ends with `check` passing.
