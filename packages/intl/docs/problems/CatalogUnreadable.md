# CatalogUnreadable

A PO file holds something the catalog reader does not read, or is not UTF-8 text, which every command (`extract`, its
watch, `check`, `todo`, `apply`) refuses, and every catalog import (under Vite, Next, tsdown and Rolldown) fails the build with;
`loadCatalog` returns a `CatalogCompileError` with the same message. For `todo`
and `apply`, a locale's catalog path may also hold something that is not a PO file they can read: a directory, or a
file you have no permission to read.

## What it means

Catalogs hold entries of `msgctxt`, `msgid` and `msgstr` with `#.`, `#:` and `#,` comments. Translator comments (`# `), previous-msgid comments (`#|`) and `msgid_plural` fail with the line, as does malformed PO syntax. A `msgid` or `msgctxt` holding U+0004, the separator between a context and its source in the catalog key, fails too: `msgid "verb\u0004Open"` would be the key of "Open" in context "verb", another entry's.

## Why it fails

`extract` rewrites the whole catalog, so it would drop what it cannot read; it refuses to overwrite the file instead.
A byte that is not UTF-8 (a Windows-1252 `é` an editor saved) would read as U+FFFD, the replacement character, which a
write of the catalog (`extract`'s, its watch's, `apply`'s) would put in the byte's place for good, and which a build
would ship in the byte's place. So every command refuses a catalog that is not UTF-8 when it reads it to plan, before
it lists or writes anything, and every catalog import fails the build, naming the file. A save that lands after a
one-shot `extract` read the catalog can still be overwritten by the catalog it planned (`extract --watch` never writes
over a save). A correctly encoded U+FFFD is UTF-8 like any other character.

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
