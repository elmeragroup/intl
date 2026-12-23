# TranslationMissing

A catalog entry has no translation.

## What it means

The entry's msgstr is empty. When other locales inherit from this one (`inherits` in `elmera-intl.json`), it is reported here alone, though they may leave it empty too.

## Why it fails

An untranslated entry renders its English source in the locale, and in each that inherits it.

## Fix

Write the translation in the msgstr, keeping the source's placeholders and tags, then run `elmera-intl extract`.

## Example

```po
msgid "Hello {name}"
msgstr ""
```

Translated:

```po
msgid "Hello {name}"
msgstr "Hei {name}"
```
