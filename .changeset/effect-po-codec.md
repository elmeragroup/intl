---
"@elmeragroup/intl": patch
---

The PO reader and writer are now the tools' own Effect `Schema` codec, replacing the `po-parser` dependency with `effect` (4.2.0), which the tools' build bundles. Catalogs read and write as before: the same GNU msgcat reading, held by po-parser 2.2.0's ported test suite and its recorded output (`tools/test/po-conformance`).
