# CatalogInvalid

The compiler refused a catalog: it cannot read the PO, an entry does not parse, or two entries share a wire key.

## What it means

After every other check passes, `check` compiles each locale's catalog (and the English one) as the build does. This problem carries the compiler's reason, and `key` names the entry when there is one; a PO the compiler cannot read is reported for the whole file, without a key.

## Why it fails

The build compiles the same catalog with the same compiler, so it would fail on it too.

## Fix

Fix what the reason names: in the source file for the English catalog, otherwise in the msgstr in the locale's catalog. A wire-key collision is fixed by giving one of the two messages a context (see `KeyCollision`).
