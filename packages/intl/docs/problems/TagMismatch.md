# TagMismatch

A translation's tags differ from its source's.

## What it means

The msgid has rich-text tags such as `<x0>…</x0>` (an element inside `<T>`), and the msgstr is missing one, has an extra one, or repeats one.

## Why it fails

Each tag stands for an element of the page, such as a link. A missing tag drops the element from the translation; an extra or repeated one has nothing to render.

## Fix

Keep each of the source's tags exactly once in the msgstr. Their order may change.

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
