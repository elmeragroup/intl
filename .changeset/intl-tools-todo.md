---
"@elmeragroup/intl": minor
---

`elmera-intl todo [--locale <locale> [--limit <n>]] [--json]` lists the translation work a coding agent picks up: each locale's count, or one locale's untranslated and failing entries with their wire key, source, tags, sites in code, problems, the locale's plural categories and a `basis` on every item, which pins the entry's source and translation state. It refuses (exit 1) a locale that is not configured or is `en`, a catalog that is missing, unreadable, stale, shared, holds a message twice (`CatalogDuplicateEntry`) or lacks a source message, and any source problem.
