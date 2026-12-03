# CatalogDuplicateEntry

A locale's catalog holds one message more than once.

## What it means

Two entries share a msgid and a msgctxt (none, or the same one), so they are one message. `extract` never writes a catalog like this; a hand edit or a merge of two branches does. The problem names the message's key; `check` fails on it, and `todo` and `apply` refuse the catalog before they list or write anything.

## Why it fails

Each tool reads such a catalog its own way: `extract` and the compiler keep one of the entries and drop the other, a PO editor may show both, and a translation in the dropped entry is lost on the next `extract`. Work handed out against one of the entries could be written to the other.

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
