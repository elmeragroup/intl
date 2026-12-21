---
"@elmeragroup/intl": patch
---

Fix four formally verified concurrency and boundary defects in the runtime and build tools:

- `createSwitchQueue` now catches synchronous `start()` throws so `switchLocale` never rejects or poisons subsequent switches, and recovers any previously persisted unrendered locale.
- `format.list` now materializes iterables inside its error boundary before option resolution (preserving option mutation order while ensuring non-iterables, `undefined`, and throwing iterables report `FormatFailed` and fall back to `String(values)`), and `FormatFailed` safely coerces non-string or throwing error causes.
- `handOff` now publishes watch termination as an `Exit` value and commits single-recipient ownership uninterruptibly after the winning branch is chosen, preventing duplicate delivery or lost defects across repeated `done` callers, startup races, and waiter interruptions.
- `followCatalogPath` now treats link-to-plain alias changes as state transitions even under unchanged stat stamps, marks such a transition delivered whether a sample or a tree event found it, and keeps suppressing delayed or repeated `rename` notifications and poll-walk events for that revision until it changes while still admitting same-stamp native `change` edits.

Accelerate runtime formatting, locale negotiation, and build-time catalog compilation across hot paths:

- Pre-compile plain-text IR evaluators (`buildTextEvaluator`), memoize formatted number/date/time slot outputs, reuse a `formats` object's resolution while each of its options reads the same as when it was resolved (each read once per call), and add a 1-slot MRU lookup in `bindCatalog`.
- Replace per-call allocations and backwards hyphen scans in `negotiateLocale` with a locale/alias table cached while the inputs read the same, one anchored pattern per `Accept-Language` entry (linear in the header's length), and longest-first length-indexed lookup.
- Replace the Effect Schema PO codec with a dependency-free one (`po-codec.ts`), keeping `effect` out of `./compile` and `po-loader`, add a literal fast path in `compileCatalog`, fast-path common ICU shapes in `parseIcu`, replace JSON round-trip deep-equal with `isJsonExact` for exact IR/styles, eliminate per-arm 2,028-element candidate array allocations in `dryFormat`, and add a zero-dependency static evaluator for pure formats modules in `project-formats.ts`.
