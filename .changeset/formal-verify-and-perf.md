---
"@elmeragroup/intl": patch
---

Fix four formally verified concurrency and boundary defects in the runtime and build tools:

- `createSwitchQueue` now catches synchronous `start()` throws so `switchLocale` never rejects or poisons subsequent switches, and recovers any previously persisted unrendered locale.
- `format.list` now forwards iterables directly into `Intl.ListFormat.prototype.format` inside its error boundary so non-iterables and throwing iterables report `FormatFailed` and fall back to `String(values)` instead of throwing uncaught.
- `handOff` now enforces single-recipient delivery across repeated `done` callers by checking `delivered` alongside `declines()` and `reported`.
- `followCatalogPath` now treats link-to-plain alias changes as state transitions even under unchanged stat stamps, sets `delivered` only for poll-synthesized events, and clears `delivered` after consuming a delayed duplicate event.

Accelerate runtime formatting, locale negotiation, and build-time catalog compilation across hot paths:

- Pre-compile plain-text IR evaluators (`buildTextEvaluator`), memoize formatted number/date/time slot outputs, cache `resolveFormats` snapshots with mutation verification, and add a 1-slot MRU lookup in `bindCatalog`.
- Replace per-call allocations and backwards hyphen scans in `negotiateLocale` with a cached locale/alias table, sticky in-place range validation, and longest-first length-indexed lookup.
- Split the runtime-free PO codec (`po-codec.ts`) out of the Effect Schema wrapper (keeping `effect` out of `./compile` and `po-loader`), add a literal fast path in `compileCatalog`, fast-path common ICU shapes in `parseIcu`, replace JSON round-trip deep-equal with `isJsonExact` for exact IR/styles, eliminate per-arm 2,028-element candidate array allocations in `dryFormat`, and add a zero-dependency static evaluator for pure formats modules in `project-formats.ts`.
