# EntryAlreadyTranslated

A patch repairs an entry whose translation now passes every rule.

## What it means

The value's `basis` matches the entry, so the agent saw this exact translation, but it passes every translation rule now. That happens only when the rules changed since `todo` listed it: the formats module, or this package, was updated in between.

## Why it fails

`apply` never overwrites a translation that passes: `todo` lists only entries that are empty or fail, and a repair exists to fix one that fails. The entry is rejected (`rejected`, exit 1); the patch's other entries are judged and written as usual.

## Fix

Rerun `elmera-intl todo --locale <locale> --json` for the work left. To change a translation that passes, edit the catalog by hand.
