# LocaleNotTranslatable

The locale a command was given is not one it can translate into.

## What it means

`todo --locale` and an `apply` patch's `"locale"` take exactly a locale `elmera-intl.json` lists in `"locales"`, spelled as it is there (`nb`, not `nb-NO` or `NB`), so the catalog it works on is the one `extract` writes. It never takes `en`: English is the source locale, and its text is the msgids, written in code. `todo --inherited` takes only a locale `"inherits"` names: another leaves no entry to a parent.

## Why it fails

Another spelling of a configured locale names another catalog path, which `extract` neither writes nor `check` reads; work listed or applied there would never ship. English text changes in the source, where `extract` picks it up.

## Fix

Pass one of the configured locales, exactly as `"locales"` spells it; `elmera-intl todo --json`, without `--locale`, lists them with their work. For a locale that inherits from none, leave out `--inherited`. To translate into a new locale, add it to `"locales"` and run `elmera-intl extract`.
