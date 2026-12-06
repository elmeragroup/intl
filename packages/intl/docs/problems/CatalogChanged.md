# CatalogChanged

A locale's catalog changed after the command read it, so the command did not write over it: `apply` saw a change on its retry too, and a one-shot `extract` found a catalog it had read as absent.

## What it means

`apply` writes once per run, and only while the catalog still holds the text it read and judged. When another writer saved the catalog in between (an editor, a second `apply`, a one-shot `extract`), `apply` reads it again, judges the patch again and tries once more. It saw a change both times. The JSON document lists what the second judgement found (`unchanged`, `rejected`) and an empty `applied`.

A one-shot `extract` plans each catalog from what it read, and a catalog that did not exist then is planned from nothing. The catalog exists by its write: another writer created it, or a directory an earlier write in the same run made lets the catalog's link reach a file (`sv/catalog.po -> ../da/../stored/catalog.po`, with `messages/da/` made by da's write). `extract` stops there: the catalogs written before it stand, and nothing more is written.

## Why it fails

For `apply`, writing over the newer text would lose the other writer's save. The guard compares the catalog's bytes and is exact within one process; another process's save is caught when it lands before the write's last check, made after the new text is flushed and right before it replaces the catalog, and lost when it lands between that check and the replacement. That is why completion is defined by state, not by reports: the loop is done when `todo` reports `remaining: 0` and `check` passes. A lost agent write reappears there as work.

For `extract`, the file now at the catalog's path holds translations the plan never read, and the planned text, merged from nothing, would replace them. A catalog that existed when `extract` read it is still written over (`extract` is the developer's own command): a directory made since cannot change the file an existing path names.

## Fix

For `apply`, keep one writer per catalog at a time: let the other writer finish, then rerun `elmera-intl todo --locale <locale> --json` and apply again. A running `extract --watch` yields to a write it sees; different locales can be applied in parallel.

For `extract`, run `elmera-intl extract` again, which reads what is there now. When a link reached a file you did not mean as the locale's catalog, give the locale a PO of its own first.
