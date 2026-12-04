---
"@elmeragroup/intl": minor
---

A number, plural or selectordinal argument now takes only a number (`NaN` included), a bigint or text that is a number (a string or a String object), and a date or time argument only a `Date` or a timestamp. A value of another kind from a caller the types did not check (a cast or `any`), which used to render a number or date nobody gave (`null` as `0` or a 1970 date, `undefined` as `NaN` or today's date, `true` as `1`), now reports `InvalidValueTypeError` naming the argument and the type it takes: `t` throws it after `onError`, and `<T>` renders its children. A `Date` now formats as the instant it holds, whatever its own `valueOf` says. A plain `{x}` and a select are unchanged.

Three inputs the types accept change too. A descriptor widened to `Descriptor` takes untyped values, so `t.from(descriptor, { n: "abc" })` type-checks against `{n, number}`, and used to render `NaN`; it now reports. `<Plural n="abc">` type-checks, since `<Plural>`'s count is not typed as a number, and used to render `NaN` inside `<T>`; it now reports and `<T>` renders its children. A `Proxy` around a `Date` has type `Date` but holds no date of its own: one that binds the date's methods to it used to render and now reports (a plain one threw a `TypeError` before, and now reports `InvalidValueTypeError`); pass the `Date` itself.

The catalog compiler (`/compile`, the Vite and Next loaders) now fails a message that uses an argument as conflicting kinds (an `ArgumentKindConflict`, which `check` already rejects) where its dry run renders a value the slot rejects, instead of compiling it to render `NaN` or 1970.
