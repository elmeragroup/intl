# ArgumentKindMismatch

A translation formats an argument as another kind than its source does.

## What it means

The source uses `{name}` as one kind of value and the msgstr as another: `{name}` as `{name, number}`, or `{n, number}` as a plain `{n}`.

## Why it fails

The caller passes the value the source asks for. A text value that is no number, formatted as a number, fails at runtime, because a number argument takes a number; a number or date shown as plain `{x}` fails too, because plain `{x}` takes text only.

## Fix

Format the argument in the msgstr as the source does: plain `{x}` or `select` for text; `number`, `plural` or `selectordinal` for a number; `date` or `time` for a date.

## Example

```po
msgid "Hello {name}"
msgstr "Hei {name, number}"
```

Fixed:

```po
msgid "Hello {name}"
msgstr "Hei {name}"
```
