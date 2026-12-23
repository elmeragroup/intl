# ExtractFailed

A source file uses the package in a form the extractor does not allow.

## What it means

Extraction is deny-by-default: in a file that imports the runtime, only the documented forms are read, and anything else fails with its position and what to write instead, such as a message built at runtime, a `t` the extractor cannot trace to `useT()` or `getT()`, or a prop it cannot read statically. A message it can read fails too when its form cannot declare it: an ICU tag in a message of `t()`, `.t()` or `msg()`, which render text alone (`t("Press <kbd>Esc</kbd>")`; `<T>` and `t.rich` render tags), or U+0004, the separator between a context and its source in the catalog key, in any message or context.

## Why it fails

A message the extractor cannot read never reaches the catalogs, so the page would render English in every locale while `check` stayed green. A tag in a text-only message has no renderer, so the call throws when it renders, and a message or context holding the separator can spell another message's key, so the two would share one translation.

## Fix

Rewrite the call in an allowed form, as the problem's message says (see the extraction contract in the package README). The `elmera-intl/extractable` lint rule reports the same failures in the editor.
