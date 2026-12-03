# TranslationInvalid

A translation is not valid ICU MessageFormat.

## What it means

The msgstr does not parse: an unclosed `{`, a plural without `other`, a misspelled argument type. The problem's message carries the parser's reason. `apply` also rejects text that is not well-formed Unicode, a lone surrogate (`"\ud800"` in the patch's JSON), with this problem: the catalog is written as UTF-8, which cannot hold one, so the text read back would differ from the text sent.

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
