# ArgumentKindConflict

One message, source or translation, uses an argument as two kinds of value.

## What it means

The message formats `{n}` one way in one place and another way elsewhere, such as plain `{n}` in one branch and `{n, number}` in another. Reported by `check` against the source (`file` is the source file) or the translation (`file` is the catalog).

## Why it fails

A value of one kind cannot render in every use: plain `{x}` takes text, a number or plural takes a number, a date or time takes a date. Whichever value the caller passes, one branch renders it wrong at runtime.

## Fix

Format the argument as one kind everywhere in the message (`{n, number}` in every branch, or `#` inside a plural), or pass a separate argument for the text.

## Example

```po
msgid "{count, plural, one {{count} file} other {{count, number} files}}"
msgstr "{count, plural, one {# fil} other {# filer}}"
```
