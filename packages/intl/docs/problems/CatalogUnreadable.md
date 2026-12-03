# CatalogUnreadable

A PO file holds something the catalog reader does not read.

## What it means

Catalogs hold entries of `msgctxt`, `msgid` and `msgstr` with `#.`, `#:` and `#,` comments. Translator comments (`# `), previous-msgid comments (`#|`) and `msgid_plural` fail with the line, as does malformed PO syntax.

## Why it fails

`extract` rewrites the whole catalog, so it would drop what it cannot read; it refuses to overwrite the file instead.

## Fix

Remove the construct the problem names. Plurals are ICU messages in one `msgid` (`{count, plural, one {…} other {…}}`), not `msgid_plural`.

## Example

```po
# Keep it short
msgid "Open"
msgstr "Åpen"
```

Fixed (the note moved out of the catalog, or into the source as a context):

```po
msgid "Open"
msgstr "Åpen"
```
