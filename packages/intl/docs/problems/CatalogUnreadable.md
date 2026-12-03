# CatalogUnreadable

A PO file holds something the catalog reader does not read, or, for `todo` and `apply`, a locale's catalog path holds
something that is not a PO file they can read: a directory, a file you have no permission to read, or a file that is
not UTF-8 text.

## What it means

Catalogs hold entries of `msgctxt`, `msgid` and `msgstr` with `#.`, `#:` and `#,` comments. Translator comments (`# `), previous-msgid comments (`#|`) and `msgid_plural` fail with the line, as does malformed PO syntax.

## Why it fails

`extract` rewrites the whole catalog, so it would drop what it cannot read; it refuses to overwrite the file instead.
`apply` writes the catalog too, and a byte that is not UTF-8 (a Windows-1252 `é` an editor saved) reads as U+FFFD, the
replacement character, which its write would put in the byte's place for good, so `todo` and `apply` refuse such a
catalog before they list or write anything.

## Fix

Remove the construct the problem names. Plurals are ICU messages in one `msgid` (`{count, plural, one {…} other {…}}`), not `msgid_plural`. For a path that is not a readable PO file, put the locale's PO there (move the directory away and run
`elmera-intl extract`), or make the file readable. For a file that is not UTF-8 text, save it as UTF-8 (your editor's
"save with encoding", or `iconv -f WINDOWS-1252 -t UTF-8`), checking that each accented letter came through.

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
