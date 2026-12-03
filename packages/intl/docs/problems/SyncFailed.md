# SyncFailed

`extract --watch` could not sync the catalogs after a change.

## What it means

A sync read the project and failed: a catalog or source it could not read or write, or a catalog it refused to rewrite. The message names the error. The watch keeps the last catalogs and keeps running.

## Why it fails

Writing catalogs from a failed read could drop entries or translations, so the watch writes nothing for that change.

## Fix

Fix the file the error names. The next change retries the sync.
