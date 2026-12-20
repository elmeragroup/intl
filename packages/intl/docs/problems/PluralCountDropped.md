# PluralCountDropped

A translation renders the same text for counts the source distinguishes. It may omit the count or display the same number after applying a plural offset.

## What it means

The source tells its counts apart: for each, it renders text no other count renders, by showing the count (`#`, `{n}` or `{n, number}`) or by words of its own (`one {One goal}`, `=0 {No goals}`). A translation renders the same text for two or more of those counts (`other {Ziele}`). The problem names the two smallest counts it renders that text for and where it renders it: the innermost arm of a plural on the argument both counts take (`one` covering 0 and 1 in Portuguese, where 0 is `one`, or `other` covering 0 and 2 in Russian when the translation lacks the `few` and `many` arms those counts fall through from); each count's own arm when they take none in common (`=0 {Uma meta}` for 0 and `one {Uma meta}` for 1); or, where the translation has no plural on the argument there, the arm of another argument's selector where it went missing: the innermost arm enclosing that text whose selector mentions the argument in another arm (`compact {In der Warteschlange}` where `view` is `compact`, and another arm holds the plural), or the whole message when no such arm encloses it.

`check` selects an exact `=N` arm first, then the locale’s category for the count minus the offset, then `other`. It uses English rules for the source and the translation’s locale for the translation. It compares literal text, tags and the displayed count while holding other arguments fixed.

`{n, number}` displays the original count. A `#` displays the count minus the offset of its enclosing plural. Under `offset:1`, `=1 {{n, number} treff}` displays 1 and `other {# treff}` displays 2 − 1 for a count of 2. Both render “1 treff”. So does a literal `=1 {1 treff}` beside that `other`, so the problem then names one count's arm without the count and the other's with it. An unusually large offset can also round two counts to the same number. The check compares every display, so a second number that distinguishes the counts still matters. Where any number it compares displays under an offset, of the count or of another argument, it formats each number as the runtime does, in each side's locale and style (the app's `formats` included), with every other argument at one value per combination: a literal `=1 {1 hit}` and `other {# hit}` under `offset:1` both render “1 hit”.

A count can appear inside a tag, outside its plural, or in an enclosing arm. A `#` inside a nested `select` is literal text. Two arms can render the same text, so the check compares their output even when they take different paths.

Every other argument is held at one value at a time: each combination of the values that select different arms, of the source's and the translation's selectors together, so a branch of a `select` is judged on its own. Where the source itself renders one text for several counts (`one {# ticket} other {tickets}`, or `hide {Goals}` in one branch of a `select`), the translation may too.

The counts are a sample, 0 to 1000, 1,000,000 and 2,000,000, and each of those plus the plural's `offset`, where the sum is not negative. The sample is a witness, not a proof: an arm that passes may still read wrong for a count outside it. Negative and fractional values are no counts, so they are outside it. The rule stands down for a locale whose plural rules Node does not have, for an entry with more than 256 combinations of values that select different arms, and for an argument with more than 4096 values to try: each distinct `offset` on it adds the sample shifted by it, beside the unshifted sample, so a few nearby offsets stay near a thousand values, while four offsets far apart pass the bound.

## Why it fails

A reader of the translation cannot tell how many: "Ziele" for 0, 2 and 1000 goals alike, where the English says "0 goals", "2 goals" and "1,000 goals".

## Fix

Show the count in the arm (`#`, or `{n, number}`), or give the counts it covers arms of their own: the locale's categories (Russian `few` and `many`), or an exact `=N` for one number (`=0 {keine Ziele}`). If applying an offset makes two counts display the same number, use `{n, number}` to display the original count. Where the check formats the numbers it compares, a style that rounds, such as `::compact-short`, can also display two counts alike without any offset; show each count in full with an unrounded `{n, number}`.

## Example

```po
msgid "{n, plural, one {# goal} other {# goals}}"
msgstr "{n, plural, one {# Ziel} other {Ziele}}"
```

Fixed:

```po
msgid "{n, plural, one {# goal} other {# goals}}"
msgstr "{n, plural, one {# Ziel} other {# Ziele}}"
```
