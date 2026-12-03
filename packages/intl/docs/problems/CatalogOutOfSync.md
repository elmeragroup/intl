# CatalogOutOfSync

A catalog and the sources disagree: a message is missing from the catalog, or an entry is one no source uses.

## What it means

The problem's message says which: `message missing from the catalog` (a source declares it, the PO lacks it) or `catalog entry no source uses` (the PO has it, no source declares it). `extract --watch` adds entries and never removes them, so it leaves the second kind behind.

## Why it fails

A missing entry renders English in the locale; an obsolete one is translation work nobody sees, and keeps text a translator may still be paying attention to.

## Fix

Run `elmera-intl extract`. It adds every missing message, untranslated, and drops the entries no source uses, keeping every other translation and flag.

## Example

```po
msgid "Order {id}"
msgstr "Ordre {id}"

msgid "Old button label"
msgstr "Gammel knapp"
```

With no source left using `Old button label`, `extract` drops that entry.
