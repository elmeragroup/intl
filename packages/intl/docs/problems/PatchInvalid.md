# PatchInvalid

The patch given to `elmera-intl apply` is not one it reads.

## What it means

`apply` reads one JSON document, from the file named on the command line or from standard input (`-`, or no file): `{ "schemaVersion": 1, "locale": "nb", "translations": { … } }` and no other field. Each value under `translations`, keyed by an entry's wire key, is one of three forms: `{ "text", "basis" }` (write the text into the entry `basis` names, as `todo` listed it), `{ "same": true }`, with an optional `basis` (the English is correct in this locale), or a plain string (fill an empty entry). This problem says what was wrong: the bytes are not UTF-8 text, the text is not JSON, an object names a member twice (`"locale"` twice, or one wire key twice: JSON readers keep only one of them), a field is missing or unknown, the locale is empty, or a value has none of the three forms. A patch file that cannot be read is reported the same way.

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
