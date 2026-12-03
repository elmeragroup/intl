# EmptyMessage

A source declares an empty message.

## What it means

A `<T>`, `t(…)` or `msg(…)` call has `""` as its message.

## Why it fails

An empty `msgid` is the PO header's own, so the entry would collide with the header.

## Fix

Give the message its text, or remove the call.
