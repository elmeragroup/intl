# CatalogChanged

A catalog changed after the command read it. The command stopped before writing or compiling that version.

## What it means

`apply` writes once per run, and only while the catalog still holds the text it read and judged. When another writer saved the catalog in between (an editor, a second `apply`, a one-shot `extract`), `apply` reads it again, judges the patch again and tries once more. It saw a change both times. The JSON document lists what the second judgement found (`unchanged`, `rejected`) and an empty `applied`.

A one-shot `extract` plans each catalog from what it read, and a catalog that did not exist then is planned from nothing. Its write found the catalog's path changed since: `extract` stops there, the catalogs written before it stand, and nothing more is written. What can have changed it: another writer created a file at the path; a directory an earlier write in the same run made lets the catalog's link reach a file (`sv/catalog.po -> ../da/../stored/catalog.po`, with `messages/da/` made by da's write); a directory, or a file the command cannot read, is at the path; or the link was retargeted during the write, even when it leads back by the time you look.

`check` reads each catalog once for validation and again for each compilation, including English when it uses the first locale’s catalog. If the bytes differ, it skips that catalog and reports `CatalogChanged`, even if the replacement is malformed. Invalid UTF-8 still reports `CatalogUnreadable`, and I/O failures still stop the command. The comparison only sees the bytes at each read. It cannot detect a change that was reversed between reads.

## Why it fails

Writing would lose what is there now: for `apply`, the other writer's save; for `extract`, translations the plan never read, which its text, merged from nothing, would replace.

During `check`, a directory link could switch between two versions that each lack a different translation. Validation could find the translated entries from both versions, while compilation could fall back to English for a missing entry. Comparing the reads prevents that switch from producing a successful check.

The guard is exact within one process, so a directory an earlier write in the same run made is always caught: it is made before the write's checks. Another process's change is caught up to a cutoff, after the new text is flushed: a link retargeted after the write chose the file to write (the one it staged its text beside) up to its last lookup of where the path leads, which compares where it leads now with that file; and a file saved or created at the path up to its last check, made right before the text replaces the catalog. A link retargeted before that choice, to another absent file, is written there, which loses nothing: that file is absent too. A change after its cutoff goes unseen: a link retargeted after that lookup leaves the write replacing the file the path led to then, and a file saved or created after that check is replaced. That is why `apply`'s completion is defined by state, not by reports: the loop is done when `todo` reports `remaining: 0` and `check` passes. A lost agent write reappears there as work.

## Fix

For `apply`, keep one writer per catalog at a time: let the other writer finish, then rerun `elmera-intl todo --locale <locale> --json`, with `--inherited` for an entry the locale leaves to the one it `inherits` from, and apply again. A running `extract --watch` yields to a write it sees; different locales can be applied in parallel.

Run `elmera-intl check` again after the catalogs stop changing. For builds, check a stable copy of the catalogs.

For `extract`, first check where the catalog's path leads, through any link on it (the file's, or a directory's on the path, as `messages/sv -> da/../stored`), and correct it when it reaches a file that is not this locale's catalog (give the locale a PO of its own): a run reads whatever the path reaches as the locale's catalog, and drops its entries no source uses. Then run `elmera-intl extract` again, which reads what is there now.
