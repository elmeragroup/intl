# CatalogChanged

A locale's catalog changed while `apply` wrote it, on the retry too, so nothing was written.

## What it means

`apply` writes once per run, and only while the catalog still holds the text it read and judged. When another writer saved the catalog in between (an editor, a second `apply`, a one-shot `extract`), `apply` reads it again, judges the patch again and tries once more. It saw a change both times. The JSON document lists what the second judgement found (`unchanged`, `rejected`) and an empty `applied`.

## Why it fails

Writing over the newer text would lose the other writer's save. The guard compares the catalog's bytes and is exact within one process; another process's save is caught when it lands before the write's last check, made after the new text is flushed and right before it replaces the catalog, and lost when it lands between that check and the replacement. That is why completion is defined by state, not by reports: the loop is done when `todo` reports `remaining: 0` and `check` passes. A lost agent write reappears there as work.

## Fix

Keep one writer per catalog at a time: let the other writer finish, then rerun `elmera-intl todo --locale <locale> --json` and apply again. A running `extract --watch` yields to a write it sees; different locales can be applied in parallel.
