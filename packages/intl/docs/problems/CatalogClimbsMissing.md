# CatalogClimbsMissing

The `catalogs` pattern climbs with `..` out of a directory that does not exist.

## What it means

A catalog path such as `/app/messages/missing/../{locale}.po` passes through `messages/missing`, which does not exist (a dangling link counts as missing). `extract`, the watch's sync and `check` refuse it and write and create nothing.

## Why it fails

Creating that directory would change the file the path reaches, so a write could replace a catalog the read never saw. Whether the `..` climbs back to the same place is not worked out.

## Fix

Create the directory the problem names (or, when it is a link, its target), or write `catalogs` in `elmera-intl.json` without the `..`. A running watch syncs again when the catalog appears or on the next change to a source.
