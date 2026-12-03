# SourceInvalid

A source message is not valid ICU MessageFormat.

## What it means

The message in the source file does not parse: an unclosed `{`, a plural without `other`, an unknown argument type. The problem's message carries the parser's reason. `apply`, which reads no source file, judges a translation against the msgid its catalog holds, and rejects the entry with this problem when that msgid does not parse.

## Why it fails

The message cannot be compiled for any locale, English included.

## Fix

Fix the message in the source file (then run `elmera-intl extract`, which brings the catalog's msgid up to date). A literal `{` or `}` is quoted with apostrophes (`'{'`).
