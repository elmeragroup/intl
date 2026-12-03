# KeyCollision

Two messages hash to the same wire key.

## What it means

A compiled catalog is keyed by the wire key: a short hash of the message's key (its source and context). Two different keys produced the same hash; the problem names the other message and where it is used. Reported on the sources by `check` and `todo`, and on a locale's catalog by the `todo` preflight, where the other entry may be one no source uses any more.

## Why it fails

Each message would render the other's translation.

## Fix

Give one of the two messages a context (`msg("Open", { context: "status" })`, `<T context="…">`), or reword one of them. Then run `elmera-intl extract`, which also drops a catalog entry no source uses.
