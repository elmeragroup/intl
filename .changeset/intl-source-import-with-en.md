---
"@elmeragroup/intl": minor
---

When `en` is configured, a `?source` import (`./intl/nb.po?source`, or `./intl/en.po?source`) now fails in Vite's
`intlCatalogs()` and Next's po-loader alike, naming `en`'s PO, so the build compiles `en` from the catalog
`elmera-intl check` validates rather than from another PO's msgids; import `en`'s PO (`./intl/en.po`) instead. Without
`en` configured, `?source` compiles the msgids as English as before (#148).
