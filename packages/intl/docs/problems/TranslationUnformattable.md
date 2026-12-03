# TranslationUnformattable

A translation throws when formatted in its locale.

## What it means

The msgstr parses, but the compiler's dry-format throws for a value it may receive: an option `Intl` rejects, such as an unknown currency in a number skeleton, a bad time zone, or an invalid style.

## Why it fails

The page would throw at runtime when it renders this message in the locale.

## Fix

Fix the msgstr in the catalog so that `Intl` accepts its options.

## Example

```po
msgid "Total {amount, number, ::currency/EUR}"
msgstr "Totalt {amount, number, ::currency/EURO}"
```

Fixed:

```po
msgid "Total {amount, number, ::currency/EUR}"
msgstr "Totalt {amount, number, ::currency/EUR}"
```
