# PluralCountDropped

A translation's plural arm renders one text for several counts without showing the count, where the source tells them apart.

## What it means

The source tells its counts apart: for each, it renders text no other count renders, by showing the count (`#`, `{n}` or `{n, number}`) or by words of its own (`one {One goal}`, `=0 {No goals}`). A translation renders the same text for two or more of those counts (`other {Ziele}`). The problem names the two smallest counts it renders that text for and where it renders it: the innermost arm of a plural on the argument both counts take (`one` covering 0 and 1 in Portuguese, where 0 is `one`, or `other` covering 0 and 2 in Russian when the translation lacks the `few` and `many` arms those counts fall through from); each count's own arm when they take none in common (`=0 {Uma meta}` for 0 and `one {Uma meta}` for 1); or, where the translation has no plural on the argument there, the arm of another argument's selector where it went missing: the innermost arm enclosing that text whose selector mentions the argument in another arm (`compact {In der Warteschlange}` where `view` is `compact`, and another arm holds the plural), or the whole message when no such arm encloses it.

`check` renders both messages for each count as the runtime dispatches them: a selector takes an exact `=N` arm, else the arm of its locale's category for the count (minus any `offset`), else `other`; the source by English rules, the translation by its locale's. The text is the literal text as written, the count where the message displays it, and every other argument as a placeholder, tags around their content. An argument shown as a number is the number the runtime formats, however it is written: a `#` on a plural without an `offset` and `{m, number}` render the same text, a `#` under `offset:1` another (m - 1). A text that displays the count differs for every count: a `#` bound to a plural on the same argument, whichever one and at any `offset` (an outer plural's `#` shows it inside an inner plural's arm), or `{n}` or `{n, number}` anywhere: inside the arm, beside the plural or an arm enclosing it, inside a tag. A `#` inside a nested `select` is literal text and shows nothing. Through which arms a text renders does not matter, only the text: a source rendering "Ready" for 1 in its `one` arm and for 0 in a nested one does not tell 0 and 1 apart, and a translation rendering "Uma meta" for 0 through an inner `=0` and for 1 through the inner `other` renders one text for both.

Every other argument is held at one value at a time: each combination of the values that select different arms, of the source's and the translation's selectors together, so a branch of a `select` is judged on its own. Where the source itself renders one text for several counts (`one {# ticket} other {tickets}`, or `hide {Goals}` in one branch of a `select`), the translation may too.

The counts are a sample, 0 to 1000, 1,000,000 and 2,000,000, and each of those plus the plural's `offset`, where the sum is not negative. The sample is a witness, not a proof: an arm that passes may still read wrong for a count outside it. Negative and fractional values are no counts, so they are outside it. The rule stands down for a locale whose plural rules Node does not have, for an entry with more than 256 combinations of values that select different arms, and for an argument with more than 4096 values to try: each distinct `offset` on it adds the sample shifted by it, beside the unshifted sample, so a few nearby offsets stay near a thousand values, while four offsets far apart pass the bound.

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
