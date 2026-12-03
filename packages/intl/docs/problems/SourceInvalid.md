# SourceInvalid

A source message is not valid ICU MessageFormat.

## What it means

The message in the source file does not parse: an unclosed `{`, a plural without `other`, an unknown argument type. The problem's message carries the parser's reason.

## Why it fails

The message cannot be compiled for any locale, English included.

## Fix

Fix the message in the source file. A literal `{` or `}` is quoted with apostrophes (`'{'`).
