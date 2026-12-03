# ExactCaseDropped

The source has an exact `=N` case the translation does not keep.

## What it means

A source plural or selectordinal arm keyed `=N` (`=0 {no messages}`, `_0` on `<Plural>`) renders when its argument is exactly N, and the translation, given the same values, renders no `=N` arm of a selector of the same kind on that argument. The problem names the key and one set of values on which it happens.

`check` evaluates both messages as the runtime dispatches them, over every path through their nested plurals and selects (each combination of values that select different arms), with the source's and the translation's selectors together: a translation `select` on an argument the source only prints is visited in each of its branches. The translation may add exact cases, and may nest its selectors differently: an `=0` the source repeats in two nested plurals is kept by one `=0` the translation hoists to the outside. `=1` on a `plural` does not keep `=1` on a `selectordinal`, which counts something else. A value a negative `offset` shifts below zero is visited too, since the runtime dispatches it: under `offset:-2`, an English `one` arm renders at -1. The rule stands down for a locale whose plural rules Node does not have, since it would dispatch the translation by another language's, for an entry with more than 256 paths, and for an argument with more than 4096 values to try (each distinct `offset` on it adds the sample shifted by it, beside the unshifted one: four offsets far apart pass the bound).

## Why it fails

The source author gave that number its own words, "No messages" instead of "0 messages"; without the case the translation renders its general form for it ("0 meldinger").

## Fix

Add the `=N` arm to the translation's selector, in every branch that renders for that value.

## Example

```po
msgid "{n, plural, =0 {No messages} one {# message} other {# messages}}"
msgstr "{n, plural, one {# melding} other {# meldinger}}"
```

Fixed:

```po
msgid "{n, plural, =0 {No messages} one {# message} other {# messages}}"
msgstr "{n, plural, =0 {Ingen meldinger} one {# melding} other {# meldinger}}"
```
