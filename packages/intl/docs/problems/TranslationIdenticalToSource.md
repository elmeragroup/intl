# TranslationIdenticalToSource

A translation is exactly its English source.

## What it means

The msgstr equals the msgid, compared exactly.

## Why it fails

An msgstr left in English renders English in the locale, and usually means the entry was copied rather than translated.

## Fix

Translate it. When the English is correct in the locale (a loanword, a name, placeholders only), flag the entry `#, ignore-same`, Weblate's flag for the same check. The flag answers this check alone: the msgstr is still parsed and dry-formatted in the locale, like any other translation.

## Example

```po
msgid "Open"
msgstr "Open"
```

Translated:

```po
msgid "Open"
msgstr "Åpen"
```

Or English on purpose:

```po
#, ignore-same
msgid "{name}"
msgstr "{name}"
```
