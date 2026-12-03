# CatalogUnreadable

A PO file holds something the catalog reader does not read, or, for `todo`, a locale's catalog path holds something
that is not a PO file it can read: a directory, or a file you have no permission to read.

## What it means

Catalogs hold entries of `msgctxt`, `msgid` and `msgstr` with `#.`, `#:` and `#,` comments. Translator comments (`# `), previous-msgid comments (`#|`) and `msgid_plural` fail with the line, as does malformed PO syntax.

## Why it fails

`extract` rewrites the whole catalog, so it would drop what it cannot read; it refuses to overwrite the file instead.

## Fix

Remove the construct the problem names. Plurals are ICU messages in one `msgid` (`{count, plural, one {…} other {…}}`), not `msgid_plural`. For a path that is not a readable PO file, put the locale's PO there (move the directory away and run
`elmera-intl extract`), or make the file readable.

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
