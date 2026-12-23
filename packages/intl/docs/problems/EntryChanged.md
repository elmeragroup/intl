# EntryChanged

A patch entry's form expects the entry in a state it is no longer in.

## What it means

A patch value decides what the entry must hold for `apply` to write it. A value with a `basis` (`{ "text", "basis" }`, `{ "same": true, "basis" }`) writes only the entry its `basis` names: the source (msgid and context), msgstr and flags `todo` listed, empty or translated. A value without one (a plain string, `{ "same": true }`) fills only an empty entry. This entry is not in that state: someone filled it, cleared it, or edited its msgstr or flags since `todo` handed out the basis; `extract` replaced its source with another that has the same wire key; or the agent sent a plain string for an entry `todo` listed as translated.

## Why it fails

`apply` overwrites only text the agent saw. Writing anyway could replace a translator's newer work, or refill an entry someone cleared on purpose. The entry is rejected (`rejected`, exit 1); the patch's other entries are judged and written as usual. A value whose requested state the entry already holds is `unchanged`, not this problem, so replaying an applied patch never fails here.

## Fix

Rerun `elmera-intl todo --locale <locale> --json`, with `--inherited` for an entry the locale leaves to the one it `inherits` from, and write the entry as it stands now, as `{ "text", "basis" }` with the basis `todo` lists.
