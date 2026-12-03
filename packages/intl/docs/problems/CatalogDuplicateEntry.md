# CatalogDuplicateEntry

A locale's catalog holds one message more than once.

## What it means

Two entries share a msgid and a msgctxt (none, or the same one), so they are one message. `extract` never writes a catalog like this; a hand edit or a merge of two branches does. The problem names the message's key; `check` fails on it, and `todo` and `apply` refuse the catalog before they list or write anything.

## Why it fails

Each tool reads such a catalog its own way: `extract` keeps the last of the entries and drops the others, so a translation in a dropped entry is lost on the next `extract`; the compiler, and with it the build plugins and the loaders, rejects the catalog, since both entries claim the one wire key; a PO editor may show both. Work handed out against one of the entries could be written to the other.

## Fix

Delete all but one of the message's entries, keeping the msgstr you want, then run `elmera-intl extract`.

## Example

```po
msgid "Order {id}"
msgstr "Ordre {id}"

msgid "Order {id}"
msgstr "Bestilling {id}"
```

Keep one of the two entries.
