# Translating with a coding agent

This guide is for the coding agent that writes an app's source in English, then fills and repairs its catalogs. `elmera-intl explain agents` prints it, and `elmera-intl init --agent` writes the loop below, in brief, into `AGENTS.md` beside `elmera-intl.json`, so an agent working in the project finds it. Each command's `--json` document is the contract to read: parse it, and do not scrape the text output.

## The loop

```text
extract  →  todo --locale nb --json  →  translate  →  apply --json  →  (rejected? fix, apply)  →  todo … remaining 0  →  check
```

1. Write the source in English, in the forms the extraction contract allows (below), then run `elmera-intl extract`. It writes one PO per locale.
2. Run `elmera-intl todo --json` to see each locale's work, `{ "locales": { "nb": 12, "sv": 0 } }`. Then run `elmera-intl todo --locale nb --json` (add `--limit 40` for a batch) for that locale's `items`.
3. Translate each item, and write one patch per locale.
4. Run `elmera-intl apply patch.json --json`, or pipe the patch in with `apply - --json`. Fix each rejected entry by its problems and apply again. A replayed patch is safe: entries already written come back `unchanged`.
5. Repeat from step 2 until `todo --locale nb --json` reports `"remaining": 0`. Then run `elmera-intl check`, which must pass. You are done only then, whatever an `apply` reported along the way.

`elmera-intl explain <code>` prints any problem's page: what it means, why it fails, and the fix.

## What `todo` hands out

Each item is `{ wire, source, context, translation, basis, problems, tags, sites }`:

- `wire` names the entry in a patch.
- `source` is the English ICU message. Keep its placeholders (`{name}`), its tags (`<x0>…</x0>`, which `tags` explains, such as `<x0> = <a href>`, or a named `<link>…</link>`) and its plural and select arguments.
- `context` (or null) tells two uses of the same English apart.
- `translation` is empty for an entry to fill. Otherwise it holds the current msgstr that fails `problems`: repair it.
- `basis` pins the entry as `todo` saw it: its source, its msgstr and its flags. Always echo it, as `{ "text": "…", "basis": "…" }`, for a fill too. Wire keys are short hashes, and two sources can share one: a basis is what stops a value written for one source from landing on another that `extract` put under the same wire key since.
- `sites` (at most two `{ file, line, column }`) is where code declares the message. Open it when the English is ambiguous.

The document's `plural` lists the locale's `cardinal` and `ordinal` categories. A plural arm keyed by a category outside them is an error (`PluralCategoryUnreachable`), so key such a case `=N` for an exact number instead. `plural` is null for a locale Node has no plural rules of its own for, and the category rule stands down there.

A locale the config's `inherits` names (`"inherits": { "nb-x-guen": "nb" }`) takes what it leaves empty from the other locale, so an empty entry is no item of its own: translate it for `nb`. To word one differently for `nb-x-guen`:

- While `nb`'s `todo` still lists the phrase, send it in a patch for `nb-x-guen` under that item's `wire`, which is the same in every locale, as a plain string: the item's `basis` names `nb`'s entry.
- Once `nb`'s translation passes, no command lists the wire key. Write the msgstr in `nb-x-guen.po` itself, an exception to never editing a PO by hand, then run `elmera-intl check`.

## The patch

```json
{
  "schemaVersion": 1,
  "locale": "nb",
  "translations": {
    "0q7mzzr": { "text": "{n, plural, one {# måler} other {# målere}}", "basis": "Hk2p0QaZ" },
    "k3x9a2p": { "text": "Kontomeny for {name}", "basis": "4fk2qAbc" },
    "z81kd0a": { "same": true, "basis": "c9Lw7TxE" }
  }
}
```

A patch covers one locale, which must be configured and not `en`. Each value takes one of three forms, and the form decides the state the entry must be in:

| Value                            | Means                                                               | The entry must be                                      |
| -------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------ |
| `{ "text": "…", "basis": "…" }`  | fill or repair, with the `basis` `todo` listed                      | still what `basis` names: the same source, text, flags |
| `{ "same": true, "basis": "…" }` | the English is correct here (a name, a loanword, placeholders only) | still what `basis` names                               |
| `"text"`, or `{ "same": true }`  | as above, without a basis                                           | empty; the wire key alone names it                     |

Send the `basis` every time. A value without one is still accepted for an empty entry, but then only the wire key names the entry: a 7-character hash, which another source can share (about one chance in 2^36 per edited message).

`{ "same": true }` writes the msgid as the msgstr and flags the entry `ignore-same`. Any text value clears that flag. Other flags, such as `fuzzy`, are kept. A `same` entry is still judged in its locale: an English plural arm the locale never selects is rejected there too.

## What `apply` answers

```json
{
  "schemaVersion": 1,
  "ok": false,
  "problems": [],
  "applied": ["0q7mzzr"],
  "unchanged": [],
  "rejected": [{ "wire": "k3x9a2p", "problems": [{ "code": "PlaceholderMismatch", "…": "…" }] }]
}
```

Each entry gets exactly one result, from the first of these rules that decides it:

1. No entry has the wire key: rejected, `EntryUnknown`. Rerun `todo`.
2. The catalog's msgid is not valid ICU: rejected, `SourceInvalid`. Fix the source in code and run `extract`.
3. The requested text is not well-formed Unicode (a lone surrogate) or fails any rule `check` applies to a translation: rejected, with those problems. Fix the text.
4. The entry already holds exactly the requested text and flags: `unchanged`.
5. The entry is not the one the value's `basis` names (its source, msgstr or flags changed), or, for a value without a basis, it is no longer empty: rejected, `EntryChanged`. Someone changed it since `todo`, or `extract` put another source under its wire key, so rerun `todo`.
6. The entry is as `todo` listed it, but its translation now passes (the rules changed since `todo`): rejected, `EntryAlreadyTranslated`. A passing translation is never overwritten.
7. Otherwise the entry is written.

`ok` is true when the run's `problems` and `rejected` are both empty. Exit codes: 0 when `ok`, 1 otherwise, and 2 on a usage error (a bad flag) or a crash.

A run that judges no entry is refused instead, and its document is the envelope alone, `{ "schemaVersion": 1, "ok": false, "problems": […] }`, exit 1. That happens for a patch that is not JSON or not the shape above (`PatchInvalid`), a locale that is not configured or is `en` (`LocaleNotTranslatable`), and a catalog that fails the preflight `todo` shares: missing, unreadable, keyed by another serializer, holding a message twice or two messages under one wire key, or the same file as another locale's (`CatalogShared`). `todo` never hands out work for a catalog `apply` would refuse.

`apply` judges against the msgid the catalog holds. It does not scan the source, so it is cheap to call often. It writes the catalog in the canonical form `extract` writes on every run.

## Writes and other writers

- Every catalog write is an atomic replacement: the new text goes to a hidden temporary file beside the PO, which is renamed onto it. An interrupted `apply` leaves the old catalog or the new one, never a partial one.
- `apply` writes once per run, only while the catalog still holds the text it judged. If another writer saved in between, it reads the catalog again, judges the patch again, and tries once more. A second change writes nothing: `CatalogChanged`, with `applied` empty. A retry that finds the catalog refused (now unreadable, say) writes nothing either: the document keeps the first judgment's `unchanged` and `rejected`, with `applied` empty and the refusal in `problems`.
- That guard compares the catalog's bytes, and is exact within one process. A save by another process (an editor, a second `apply`, a one-shot `extract`) is caught when it lands before the write's last check, made after the new text is flushed and right before it replaces the catalog. It is lost when it lands between that check and the replacement.
- So keep one active writer per catalog. A running `extract --watch` yields to a write it sees, and different locales can be applied in parallel.
- Completion is therefore defined by state, not by reports. `applied` means written at that moment. The loop is done when `todo` reports `remaining: 0` and `check` passes. That proves the catalog valid, not that every edit survived: a lost agent write reappears as work, but of two passing edits to the same entry, one can silently win.

## The extraction contract, in brief

A file that imports the runtime declares messages only in forms the extractor reads statically: `t("…", values)` from `useT()` with literal text, `<T>` with text, elements, `<Val>`, `<Plural>` and `<Select>` (and a literal `context` prop), `t.rich("… <link>…</link>", { link: (chunks) => … })` for a message with tags outside React, and `msg("…", { context: "…" })` for a message declared ahead of its use (rendered with `t.from(…)`). Anything else, such as computed text, a spread or `{expr}` inside `<T>`, or an IntlInstance handed on, fails extraction and the `elmera-intl/extractable` lint rule with a message naming the fix. Elements inside `<T>` become positional tags (`<x0>`), which a translation keeps and may move, as it does the named tags of `t.rich`. The package README's "Extraction contract" section has the full table.
