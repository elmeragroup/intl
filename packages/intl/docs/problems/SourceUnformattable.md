# SourceUnformattable

A source message throws when formatted in English.

## What it means

The message parses, but the compiler's dry-format throws for a value it may receive: an option `Intl` rejects, such as an unknown currency in a number skeleton, a bad time zone, or an invalid style.

## Why it fails

The page would throw at runtime when it renders this message.

## Fix

Fix the message in the source file so that `Intl` accepts its options.
