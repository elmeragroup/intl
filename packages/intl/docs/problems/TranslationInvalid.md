# TranslationInvalid

A translation is not valid ICU MessageFormat.

## What it means

The msgstr does not parse: an unclosed `{`, a plural without `other`, a misspelled argument type. The problem's message carries the parser's reason.

## Why it fails

The catalog cannot compile, so the build fails on it.

## Fix

Fix the msgstr in the catalog. A literal `{` or `}` is quoted with apostrophes (`'{'`).

## Example

```po
msgid "{count, plural, one {# file} other {# files}}"
msgstr "{count, plural, one {# fil} other {# filer}"
```

Fixed:

```po
msgid "{count, plural, one {# file} other {# files}}"
msgstr "{count, plural, one {# fil} other {# filer}}"
```
