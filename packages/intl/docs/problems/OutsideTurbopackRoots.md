# OutsideTurbopackRoots

A file a catalog import depends on lies outside Turbopack's roots.

## What it means

Every catalog import depends on `elmera-intl.json`, on its formats module and on the catalog its locale inherits from, if any. Turbopack loads no dependency outside its roots: its root and `experimental.turbopackAdditionalRoots`. The problem names the file, the root and the setting that decides it.

## Why it fails

Turbopack could not watch or load the file, so an edit to it would never recompile the catalog, or the import would fail.

## Fix

Set the deciding setting to a directory that holds the app, `elmera-intl.json`, its formats module and its catalogs; or list, in `experimental.turbopackAdditionalRoots`, a directory that holds the file and neither holds nor lies in the Turbopack root.
