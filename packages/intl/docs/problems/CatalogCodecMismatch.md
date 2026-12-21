# CatalogCodecMismatch

A compiled catalog entry would not decode back to the message it was compiled from.

## What it means

The compiler checks that every emitted entry and style ships through JSON unchanged: one built only of values JSON carries exactly ships as it is, and any other is round-tripped through JSON and compared with the compiled form. A plain literal is validated statically, as well-formed text JSON carries as it is. This entry did not survive the check.

## Why it fails

The compiled catalog would render something other than the message. That is a defect in `@elmeragroup/intl`, not in your catalog.

## Fix

Report it to `@elmeragroup/intl` with the message, the locale and the problem's text. Nothing in the catalog needs to change.
