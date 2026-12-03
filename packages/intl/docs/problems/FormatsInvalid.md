# FormatsInvalid

The config's `formats` module does not export formats the tools can use.

## What it means

`formats` in `elmera-intl.json` names a module whose `formats` export is the app's formats. The module is missing, does not load, has no `formats` export, or holds a value JSON does not carry (`Infinity`, `NaN`, `undefined`, a function, symbol, bigint, `Date` or class instance); the message names the path.

## Why it fails

The formats reach the runtime through JSON, and `check` and every loader format with the same definition, so a value JSON drops would format differently in the browser than in `check`.

## Fix

Export the formats as `export const formats = { … } satisfies Formats` from the named module, importing types only, with JSON option values.
