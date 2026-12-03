# SerializerMismatch

A catalog is keyed by another serializer than this package's, or names none.

## What it means

The PO header's `X-Elmera-Serializer` records how the catalog's keys were serialized. It is missing, or names another version than the installed package writes.

## Why it fails

A serializer change re-keys messages. Rewriting the catalog under the new keys would drop every translation whose key changed, so `extract` refuses to rewrite it.

## Fix

A catalog with no header: run `elmera-intl extract`, which writes it. A catalog keyed by another version: move each msgstr to its re-keyed msgid by hand, set `X-Elmera-Serializer` to the version the problem names, then run `elmera-intl extract`.

## Example

```po
msgid ""
msgstr ""
"Content-Type: text/plain; charset=utf-8\n"
"Language: nb\n"
"X-Elmera-Serializer: 1\n"
```
