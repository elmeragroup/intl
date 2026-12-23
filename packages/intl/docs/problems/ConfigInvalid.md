# ConfigInvalid

`elmera-intl.json` is missing, is not JSON, or holds a value the tools do not accept.

## What it means

The problem's message names the field and what is wrong with it: a missing `include`, `catalogs` without `{locale}`, a locale `Intl.getCanonicalLocales` refuses or one listed twice, a `..` after the first `{locale}` segment, an `inherits` entry that names a locale `locales` does not list, `en`, the locale itself, one that inherits too, or one of another language or other plural rules, or the file not being readable.

## Why it fails

Every tool reads one config: `extract`, `check`, the watch and the build plugins. They refuse to guess at a config they cannot read.

## Fix

Write `elmera-intl.json` as the problem's fix shows, for example:

```json
{ "include": ["src/**/*.{ts,tsx}"], "catalogs": "messages/{locale}.po", "locales": ["nb", "sv"] }
```
