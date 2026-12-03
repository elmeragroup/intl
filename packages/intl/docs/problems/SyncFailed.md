# SyncFailed

`extract --watch` could not sync the catalogs after a change.

## What it means

A sync read the project and failed: a catalog or source it could not read or write, or a catalog it refused to rewrite. A sync whose catalogs were all written also fails when its report cannot be written (a logger that throws). The message names the error. The watch keeps running. A sync that fails partway may have written some catalogs before the failure; those stay written.

## Why it fails

Writing catalogs from a failed read could drop entries or translations, so a sync whose read fails writes nothing. A write that fails stops the sync at that catalog.

## Fix

Fix the file the error names. The next change syncs again, bringing every catalog up to date.
