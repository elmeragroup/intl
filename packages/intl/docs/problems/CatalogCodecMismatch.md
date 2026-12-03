# CatalogCodecMismatch

A compiled catalog entry would not decode back to the message it was compiled from.

## What it means

The compiler ships every emitted entry and style through JSON and checks that it decodes to the compiled form. This entry did not.

## Why it fails

The compiled catalog would render something other than the message. That is a defect in `@elmeragroup/intl`, not in your catalog.

## Fix

Report it to `@elmeragroup/intl` with the message, the locale and the problem's text. Nothing in the catalog needs to change.
