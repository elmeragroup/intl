# PluralCountDropped

A translation's plural arm renders one text for several counts without showing the count, where the source tells them apart.

## What it means

The source tells its counts apart: for each, it shows the count, with `#` or `{n, number}`, or renders words no other count renders (`one {One goal}`, `=0 {No goals}`). A translation's arm (`other {Ziele}`) renders the same words for two or more of those counts, and nothing it renders on the way says which count it is. The problem names the selector, the arm and two of the counts it covers: `one` also covering 0 and 1 in Portuguese, where 0 is `one`, or `other` covering 0 and 2 in Russian when the translation lacks the `few` and `many` arms those counts fall through from.

`check` evaluates both messages as the runtime dispatches them: a selector takes an exact `=N` arm, else the arm of its locale's category for the count (minus any `offset`), else `other`; the source by English rules, the translation by its locale's. It follows every path through nested plurals and selects, on both sides, so an arm behind an outer `=5000`, or in one branch of a `select`, is judged like any other. The count is shown when the text rendered on that path holds a `#` bound to a plural on the same argument, whichever one and at any `offset` (an outer plural's `#` shows it inside an inner plural's arm), or `{n}` or `{n, number}` anywhere: inside the arm, beside the plural or beside an arm enclosing it, inside a tag. A `#` inside a nested `select` is literal text and shows nothing.

The counts are a sample, 0 to 1000, 1,000,000 and 2,000,000, and each of those plus the plural's `offset`, where the sum is not negative. The sample is a witness, not a proof: an arm that passes may still read wrong for a count outside it. Negative and fractional values are no counts, so they are outside it.

The comparison is per set of values, path by path. A count counts against the translation's arm only where the source, given the same values, tells it apart; where the source itself renders one text for several counts without showing the count (`one {# ticket} other {tickets}`, or `hide {Goals}` in one branch of a `select`), the translation may too. And two counts fail the arm only when they render the same text: the same arm of every selector on the way, so an inner `=0` under `one` gives 0 words of its own. It stands down for a locale whose plural rules Node does not have, and for an entry with more than 256 paths through its selectors (one per combination of the values that select different arms).

## Why it fails

A reader of the translation cannot tell how many: "Ziele" for 0, 2 and 1000 goals alike, where the English says "0 goals", "2 goals" and "1,000 goals".

## Fix

Show the count in the arm (`#`, or `{n, number}`), or give the counts it covers arms of their own: the locale's categories (Russian `few` and `many`), or an exact `=N` for one number (`=0 {keine Ziele}`).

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
