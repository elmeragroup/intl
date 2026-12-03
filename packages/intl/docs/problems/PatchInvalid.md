# PatchInvalid

The patch given to `elmera-intl apply` is not one it reads.

## What it means

`apply` reads one JSON document, from the file named on the command line or from standard input (`-`, or no file): `{ "schemaVersion": 1, "locale": "nb", "translations": { … } }` and no other field. Each value under `translations`, keyed by an entry's wire key, is one of three forms: a string (fill an empty entry), `{ "text", "basis" }` (repair the translation `basis` names, as `todo` listed it), or `{ "same": true }`, with an optional `basis` (the English is correct in this locale). This problem says what was wrong: the text is not JSON, a field is missing or unknown, the locale is empty, or a value has none of the three forms. A patch file that cannot be read is reported the same way.

## Why it fails

The patch is refused before any catalog is read: nothing is judged and nothing written, and the JSON document is the envelope alone (`ok: false` and this problem). Guessing at a malformed patch could write a translation to the wrong entry, or as the wrong form, which decides what state the entry must be in.

## Fix

Write the patch in the shape above, with the wire keys and bases `elmera-intl todo --locale <locale> --json` lists. `elmera-intl explain agents` describes the whole loop.

## Example

```json
{
  "schemaVersion": 1,
  "locale": "nb",
  "translations": {
    "0q7mzzr": "{n, plural, one {# måler} other {# målere}}",
    "k3x9a2p": { "text": "Kontomeny for {name}", "basis": "4fk2qAbc" },
    "z81kd0a": { "same": true }
  }
}
```
