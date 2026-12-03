# CatalogShared

Two locales' catalogs are one file.

## What it means

The `catalogs` pattern gives each locale a path of its own, but two of those paths reach one file: a symbolic link (`messages/sv.po -> nb.po`, a linked locale directory, or a dangling link to where another locale's catalog goes), or a hard link. The problem names both locales and both paths. `check`, `extract` and the watch's sync refuse the config before they write anything.

A write can also find it: when a directory an earlier write in the same run made lets a link reach another locale's catalog, that write is refused and the run stops there. The catalogs written before it stay written.

## Why it fails

Each locale's catalog holds that locale's translations, header and plural forms. Written through one file, each locale's write replaces the other's, and the build compiles one file for both, so one locale ships the other's text and plural rules.

## Fix

Give each locale a PO of its own: replace the link with a copy of the file, or point the `catalogs` pattern in `elmera-intl.json` at separate files, then run `elmera-intl extract`.
