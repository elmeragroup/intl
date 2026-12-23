# EntryUnknown

A patch names a wire key no entry in the locale's catalog has.

## What it means

`apply` finds each patch entry by its wire key, the short key `todo` lists as `wire`. No entry of the locale's catalog has this one: the agent mistyped it, took it from another locale's list of keys or another project, or the message changed in code (and `extract` re-keyed it) since `todo` listed it.

## Why it fails

A wire key is the only name a patch gives an entry, so an unknown one has nowhere to go. The entry is rejected (`rejected`, exit 1); the patch's other entries are judged and written as usual.

## Fix

Rerun `elmera-intl todo --locale <locale> --json`, with `--inherited` for an entry the locale leaves to the one it `inherits` from, and take the wire keys it lists.
