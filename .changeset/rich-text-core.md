---
"@elmeragroup/intl": minor
---

`t.rich` translates a message with tags outside React. `t.rich("Read the <link>terms</link>.", { link: (chunks) => … })` returns the message's parts in the translation's order: its text, and what the renderer of each tag returns for the parts inside it. The types ask for one renderer per tag of the literal. It is on every translator (`createIntl`, `getT`, `CurrentIntl` and the rest). `extract`, `check`, `todo` and the `elmera-intl/extractable` lint rule read it as they read `t`: `extract` now also refuses a `t.rich` call on a translator it cannot trace, as it does `t()`. The failure for a tag in a text-only `t()`, `.t()` or `msg()` now names `t.rich`. `Translate` has a new required member, `rich`, for code that builds a translator by hand.

`check` now compares a translation's tags by what one arm of a plural or select renders, so a tag in each arm counts once: a language with more plural forms than English no longer fails `TagMismatch`, and a translation that leaves a tag out of one arm only now does.
