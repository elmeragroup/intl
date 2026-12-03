# ArmProbeMismatch

The compiler's dry-format sample for a branch selected another arm than the runtime did.

## What it means

While compiling a catalog, `check` formats each plural and select arm with a sample value derived for that arm and confirms with a probe which arm rendered. Here the probe found another arm.

## Why it fails

The sample was derived wrongly, or the runtime selects arms differently from the compiler: either is a defect in `@elmeragroup/intl`, not in your catalog.

## Fix

Report it to `@elmeragroup/intl` with the message, the locale and the problem's text. Nothing in the catalog needs to change.
