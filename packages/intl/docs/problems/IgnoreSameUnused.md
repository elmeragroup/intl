# IgnoreSameUnused

An entry is flagged `ignore-same`, and its translation differs from the source.

## What it means

The `#, ignore-same` flag says the English is correct in this locale on purpose. The msgstr is no longer the English source, so the flag says something untrue.

## Why it fails

A stale flag would hide a later regression: if the translation is ever set back to English by mistake, `TranslationIdenticalToSource` stays silent.

## Fix

Remove `ignore-same` from the entry's `#,` flags.

## Example

```po
#, ignore-same
msgid "Status"
msgstr "Tilstand"
```

Fixed:

```po
msgid "Status"
msgstr "Tilstand"
```
