# ExtractFailed

A source file uses the package in a form the extractor does not allow.

## What it means

Extraction is deny-by-default: in a file that imports the runtime, only the documented forms are read, and anything else fails with its position and what to write instead, such as a message built at runtime, a `t` the extractor cannot trace to `useT()` or `getT()`, or a prop it cannot read statically.

## Why it fails

A message the extractor cannot read never reaches the catalogs, so the page would render English in every locale while `check` stayed green.

## Fix

Rewrite the call in an allowed form, as the problem's message says (see the extraction contract in the package README). The `elmera-intl/extractable` lint rule reports the same failures in the editor.
