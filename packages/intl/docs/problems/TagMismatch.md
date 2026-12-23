# TagMismatch

A translation's tags differ from its source's.

## What it means

The msgid has rich-text tags such as `<x0>…</x0>` (an element inside `<T>`) or `<link>…</link>` (a tag of `t.rich`), and the msgstr is missing one, has an extra one, or repeats one. A plural or select shows one arm at a time, so a tag in several arms counts once, and one that every arm of the source has must be in every arm of the msgstr.

## Why it fails

Each tag stands for an element of the page, or for what the code's renderer makes of it, such as a link. A missing tag drops it from the translation; an extra or repeated one has nothing to render.

## Fix

Keep each of the source's tags in the msgstr, as often as the source has it. Their order may change.

## Example

```po
#. <x0> = <a href>
msgid "Read the <x0>terms</x0>."
msgstr "Les vilkårene."
```

Fixed:

```po
#. <x0> = <a href>
msgid "Read the <x0>terms</x0>."
msgstr "Les <x0>vilkårene</x0>."
```
