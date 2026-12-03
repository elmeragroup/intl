# CatalogShared

Two locales' catalogs are one file.

## What it means

The `catalogs` pattern gives each locale a path of its own, but two of those paths reach one file: a symbolic link (`messages/sv.po -> nb.po`, a linked locale directory, or a dangling link to where another locale's catalog goes), or a hard link. The problem names both locales and both paths. `check`, `extract` and the watch's sync refuse the config before they write anything.

A write can also find it: when a directory an earlier write in the same run made lets a link reach another locale's catalog, that write is refused and the run stops there. The catalogs written before it stay written.

## Why it fails

Each locale's catalog holds that locale's translations, header and plural forms. Written through one file, `extract` and the watch write one locale's catalog over the other's, so the translations of the locale written first are lost. The build ships no locale another's plural rules: it refuses a catalog import whose real path is several locales' catalogs, and compiles a hard-linked file with each locale's own rules.

## Fix

Give each locale a PO of its own: replace the link with a copy of the file, or point the `catalogs` pattern in `elmera-intl.json` at separate files, then run `elmera-intl extract`.
