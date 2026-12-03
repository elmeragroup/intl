# EntryChanged

A patch entry's form expects the entry in a state it is no longer in.

## What it means

The form of a patch value decides what the entry must hold for `apply` to write it. A plain string (or `{ "same": true }` without `basis`) fills only an empty entry. `{ "text", "basis" }` (or `{ "same": true, "basis" }`) repairs only the translation whose `basis` `todo` listed: the same msgstr and the same flags. This entry is not in that state: someone filled it since the agent saw it empty, cleared it, or edited its msgstr or flags since `todo` handed out the basis, or the agent sent a plain string for an entry `todo` listed as translated.

## Why it fails

`apply` overwrites only text the agent saw. Writing anyway could replace a translator's newer work, or refill an entry someone cleared on purpose. The entry is rejected (`rejected`, exit 1); the patch's other entries are judged and written as usual. A value whose requested state the entry already holds is `unchanged`, not this problem, so replaying an applied patch never fails here.

## Fix

Rerun `elmera-intl todo --locale <locale> --json`, and write the entry as it stands now: a plain string when it is empty, `{ "text", "basis" }` with the basis `todo` lists when it is translated and fails.
