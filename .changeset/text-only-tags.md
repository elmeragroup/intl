---
"@elmeragroup/intl": minor
---

Extraction now reports `ExtractFailed` for ICU tags in `t()`, `.t()` and `msg()`, including tags inside selector arms. Previously these calls could pass `check` and throw `MissingValueError` when rendered. Use `<T>` for rich content or quote literal markup, as in `t("Press '<kbd>'Esc'</kbd>'")`.
