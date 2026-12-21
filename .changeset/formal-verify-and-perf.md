---
"@elmeragroup/intl": patch
---

Fix four formally verified concurrency and boundary defects in the runtime and build tools:

- `createSwitchQueue` now catches synchronous `start()` throws so `switchLocale` never rejects or poisons subsequent switches, and recovers any previously persisted unrendered locale.
- `format.list` now materializes iterables inside its error boundary before option resolution (preserving option mutation order while ensuring non-iterables, `undefined`, and throwing iterables report `FormatFailed` and fall back to `String(values)`), and `FormatFailed` safely coerces non-string or throwing error causes.
- `handOff` now publishes watch termination as an `Exit` value and commits single-recipient ownership uninterruptibly after the winning branch is chosen, preventing duplicate delivery or lost defects across repeated `done` callers, startup races, and waiter interruptions.
- `followCatalogPath` now treats link-to-plain alias changes as state transitions even under unchanged stat stamps, marks such a transition delivered whether a sample or a tree event found it, and keeps suppressing delayed or repeated `rename` notifications and poll-walk events for that revision until it changes while still admitting same-stamp native `change` edits.

Make the runtime smaller and faster. Every message and format renders as before; the one difference is that an untyped `t(undefined)`, which throws a `TypeError`, now reports it to `onError` first:

- `/core` is 13% smaller than before (6.9 kB min+gzip, from 7.9 kB) and `/react` 13% (7.6 kB, from 8.7 kB). One evaluator, compiled per catalog entry on first use, formats both `t` and `<T>`; one cache holds every `Intl` formatter with the texts it wrote, so a repeated number, date or plural count is a lookup.
- `createIntl` reuses a catalog's binding for equal `formats`, whether or not the app passes the same object again, and still picks up an object changed in place.
- Replace per-call allocations and backwards hyphen scans in `negotiateLocale` with a locale/alias table cached while the inputs read the same, one anchored pattern per `Accept-Language` entry (linear in the header's length), and longest-first length-indexed lookup.
- Replace the Effect Schema PO codec with a dependency-free one (`po-codec.ts`), keeping `effect` out of `./compile` and `po-loader`, add a literal fast path in `compileCatalog`, fast-path common ICU shapes in `parseIcu`, replace JSON round-trip deep-equal with `isJsonExact` for exact IR/styles, eliminate per-arm 2,028-element candidate array allocations in `dryFormat`, and add a zero-dependency static evaluator for pure formats modules in `project-formats.ts`.
