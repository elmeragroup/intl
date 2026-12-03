# PluralCategoryUnreachable

A plural arm is keyed by a category its locale never selects.

## What it means

A `plural` or `selectordinal` arm, in a source or a translation, is keyed by a CLDR plural category (`zero`, `one`, `two`, `few`, `many`) that the locale's plural rules never produce for that kind of plural. English cardinal plurals select only `one` and `other`, and Norwegian Bokmål's the same; Polish has `few` and `many`, Finnish has neither. The problem's message lists the categories the locale does select. Exact keys (`=0`) and `other` always apply.

`check` stands down for a locale whose plural rules Node does not have (`Intl.PluralRules.supportedLocalesOf` lists none), whatever the host's default locale, since it would judge with another language's.

## Why it fails

No count ever selects the arm, so its text never renders: a count the author meant for it (`zero` for nothing, in English) renders the `other` arm instead.

## Fix

Remove the arm, or key it as the exact number it means (`=0` for zero; `_0` on `<Plural>`, which accepts only `one`, `other` and exact forms). Write one arm per category the locale lists.

## Example

```po
msgid "{n, plural, one {# item} other {# items}}"
msgstr "{n, plural, one {# vare} few {# varer} other {# varer}}"
```

Fixed:

```po
msgid "{n, plural, one {# item} other {# items}}"
msgstr "{n, plural, one {# vare} other {# varer}}"
```
