# PlaceholderMismatch

A translation's placeholders differ from its source's.

## What it means

The msgstr uses another set of `{arguments}` than the msgid: one is missing, added, or renamed.

## Why it fails

The caller passes the source's arguments. A renamed or added one has no value at runtime, and a missing one leaves information out of the translation.

## Fix

Use exactly the source's placeholders in the msgstr. Their order may change.

## Example

```po
msgid "Order {id}"
msgstr "Ordre {nummer}"
```

Fixed:

```po
msgid "Order {id}"
msgstr "Ordre {id}"
```
