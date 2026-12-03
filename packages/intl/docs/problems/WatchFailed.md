# WatchFailed

`extract --watch` stopped watching part of the project, or could not start after a config edit.

## What it means

The message says which: a directory the watch cannot read (changes under it are not seen; the rest is still watched), a watcher the platform stopped, or a watch on an edited `elmera-intl.json` that did not start.

## Why it fails

A change the watch does not see leaves the catalogs behind the sources until the next full `extract`.

## Fix

Fix what the message names: make the directory readable or exclude it in `elmera-intl.json`, or fix the config. Then edit the config or restart `elmera-intl extract --watch`.
