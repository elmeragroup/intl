# IncludeUnmatched

An `include` pattern in `elmera-intl.json` matches no file.

## What it means

Each `include` pattern must match at least one source file; this one matches none (directories it matches are skipped).

## Why it fails

A pattern that matches nothing is usually a directory renamed or moved. Its messages would silently drop out of the catalogs, and the pages would render English.

## Fix

Fix the pattern to match the sources it was meant for, or remove it. Keep `include` as wide as the app's source directories, not a hand-kept list of files.
